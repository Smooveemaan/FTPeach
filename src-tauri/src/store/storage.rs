//! Versioned JSON persistence and observable recovery for user preferences.
//! Newer schemas stay read-only; an unreadable store is overwritten only once
//! a copy of its bytes is kept. Critical SSH trust reads use the separate
//! fail-closed known-hosts contract.

use super::{Store, secret_fields};
use crate::ipc::{CommandError, ErrorCode};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex as AsyncMutex;

pub(super) const STORAGE_SCHEMA_VERSION: u64 = 1;

/// Version 1 wraps the store payload so future changes can be migrated
/// deterministically; schema 0 (a bare JSON array/object, still present on
/// disk from older installs) is read transparently.
/// The compatibility boundary deliberately remains `Value`: application code
/// receives the same payload shape while only this module understands legacy
/// on-disk representations.
pub(super) fn decode_versioned_store(path: &Path, value: Value) -> Result<Value> {
    let Some(object) = value.as_object() else {
        return Ok(value);
    };
    let Some(version) = object.get("schemaVersion") else {
        // A bare settings/known-hosts object is also schema 0.
        return Ok(value);
    };
    let looks_like_envelope = is_versioned_store(path)
        || path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| {
                name.starts_with("sites.")
                    || name.starts_with("settings.")
                    || name.starts_with("known_hosts.")
                    || name.starts_with("tabs.")
                    || name.starts_with("local-paths.")
            });
    if !looks_like_envelope {
        return Ok(value);
    }
    let version = version
        .as_u64()
        .context("schemaVersion must be a non-negative integer")?;
    match version {
        STORAGE_SCHEMA_VERSION => object
            .get("data")
            .cloned()
            .context("versioned store is missing data"),
        other => {
            let message = format!(
                "unsupported {} schema version {other} (maximum supported: {STORAGE_SCHEMA_VERSION})",
                path.file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("store")
            );
            if other > STORAGE_SCHEMA_VERSION {
                anyhow::bail!(CommandError::new(ErrorCode::StoreNewer, message))
            }
            anyhow::bail!(message)
        }
    }
}

pub(super) fn encode_versioned_store(path: &Path, value: Value) -> Value {
    if is_versioned_store(path) {
        json!({"schemaVersion": STORAGE_SCHEMA_VERSION, "data": value})
    } else {
        value
    }
}

fn is_versioned_store(path: &Path) -> bool {
    matches!(
        path.file_name().and_then(|name| name.to_str()),
        Some(
            "sites.json" | "settings.json" | "known_hosts.json" | "tabs.json" | "local-paths.json"
        )
    )
}

/// `previous`, fit to be kept as a backup of a store that now holds `next`.
/// A secret survives only where `next` holds the very same value, so a
/// backup never keeps a secret the live file has moved into the vault,
/// replaced or deleted, and never keeps plaintext at all.
pub(super) fn backup_without_stale_secrets(previous: Value, next: &Value) -> Value {
    fn strip(mut record: Value, counterpart: Option<&Value>) -> Value {
        if let Value::Object(fields) = &mut record {
            for field in secret_fields::SITE_SAVED
                .into_iter()
                .chain(secret_fields::PROXY_SAVED)
            {
                let still_live = !secret_fields::PLAINTEXT.contains(&field)
                    && counterpart.and_then(|next| next.get(field)) == fields.get(field);
                if !still_live {
                    fields.remove(field);
                }
            }
        }
        record
    }
    match previous {
        Value::Array(records) => Value::Array(
            records
                .into_iter()
                .map(|record| {
                    let counterpart = record.get("id").and_then(|id| {
                        next.as_array()?
                            .iter()
                            .find(|candidate| candidate.get("id") == Some(id))
                    });
                    strip(record, counterpart)
                })
                .collect(),
        ),
        record => strip(record, Some(next)),
    }
}

#[cfg(test)]
pub(super) mod fault_injection {
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::{Mutex, OnceLock};

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(crate) enum WriteStage {
        Create,
        Write,
        Sync,
        Rename,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(crate) enum TargetKind {
        Main,
        Backup,
    }

    struct FaultSpec {
        stage: WriteStage,
        target: TargetKind,
        file_prefix: Option<&'static str>,
        remaining: Option<usize>,
        make_error: fn() -> std::io::Error,
    }

    fn registry() -> &'static Mutex<HashMap<PathBuf, FaultSpec>> {
        static REGISTRY: OnceLock<Mutex<HashMap<PathBuf, FaultSpec>>> = OnceLock::new();
        REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub(crate) struct FaultGuard(PathBuf);

    impl Drop for FaultGuard {
        fn drop(&mut self) {
            registry().lock().unwrap().remove(&self.0);
        }
    }

    pub(crate) fn arm(
        dir: &Path,
        stage: WriteStage,
        target: TargetKind,
        remaining: Option<usize>,
        make_error: fn() -> std::io::Error,
    ) -> FaultGuard {
        arm_for_file(dir, None, stage, target, remaining, make_error)
    }

    pub(crate) fn arm_for_file(
        dir: &Path,
        file_prefix: Option<&'static str>,
        stage: WriteStage,
        target: TargetKind,
        remaining: Option<usize>,
        make_error: fn() -> std::io::Error,
    ) -> FaultGuard {
        let key = dir.to_path_buf();
        registry().lock().unwrap().insert(
            key.clone(),
            FaultSpec {
                stage,
                target,
                file_prefix,
                remaining,
                make_error,
            },
        );
        FaultGuard(key)
    }

    pub(crate) fn check(path: &Path, stage: WriteStage) -> std::io::Result<()> {
        let Some(dir) = path.parent() else {
            return Ok(());
        };
        let mut map = registry().lock().unwrap();
        let Some(spec) = map.get_mut(dir) else {
            return Ok(());
        };
        if spec.stage != stage {
            return Ok(());
        }
        let file_name = path.file_name().and_then(|name| name.to_str());
        if let Some(prefix) = spec.file_prefix
            && !file_name.is_some_and(|name| name.contains(prefix))
        {
            return Ok(());
        }
        let is_backup = file_name.is_some_and(|name| name.contains(".last-good."));
        let matches = match spec.target {
            TargetKind::Main => !is_backup,
            TargetKind::Backup => is_backup,
        };
        if !matches {
            return Ok(());
        }
        match &mut spec.remaining {
            Some(0) => Ok(()),
            Some(left) => {
                *left -= 1;
                Err((spec.make_error)())
            }
            None => Err((spec.make_error)()),
        }
    }
}

/// Writes `body` to `tmp` and flushes it to disk; a failed write leaves no
/// `tmp` behind.
pub(crate) async fn write_synced(tmp: &Path, body: &[u8]) -> std::io::Result<()> {
    let written = async {
        #[cfg(test)]
        fault_injection::check(tmp, fault_injection::WriteStage::Create)?;
        let mut file = tokio::fs::File::create(tmp).await?;
        #[cfg(test)]
        if let Err(error) = fault_injection::check(tmp, fault_injection::WriteStage::Write) {
            let _ = file.write_all(&body[..body.len() / 2]).await;
            let _ = file.flush().await;
            return Err(error);
        }
        file.write_all(body).await?;
        // tokio writes in the background and reports a failed write, such as
        // a full disk, from `flush` only: `sync_all` would pass an empty file.
        file.flush().await?;
        #[cfg(test)]
        fault_injection::check(tmp, fault_injection::WriteStage::Sync)?;
        file.sync_all().await
    }
    .await;
    if written.is_err() {
        let _ = tokio::fs::remove_file(tmp).await;
    }
    written
}

/// Transient Windows sharing/lock errors (`ERROR_SHARING_VIOLATION` = 32,
/// `ERROR_LOCK_VIOLATION` = 33) when a scanner or indexer briefly holds a
/// store file.
fn is_sharing_violation(error: &std::io::Error) -> bool {
    cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33))
}

/// Short stepped backoff for transient Windows sharing violations (~775 ms max).
const SHARING_RETRY_DELAYS_MS: [u64; 5] = [25, 50, 100, 200, 400];

/// Transient Windows rename errors: sharing/lock violations plus
/// `ERROR_ACCESS_DENIED` (5), which `MoveFileExW` also returns while a
/// scanner or pending-delete handle briefly holds the temp or target file.
fn is_transient_rename_error(error: &std::io::Error) -> bool {
    is_sharing_violation(error)
        || (cfg!(windows) && error.kind() == std::io::ErrorKind::PermissionDenied)
}

async fn retry_transient<T, F>(
    is_transient: impl Fn(&std::io::Error) -> bool,
    mut op: impl FnMut() -> F,
) -> std::io::Result<T>
where
    F: std::future::Future<Output = std::io::Result<T>>,
{
    let mut attempt = 0;
    loop {
        match op().await {
            Err(error) if attempt < SHARING_RETRY_DELAYS_MS.len() && is_transient(&error) => {
                tokio::time::sleep(std::time::Duration::from_millis(
                    SHARING_RETRY_DELAYS_MS[attempt],
                ))
                .await;
                attempt += 1;
            }
            result => return result,
        }
    }
}

async fn read_with_retry(path: &Path) -> std::io::Result<Vec<u8>> {
    retry_transient(is_sharing_violation, || tokio::fs::read(path)).await
}

async fn read_to_string_with_retry(path: &Path) -> std::io::Result<String> {
    retry_transient(is_sharing_violation, || tokio::fs::read_to_string(path)).await
}

async fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    retry_transient(is_transient_rename_error, || async {
        #[cfg(test)]
        fault_injection::check(from, fault_injection::WriteStage::Rename)?;
        tokio::fs::rename(from, to)
            .await
            .map_err(|error| crate::protocol::transfer_file::held_by_another_program(error, to))
    })
    .await
}

/// Writes `body` to `tmp`, flushes it and renames it over `target`, so a
/// reader sees either the old file or the complete new one.
async fn publish(tmp: &Path, target: &Path, body: &[u8]) -> Result<()> {
    write_synced(tmp, body).await?;
    if let Err(error) = rename_with_retry(tmp, target).await {
        let _ = tokio::fs::remove_file(tmp).await;
        return Err(error.into());
    }
    Ok(())
}

/// Replaces `path`'s last-good backup with `backup`, atomically.
async fn write_backup(path: &Path, backup: Value) -> Result<()> {
    let target = path.with_extension("last-good.bak");
    let tmp = path.with_extension(format!("last-good.{}.tmp", std::process::id()));
    let body = serde_json::to_string_pretty(&encode_versioned_store(path, backup))?;
    publish(&tmp, &target, body.as_bytes()).await
}

/// Corrupt copies kept per store; older ones are deleted.
const CORRUPT_COPIES_KEPT: usize = 5;

/// Monotonic suffix so concurrent corrupt-archive temp files within one
/// process never share the same path even across separate `Store` handles.
static CORRUPT_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Keeps `raw`, the unreadable contents of `path`, as
/// `<store>.corrupt-<hash>.bak`. The name follows the content, so reading
/// the same broken file again adds nothing, and only the newest
/// [`CORRUPT_COPIES_KEPT`] copies of a store are kept. Ok only once a file of
/// that name holds exactly `raw`: the store may then be written over.
async fn archive_corrupt_inner(path: &Path, raw: &[u8]) -> Result<()> {
    use sha2::{Digest, Sha256};
    let hash: String = Sha256::digest(raw)[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let target = path.with_extension(format!("corrupt-{hash}.bak"));
    if tokio::fs::read(&target).await.is_ok_and(|kept| kept == raw) {
        return Ok(());
    }
    let seq = CORRUPT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("corrupt-{hash}.{}.{seq}.tmp", std::process::id()));
    publish(&tmp, &target, raw).await?;

    // The copy is safely on disk; pruning older copies is best-effort and
    // never deletes `target` itself even on coarse or skewed clocks.
    let prefix = format!("{}.corrupt-", store_name(path));
    let mut others = Vec::new();
    let mut entries = match tokio::fs::read_dir(path.parent().unwrap_or(Path::new("."))).await {
        Ok(entries) => entries,
        Err(error) => {
            log::warn!(
                "Could not list stale corrupt copies for {}: {error}",
                path.display()
            );
            return Ok(());
        }
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().into_owned();
        let entry_path = entry.path();
        if entry_path != target && name.starts_with(&prefix) && name.ends_with(".bak") {
            match entry.metadata().await.and_then(|meta| meta.modified()) {
                Ok(modified) => others.push((modified, entry_path)),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => log::warn!(
                    "Could not inspect stale corrupt copy {}: {error}",
                    entry_path.display()
                ),
            }
        }
    }
    others.sort_by_key(|copy| std::cmp::Reverse(copy.0));
    for (_, stale) in others
        .into_iter()
        .skip(CORRUPT_COPIES_KEPT.saturating_sub(1))
    {
        if let Err(error) = tokio::fs::remove_file(&stale).await
            && error.kind() != std::io::ErrorKind::NotFound
        {
            log::warn!(
                "Could not remove stale corrupt copy {}: {error}",
                stale.display()
            );
        }
    }
    Ok(())
}

fn store_name(path: &Path) -> &str {
    path.file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("store")
}

/// Temporary files this module names `<store>.<pid>.<millis>.tmp`,
/// `<store>.last-good.<pid>.tmp`, `<store>.corrupt-<hash>.<pid>.<seq>.tmp`
/// or legacy `<store>.corrupt-<hash>.<pid>.tmp`, with the pid that wrote them.
fn store_tmp_pid(name: &str) -> Option<u32> {
    let stem = name.strip_suffix(".tmp")?;
    let mut parts = stem.split('.');
    let store = parts.next()?;
    if !matches!(
        store,
        "sites" | "settings" | "tabs" | "known_hosts" | "local-paths"
    ) {
        return None;
    }
    let rest: Vec<&str> = parts.collect();
    match rest.as_slice() {
        [pid, millis] if !millis.is_empty() && millis.bytes().all(|b| b.is_ascii_digit()) => {
            pid.parse().ok()
        }
        ["last-good", pid] => pid.parse().ok(),
        [copy, pid] if copy.starts_with("corrupt-") => pid.parse().ok(),
        [copy, pid, seq]
            if copy.starts_with("corrupt-")
                && !seq.is_empty()
                && seq.bytes().all(|b| b.is_ascii_digit()) =>
        {
            pid.parse().ok()
        }
        _ => None,
    }
}

/// Why a store is not as it was last saved, as the interface names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StorageIssue {
    /// Unreadable or missing, and put back from its last-good backup.
    Recovered,
    /// Unreadable with no backup to recover: a copy of its bytes is kept and
    /// the next save replaces it.
    Replaced,
    /// Unreadable, and no copy could be kept: saving is refused.
    Unreadable,
    /// Saved by a newer FTPeach: saving is refused.
    Newer,
    /// Saved, but its last-good backup could not be updated.
    BackupNotUpdated,
}

impl StorageIssue {
    fn refusal(self) -> Option<ErrorCode> {
        match self {
            Self::Unreadable => Some(ErrorCode::StoreUnreadable),
            Self::Newer => Some(ErrorCode::StoreNewer),
            _ => None,
        }
    }
}

/// A store file and what is wrong with it.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct StorageWarning {
    pub file: String,
    pub code: StorageIssue,
}

fn is_newer(error: &anyhow::Error) -> bool {
    CommandError::from_anyhow(error).code == ErrorCode::StoreNewer
}

/// No file there. Under a parent that is a file, Unix says "not a directory"
/// where Windows says "not found"; creating the folder then tells the user why.
fn is_missing(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
    )
}

/// What a read-modify-write under a single `file_lock` learned about the
/// on-disk file, so the subsequent write can skip re-reading and re-parsing it.
pub(super) enum ReadPrevious {
    /// The file was read and verified (or was missing, or corrupt bytes were
    /// already archived); `Option<Value>` holds the decoded prior payload if
    /// valid for `.last-good.bak`.
    Verified(Option<Value>),
    /// Corrupt bytes could not be archived during read (or an unexpected read
    /// state occurred), so the write must re-run `ensure_writable_inner`.
    NeedsRecheck,
}

impl Store {
    /// Brings backups in line with the live stores, for installs that wrote
    /// them before backups followed the live file's protection: rewrites
    /// each last-good backup without stale or plaintext secrets, drops the
    /// pre-vault copy of `sites.json` unless a migration is still running,
    /// and removes temporary files an earlier run left behind. Corrupt-file
    /// copies are kept verbatim for manual recovery.
    pub async fn scrub_secret_backups(&self) {
        for name in ["sites.json", "settings.json"] {
            let path = self.dir.join(name);
            let lock = self.lock_for(&path).await;
            let _guard = lock.lock().await;
            let read = |path: PathBuf| async move {
                let raw = tokio::fs::read_to_string(&path).await.ok()?;
                decode_versioned_store(&path, serde_json::from_str(&raw).ok()?).ok()
            };
            let (Some(live), Some(backup)) = (
                read(path.clone()).await,
                read(path.with_extension("last-good.bak")).await,
            ) else {
                continue;
            };
            let scrubbed = backup_without_stale_secrets(backup.clone(), &live);
            if scrubbed != backup
                && let Err(error) = write_backup(&path, scrubbed).await
            {
                log::warn!("Could not scrub the {name} backup: {error:#}");
            }
        }

        // Earlier versions removed the migration marker but not its backup,
        // which then came back as a "recovered" marker on every read.
        let marker = self.dir.join("vault-migration.json");
        if !tokio::fs::try_exists(&marker).await.unwrap_or(true) {
            let _ = tokio::fs::remove_file(marker.with_extension("last-good.bak")).await;
        }

        let migration: Value = tokio::fs::read_to_string(&marker)
            .await
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or(Value::Null);
        let migrating = decode_versioned_store(Path::new("vault-migration.json"), migration)
            .ok()
            .and_then(|value| value.get("status").cloned())
            == Some(Value::String("inProgress".into()));
        if !migrating {
            match tokio::fs::remove_file(self.dir.join("sites.pre-stronghold.bak")).await {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => log::warn!("Could not remove the pre-vault backup: {error}"),
            }
        }

        let Ok(mut entries) = tokio::fs::read_dir(&self.dir).await else {
            return;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name();
            if let Some(pid) = name.to_str().and_then(store_tmp_pid)
                && pid != std::process::id()
            {
                let _ = tokio::fs::remove_file(entry.path()).await;
            }
        }
    }

    fn storage_issue(&self, path: &Path, issue: StorageIssue, detail: String) {
        log::warn!("Store {}: {issue:?}: {detail}", path.display());
        self.storage_issues
            .lock()
            .unwrap()
            .insert(path.to_owned(), (issue, detail));
    }

    pub fn storage_warnings(&self) -> Vec<StorageWarning> {
        let mut warnings: Vec<StorageWarning> = self
            .storage_issues
            .lock()
            .unwrap()
            .iter()
            .map(|(path, (issue, _))| StorageWarning {
                file: path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                code: *issue,
            })
            .collect();
        warnings.sort_by(|a, b| a.file.cmp(&b.file));
        warnings
    }

    /// Refuses to write `path` while it holds what saving would lose: a
    /// newer FTPeach's data, or bytes no copy of could be kept. Unreadable
    /// bytes are copied aside first, so a store damaged while FTPeach runs is
    /// not lost either.
    pub(super) async fn ensure_writable(&self, path: &Path) -> Result<()> {
        self.ensure_writable_inner(path).await.map(|_| ())
    }

    fn check_storage_writable(&self, path: &Path) -> Result<()> {
        if let Some((issue, detail)) = self.storage_issues.lock().unwrap().get(path)
            && let Some(code) = issue.refusal()
        {
            anyhow::bail!(CommandError::new(
                code,
                format!("Store is read-only: {detail}")
            ));
        }
        Ok(())
    }

    async fn ensure_writable_inner(&self, path: &Path) -> Result<Option<Value>> {
        self.check_storage_writable(path)?;
        match read_with_retry(path).await {
            Ok(raw) => {
                let decoded = serde_json::from_slice::<Value>(&raw)
                    .context("parsing JSON")
                    .and_then(|value| decode_versioned_store(path, value));
                match decoded {
                    Ok(previous) => Ok(Some(previous)),
                    Err(error) => {
                        if is_newer(&error) {
                            return Err(error);
                        }
                        if let Err(kept) = self.archive_corrupt(path, &raw).await {
                            anyhow::bail!(CommandError::new(
                                ErrorCode::StoreUnreadable,
                                format!(
                                    "refusing to overwrite an unreadable store without a copy: {kept:#}"
                                ),
                            ));
                        }
                        Ok(None)
                    }
                }
            }
            Err(error) if is_missing(&error) => Ok(None),
            Err(error) if is_sharing_violation(&error) => Err(error.into()),
            Err(error) => {
                anyhow::bail!(CommandError::new(
                    ErrorCode::StoreUnreadable,
                    format!("refusing to overwrite unreadable store: {error}"),
                ))
            }
        }
    }

    pub(super) async fn read_json<T: serde::de::DeserializeOwned>(
        &self,
        path: &Path,
        fallback: T,
    ) -> T {
        self.read_json_inner(path)
            .await
            .ok()
            .and_then(|(value, _)| value)
            .unwrap_or(fallback)
    }

    /// Reads `path` before a read-modify-write, delete, or snapshot operation.
    /// Unlike `read_json`, a persistent Windows sharing violation returns
    /// `Err` (`ErrorCode::FileInUse`) instead of falling back to an empty
    /// default that the subsequent write could commit over real user data.
    pub(super) async fn read_json_for_write<T: serde::de::DeserializeOwned>(
        &self,
        path: &Path,
        fallback: T,
    ) -> Result<T> {
        Ok(self.read_json_inner(path).await?.0.unwrap_or(fallback))
    }

    /// Like `read_json_for_write`, also returning the decoded prior `Value` so
    /// `write_json_with_previous` under the same `file_lock` can write
    /// `.last-good.bak` without re-reading and re-parsing the file from disk.
    pub(super) async fn read_json_for_write_with_previous<T: serde::de::DeserializeOwned>(
        &self,
        path: &Path,
        fallback: T,
    ) -> Result<(T, ReadPrevious)> {
        let (value, previous) = self.read_json_inner(path).await?;
        Ok((value.unwrap_or(fallback), previous))
    }

    async fn read_json_inner<T: serde::de::DeserializeOwned>(
        &self,
        path: &Path,
    ) -> Result<(Option<T>, ReadPrevious)> {
        match read_with_retry(path).await {
            Ok(raw) => {
                let decoded_value = serde_json::from_slice::<Value>(&raw)
                    .context("parsing JSON")
                    .and_then(|value| decode_versioned_store(path, value));
                let parsed = decoded_value.and_then(|decoded| {
                    let typed = serde_json::from_value::<T>(decoded.clone())
                        .context("decoding store payload")?;
                    Ok((typed, decoded))
                });
                match parsed {
                    Ok((value, decoded)) => {
                        Ok((Some(value), ReadPrevious::Verified(Some(decoded))))
                    }
                    Err(error) => {
                        if is_newer(&error) {
                            self.storage_issue(path, StorageIssue::Newer, format!("{error:#}"));
                            return Ok((None, ReadPrevious::Verified(None)));
                        }
                        // With a copy of its bytes kept, nothing is lost by
                        // saving over it; without one, it stays as it is.
                        let (issue, archived) = match self.archive_corrupt(path, &raw).await {
                            Ok(()) => (StorageIssue::Replaced, true),
                            Err(kept) => {
                                log::warn!(
                                    "Could not keep a copy of the unreadable {}: {kept:#}",
                                    path.display()
                                );
                                (StorageIssue::Unreadable, false)
                            }
                        };
                        let previous = if archived {
                            ReadPrevious::Verified(None)
                        } else {
                            ReadPrevious::NeedsRecheck
                        };
                        let last_good = path.with_extension("last-good.bak");
                        let recovered = match read_to_string_with_retry(&last_good).await {
                            Ok(raw) => serde_json::from_str::<Value>(&raw)
                                .context("parsing last-good JSON")
                                .and_then(|value| decode_versioned_store(&last_good, value))
                                .and_then(|value| {
                                    serde_json::from_value(value)
                                        .context("decoding last-good payload")
                                })
                                .ok(),
                            Err(_) => None,
                        };
                        if let Some(value) = recovered {
                            self.storage_issue(
                                path,
                                StorageIssue::Recovered,
                                format!("{error:#}; recovered from last-good backup"),
                            );
                            Ok((Some(value), previous))
                        } else {
                            self.storage_issue(path, issue, format!("{error:#}"));
                            Ok((None, previous))
                        }
                    }
                }
            }
            Err(error) => {
                if is_sharing_violation(&error) {
                    log::warn!(
                        "Store {} is temporarily locked by another process: {error}",
                        path.display()
                    );
                    return Err(error.into());
                } else if !is_missing(&error) {
                    self.storage_issue(path, StorageIssue::Unreadable, error.to_string());
                } else {
                    let backup = path.with_extension("last-good.bak");
                    match read_to_string_with_retry(&backup).await {
                        Ok(raw) => {
                            let recovered = serde_json::from_str::<Value>(&raw)
                                .context("parsing last-good JSON")
                                .and_then(|value| decode_versioned_store(&backup, value))
                                .and_then(|value| {
                                    serde_json::from_value(value)
                                        .context("decoding last-good payload")
                                });
                            match recovered {
                                Ok(value) => {
                                    self.storage_issue(
                                        path,
                                        StorageIssue::Recovered,
                                        "Main store missing; recovered from last-good backup"
                                            .into(),
                                    );
                                    return Ok((Some(value), ReadPrevious::Verified(None)));
                                }
                                // The store itself is missing and its backup stays
                                // as it is: a save makes a new store.
                                Err(error) => self.storage_issue(
                                    path,
                                    StorageIssue::Replaced,
                                    format!("{error:#}"),
                                ),
                            }
                        }
                        Err(error) if is_missing(&error) => {}
                        Err(error) if is_sharing_violation(&error) => {
                            log::warn!(
                                "Store backup {} is temporarily locked by another process: {error}",
                                backup.display()
                            );
                            return Err(error.into());
                        }
                        Err(error) => {
                            self.storage_issue(path, StorageIssue::Replaced, error.to_string())
                        }
                    }
                }
                Ok((None, ReadPrevious::Verified(None)))
            }
        }
    }

    /// Replaces `path` with `data`. The previous contents become the
    /// last-good backup only if they still decode as a `T`, so a file of the
    /// wrong shape never displaces a backup that could be recovered.
    pub(super) async fn write_json<T: serde::Serialize + serde::de::DeserializeOwned>(
        &self,
        path: &Path,
        data: &T,
    ) -> Result<()> {
        self.write_json_with_previous(path, data, ReadPrevious::NeedsRecheck)
            .await
    }

    /// Like `write_json`, reusing `previous` from `read_json_for_write_with_previous`
    /// under the same `file_lock` so the on-disk file is not read and parsed twice.
    pub(super) async fn write_json_with_previous<
        T: serde::Serialize + serde::de::DeserializeOwned,
    >(
        &self,
        path: &Path,
        data: &T,
        previous: ReadPrevious,
    ) -> Result<()> {
        self.write_json_unnamed(path, data, previous, false)
            .await
            .map_err(|error| self.map_write_error(path, error))
    }

    /// Like `write_json_with_previous`, but skips disk writes and fsyncs when
    /// the serialized value matches the validated on-disk value.
    pub(super) async fn write_json_if_changed<T: serde::Serialize + serde::de::DeserializeOwned>(
        &self,
        path: &Path,
        data: &T,
        previous: ReadPrevious,
    ) -> Result<()> {
        self.write_json_unnamed(path, data, previous, true)
            .await
            .map_err(|error| self.map_write_error(path, error))
    }

    fn map_write_error(&self, path: &Path, error: anyhow::Error) -> anyhow::Error {
        // Refused by Windows: what the user can act on is the folder.
        if CommandError::from_anyhow(&error).code == ErrorCode::PermissionDenied {
            log::warn!("Could not save {}: {error:#}", path.display());
            anyhow::Error::new(CommandError::new(
                ErrorCode::StoreNotWritable,
                self.dir.display().to_string(),
            ))
        } else {
            error
        }
    }

    async fn write_json_unnamed<T: serde::Serialize + serde::de::DeserializeOwned>(
        &self,
        path: &Path,
        data: &T,
        previous: ReadPrevious,
        skip_if_unchanged: bool,
    ) -> Result<()> {
        let previous = match previous {
            ReadPrevious::Verified(prev) => {
                self.check_storage_writable(path)?;
                prev
            }
            ReadPrevious::NeedsRecheck => self.ensure_writable_inner(path).await?,
        };
        let value = serde_json::to_value(data)?;
        if skip_if_unchanged && previous.as_ref() == Some(&value) {
            return Ok(());
        }
        tokio::fs::create_dir_all(&self.dir)
            .await
            .context("creating the settings store directory")?;
        let tmp = path.with_extension(format!(
            "{}.{}.tmp",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis()
        ));
        let body = serde_json::to_string_pretty(&encode_versioned_store(path, value.clone()))?;
        write_synced(&tmp, body.as_bytes())
            .await
            .context("writing tmp file")?;
        if let Some(previous) =
            previous.filter(|previous| serde_json::from_value::<T>(previous.clone()).is_ok())
            && let Err(error) =
                write_backup(path, backup_without_stale_secrets(previous, &value)).await
        {
            self.storage_issue(
                path,
                StorageIssue::BackupNotUpdated,
                format!("last-good backup not updated: {error:#}"),
            );
        }
        if let Err(error) = rename_with_retry(&tmp, path).await {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(error).context("renaming tmp file into place");
        }
        Ok(())
    }

    async fn archive_corrupt(&self, path: &Path, raw: &[u8]) -> Result<()> {
        let _guard = self.corrupt_archive_lock.lock().await;
        archive_corrupt_inner(path, raw).await
    }

    pub(super) async fn lock_for(&self, path: &Path) -> Arc<AsyncMutex<()>> {
        let mut locks = self.write_locks.lock().unwrap();
        locks
            .entry(path.to_path_buf())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }
}
