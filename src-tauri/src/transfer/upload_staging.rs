//! The staging files uploads write on the server: by attempt while one runs,
//! by destination once it is paused.
//!
//! Kept below the session layer on purpose: a session being torn down has to
//! delete what is staged for its connection while it can still reach the
//! server. Deciding whether a staging file may be appended to is
//! `application::upload_resume`'s job; this is only the record of what exists.

use crate::protocol::ProtocolBackend;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex as StdMutex, OnceLock};
use std::time::SystemTime;

/// Pause marks are set by cancellation and consumed by the upload it aborts.
/// A mark for anything else (a download, an upload whose task already failed)
/// has no consumer, so the set is bounded the way the pool bounds cancelled ids.
pub(crate) const MARK_CAP: usize = 256;

/// Identifies the destination a staging file is staged for. Keyed by
/// destination rather than by transfer id because every retry mints a fresh
/// attempt id, while the destination is what the staging file actually belongs
/// to — and what a competing upload would collide with.
#[derive(PartialEq, Eq, Hash, Clone)]
pub struct Key {
    pub connection_id: String,
    pub remote_path: String,
}

/// What the local source looked like when the paused attempt was reading it.
/// Size and mtime are the same quick check rsync trusts by default; here it is
/// only the first of two gates, never the last word.
#[derive(PartialEq, Eq, Clone, Copy)]
pub struct SourcePin {
    size: u64,
    mtime: Option<SystemTime>,
}

impl SourcePin {
    pub(crate) fn size(&self) -> u64 {
        self.size
    }
}

pub async fn pin(local_path: &Path) -> Option<SourcePin> {
    let metadata = tokio::fs::metadata(local_path).await.ok()?;
    Some(SourcePin {
        size: metadata.len(),
        mtime: metadata.modified().ok(),
    })
}

pub(crate) struct Paused {
    pub(crate) staging_path: String,
    pub(crate) server: String,
    pub(crate) local_path: String,
    pub(crate) pin: SourcePin,
    /// How far the paused attempt last reported, for showing before the next
    /// attempt has proven anything. Never what the resume appends from.
    pub(crate) staged: u64,
    /// The attempt that paused, so a Stop sent to it later finds this file.
    attempt: String,
}

struct Active {
    key: Key,
    staging_path: String,
    server: String,
}

#[derive(Default)]
struct State {
    paused: HashMap<Key, Paused>,
    marks: Vec<String>,
    /// Staging files of attempts still running, so a disconnect that overtakes
    /// one can delete its file while the connection still reaches it.
    active: HashMap<String, Active>,
    /// Staging `.part` files whose removal failed or was interrupted, keyed by
    /// `(server, staging_path)`, so the next connection to `server` removes them.
    stranded: HashSet<(String, String)>,
}

/// How many stranded staging paths a file kept between runs may name.
const MAX_STRANDED_STAGING: usize = 1024;

/// Where stranded `.part` staging files are kept while FTPeach is closed.
static STRANDED_STAGING_FILE: OnceLock<PathBuf> = OnceLock::new();

#[derive(serde::Serialize, serde::Deserialize)]
struct StrandedStaging {
    server: String,
    staging: String,
}

fn is_own_staging(path: &str) -> bool {
    if path.is_empty()
        || path.contains(['\r', '\n', '\0'])
        || crate::protocol::validate_remote_path(path).is_err()
    {
        return false;
    }
    let Some((_, base)) = path.rsplit_once('/') else {
        return false;
    };
    base.strip_prefix(".ftpeach-")
        .and_then(|rest| rest.strip_suffix(".part"))
        .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
}

/// Keeps stranded `.part` staging files in `data_dir` across restarts and loads
/// any left by an earlier run.
pub fn keep_stranded_in(data_dir: &Path) {
    let path = data_dir.join("stranded-staging.json");
    load_stranded_staging(&path);
    let _ = STRANDED_STAGING_FILE.set(path);
}

fn load_stranded_staging(path: &Path) {
    let records: Vec<StrandedStaging> = match std::fs::read(path) {
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(records) => records,
            Err(error) => {
                log::warn!("Ignored {}: {error}", path.display());
                return;
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
        Err(error) => {
            log::warn!("Could not read {}: {error}", path.display());
            return;
        }
    };
    let mut state = state().lock().unwrap();
    for record in records.into_iter().take(MAX_STRANDED_STAGING) {
        if record.server.is_empty() || !is_own_staging(&record.staging) {
            log::warn!(
                "Ignored a stranded staging record that names a file FTPeach did not make: {}",
                record.staging
            );
            continue;
        }
        if state.stranded.len() >= MAX_STRANDED_STAGING {
            break;
        }
        state.stranded.insert((record.server, record.staging));
    }
}

fn write_stranded_staging(path: &Path) -> std::io::Result<()> {
    let records: Vec<StrandedStaging> = state()
        .lock()
        .unwrap()
        .stranded
        .iter()
        .filter(|(server, staging)| !server.is_empty() && is_own_staging(staging))
        .take(MAX_STRANDED_STAGING)
        .map(|(server, staging)| StrandedStaging {
            server: server.clone(),
            staging: staging.clone(),
        })
        .collect();
    if records.is_empty() {
        return match std::fs::remove_file(path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        };
    }
    let tmp = path.with_extension("json.tmp");
    if let Err(error) = std::fs::write(&tmp, serde_json::to_vec(&records)?) {
        let _ = std::fs::remove_file(&tmp);
        return Err(error);
    }
    if let Err(error) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(error);
    }
    Ok(())
}

fn save_stranded_staging() {
    static SAVING: StdMutex<()> = StdMutex::new(());
    if let Some(path) = STRANDED_STAGING_FILE.get() {
        let _saving = SAVING.lock().unwrap();
        if let Err(error) = write_stranded_staging(path) {
            log::warn!(
                "Could not keep stranded staging files in {}: {error}",
                path.display()
            );
        }
    }
}

/// Remembers a `.part` staging file on `server` that could not be removed so
/// the next connection to `server` deletes it.
pub(crate) fn strand(server: &str, staging_path: &str) {
    if server.is_empty() || staging_path.is_empty() {
        return;
    }
    let changed = {
        let mut state = state().lock().unwrap();
        state.stranded.len() < MAX_STRANDED_STAGING
            && state
                .stranded
                .insert((server.to_owned(), staging_path.to_owned()))
    };
    if changed {
        save_stranded_staging();
    }
}

/// Forgets a previously stranded `.part` staging file once it is gone or settled.
pub(crate) fn unstrand(server: &str, staging_path: &str) {
    let changed = state()
        .lock()
        .unwrap()
        .stranded
        .remove(&(server.to_owned(), staging_path.to_owned()));
    if changed {
        save_stranded_staging();
    }
}

/// Stranded `.part` staging files waiting on `server`.
pub(crate) fn stranded_for(server: &str) -> Vec<String> {
    state()
        .lock()
        .unwrap()
        .stranded
        .iter()
        .filter(|(entry_server, _)| entry_server == server)
        .map(|(_, staging)| staging.clone())
        .collect()
}

#[cfg(test)]
pub(crate) fn write_stranded_staging_for_test(path: &Path) -> std::io::Result<()> {
    write_stranded_staging(path)
}

#[cfg(test)]
pub(crate) fn load_stranded_staging_for_test(path: &Path) {
    load_stranded_staging(path);
}

/// How often, and how far apart, a refused staging removal is tried again:
/// about five seconds for the server to let go of the file.
pub(crate) const REMOVE_ATTEMPTS: u32 = 10;
pub(crate) const REMOVE_PAUSE: std::time::Duration = std::time::Duration::from_millis(500);

fn state() -> &'static StdMutex<State> {
    static STATE: OnceLock<StdMutex<State>> = OnceLock::new();
    STATE.get_or_init(Default::default)
}

/// Records that this attempt is being cancelled to pause it, not to abandon it.
/// Must be set before the pool is told to cancel, so the upload it unblocks
/// always observes the mark.
pub fn mark_paused(transfer_id: &str) {
    let mut state = state().lock().unwrap();
    if state.marks.iter().any(|id| id == transfer_id) {
        return;
    }
    state.marks.push(transfer_id.to_string());
    if state.marks.len() > MARK_CAP {
        state.marks.remove(0);
    }
}

pub fn take_pause_mark(transfer_id: &str) -> bool {
    take_mark(&mut state().lock().unwrap(), transfer_id)
}

fn take_mark(state: &mut State, transfer_id: &str) -> bool {
    if let Some(index) = state.marks.iter().position(|id| id == transfer_id) {
        state.marks.remove(index);
        return true;
    }
    false
}

#[cfg(test)]
pub fn remember(key: Key, staging_path: String, local_path: String, pin: SourcePin, staged: u64) {
    let server = key.connection_id.clone();
    remember_on_server(key, staging_path, server, local_path, pin, staged);
}

#[cfg(test)]
pub fn remember_on_server(
    key: Key,
    staging_path: String,
    server: String,
    local_path: String,
    pin: SourcePin,
    staged: u64,
) {
    state().lock().unwrap().paused.insert(
        key,
        Paused {
            staging_path,
            server,
            local_path,
            pin,
            staged,
            attempt: String::new(),
        },
    );
}

/// Records the staging file an attempt is about to write, before it starts.
pub(crate) fn begin(transfer_id: &str, key: Key, staging_path: String, server: String) {
    state().lock().unwrap().active.insert(
        transfer_id.to_owned(),
        Active {
            key,
            staging_path,
            server,
        },
    );
}

/// Settles an attempt's staging file. Under one lock with its pause mark, so
/// a Stop sent meanwhile finds either the mark or the paused entry.
///
/// `unfinished`: the attempt ended without completing, and its staging file
/// may be on the server. A paused one is kept for the next attempt. While the
/// connection is closing (`live` false) the file is left to the teardown,
/// which still reaches the server. Otherwise the caller gets the path to
/// delete, but the record stays until [`release`]: a disconnect that comes
/// before the deletion reaches the server still finds the file. A teardown
/// that got here first already deleted it.
pub(crate) fn end_attempt(
    transfer_id: &str,
    unfinished: bool,
    live: bool,
    local_path: String,
    pin: SourcePin,
    staged: u64,
) -> Option<String> {
    let mut state = state().lock().unwrap();
    let paused = take_mark(&mut state, transfer_id);
    let active = state.active.get(transfer_id)?;
    if !unfinished {
        state.active.remove(transfer_id);
        return None;
    }
    if !live {
        log::info!(
            "Staging file {} left to the cleanup of closing {}",
            active.staging_path,
            active.key.connection_id
        );
        return None;
    }
    if !paused {
        return Some(active.staging_path.clone());
    }
    let active = state.active.remove(transfer_id)?;
    let attempt = transfer_id.to_owned();
    state.paused.insert(
        active.key,
        Paused {
            staging_path: active.staging_path,
            server: active.server,
            local_path,
            pin,
            staged,
            attempt,
        },
    );
    None
}

/// The attempt's own cleanup reached the server: the record has served.
pub(crate) fn release(transfer_id: &str) {
    state().lock().unwrap().active.remove(transfer_id);
}

/// A Stop for this attempt: a pause it overtakes, still unwinding, becomes a
/// stop, and what a finished pause kept is handed to the caller to delete.
pub(crate) fn stop(transfer_id: &str) -> Option<(Key, String, String)> {
    let mut state = state().lock().unwrap();
    take_mark(&mut state, transfer_id);
    let key = state
        .paused
        .iter()
        .find(|(_, entry)| entry.attempt == transfer_id)
        .map(|(key, _)| key.clone())?;
    let entry = state.paused.remove(&key)?;
    Some((key, entry.staging_path, entry.server))
}

/// How much of this destination a paused upload reported sent, if one is
/// staged for it.
pub fn staged_len(key: &Key) -> Option<u64> {
    let state = state().lock().unwrap();
    state.paused.get(key).map(|entry| entry.staged)
}

/// Returns the staged byte length for `key` only when FTPeach holds a paused
/// upload staging file for this exact unchanged `local_path` with `staged > 0`.
pub async fn resumable_upload_len(key: &Key, local_path: &Path) -> Option<u64> {
    let local_str = local_path.to_string_lossy();
    let (expected_pin, staged) = {
        let state = state().lock().unwrap();
        let entry = state.paused.get(key)?;
        if entry.staged == 0 || entry.local_path != local_str {
            return None;
        }
        (entry.pin, entry.staged)
    };
    let current = pin(local_path).await?;
    (current == expected_pin && staged < current.size()).then_some(staged)
}

/// Exact path for a recursive journal; naming alone never authorizes deletion.
pub(crate) fn staged_path(key: &Key) -> Option<String> {
    state()
        .lock()
        .unwrap()
        .paused
        .get(key)
        .map(|entry| entry.staging_path.clone())
}

/// Drops the record of this exact staging file, so disconnect will not delete
/// it later, without consuming a newer upload's record for the same
/// destination. Returns the server name when the record was this one: only
/// then does the caller own the file.
pub(crate) fn forget_retained(key: &Key, staging_path: &str) -> Option<String> {
    let mut state = state().lock().unwrap();
    let ours = state
        .paused
        .get(key)
        .is_some_and(|entry| entry.staging_path == staging_path);
    ours.then(|| state.paused.remove(key).map(|entry| entry.server))
        .flatten()
}

/// Claiming an entry removes it: from here on the caller owns that staging file
/// and must either finish it, hand it back with [`remember`], or delete it.
pub(crate) fn take(key: &Key) -> Option<Paused> {
    state().lock().unwrap().paused.remove(key)
}

/// Single-attempt timeout for removing a `.ftpeach-*.part` staging file during
/// application shutdown, without retrying refused deletes.
const SHUTDOWN_REMOVE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(400);
/// Shared cap across all plain `.ftpeach-*.part` removals on one session during
/// shutdown so many paused uploads cannot stretch exit past the budget.
const SHUTDOWN_PLAIN_REMOVE_BUDGET: std::time::Duration = std::time::Duration::from_millis(800);

#[derive(Clone, Copy, PartialEq, Eq)]
enum RemoveOutcome {
    /// File is deleted or already absent (`NotFound`).
    Removed,
    /// `put_back_set_aside` settled on `AlreadyExists`/`NotFound` and kept `.part` on purpose.
    Kept,
    /// Server answered with a refusal after all attempts.
    Refused,
    /// Connection died, timed out, or putting back a set-aside replacement failed transiently.
    Unresponsive,
}

/// Removes a staging file, trying a refused removal again up to `attempts`
/// times: a server on Windows refuses while the session that wrote the file
/// still holds it, and that session takes a moment to close.
pub(crate) async fn remove_staging_on(
    browse: &mut (dyn ProtocolBackend + Send),
    staging_path: &str,
    attempts: u32,
) -> bool {
    matches!(
        remove_staging_with_budget(
            browse,
            staging_path,
            attempts,
            std::time::Duration::from_secs(10),
            std::time::Duration::from_secs(5),
        )
        .await,
        RemoveOutcome::Removed | RemoveOutcome::Kept
    )
}

async fn remove_staging_with_budget(
    browse: &mut (dyn ProtocolBackend + Send),
    staging_path: &str,
    attempts: u32,
    put_back_timeout: std::time::Duration,
    remove_timeout: std::time::Duration,
) -> RemoveOutcome {
    if !browse.is_connected() {
        crate::protocol::strand_set_aside(staging_path, browse.server());
        return RemoveOutcome::Unresponsive;
    }
    if !crate::protocol::put_back_set_aside_with_timeout(browse, staging_path, put_back_timeout)
        .await
    {
        return if crate::protocol::has_set_aside(browse.server(), staging_path) {
            RemoveOutcome::Unresponsive
        } else {
            RemoveOutcome::Kept
        };
    }
    for attempt in 1..=attempts {
        match tokio::time::timeout(remove_timeout, browse.remove(staging_path, false)).await {
            Ok(Ok(())) => {
                log::debug!("Removed staging file {staging_path}");
                return RemoveOutcome::Removed;
            }
            // One the pause came before is not there to remove.
            Ok(Err(error))
                if crate::ipc::CommandError::from_anyhow(&error).code
                    == crate::ipc::ErrorCode::NotFound =>
            {
                log::debug!("No staging file to remove at {staging_path}");
                return RemoveOutcome::Removed;
            }
            Ok(Err(error))
                if matches!(
                    crate::ipc::CommandError::from_anyhow(&error).code,
                    crate::ipc::ErrorCode::ConnectionLost | crate::ipc::ErrorCode::TimedOut
                ) =>
            {
                log::warn!("Connection lost while removing staging file {staging_path}: {error}");
                return RemoveOutcome::Unresponsive;
            }
            Ok(Err(_)) if attempt < attempts => tokio::time::sleep(REMOVE_PAUSE).await,
            Ok(Err(error)) => {
                log::warn!("Could not remove staging file {staging_path}: {error}");
                log_staging_left(browse, staging_path, &format!("{error:#}"));
                return RemoveOutcome::Refused;
            }
            Err(_) => {
                log::warn!("Staging cleanup timed out; retained {staging_path}");
                log_staging_left(browse, staging_path, "timed out");
                return RemoveOutcome::Unresponsive;
            }
        }
    }
    RemoveOutcome::Removed
}

/// Tells the connection's log that `staging_path` stays on the server.
pub(crate) fn log_staging_left(
    backend: &(dyn ProtocolBackend + Send),
    staging_path: &str,
    error: &str,
) {
    backend.log_event(
        "stagingLeft",
        serde_json::json!({ "path": staging_path, "error": error }),
        crate::protocol::LogKind::Error,
    );
}

/// On a new connection to `server`: puts back the files replacements there set
/// aside and no connection could put back when they were cut off, and removes
/// any staging files that belonged to uploads (never user source files from a
/// direct rename).
pub async fn put_back_stranded(browse: &mut (dyn ProtocolBackend + Send), server: &str) {
    let mut handled = HashSet::new();
    for entry in crate::protocol::stranded_on(server) {
        handled.insert(entry.key.clone());
        if entry.delete_staging {
            if remove_staging_on(browse, &entry.key, 1).await {
                unstrand(server, &entry.key);
            }
        } else {
            let _ = crate::protocol::put_back_set_aside(browse, &entry.key).await;
        }
    }
    for staging_path in stranded_for(server) {
        // Never touch a staging file already handled by set-aside recovery or
        // whose replaced original is still set aside.
        if handled.contains(&staging_path) || crate::protocol::has_set_aside(server, &staging_path)
        {
            continue;
        }
        if !browse.is_connected() {
            break;
        }
        let timeout = std::time::Duration::from_secs(5);
        match remove_staging_with_budget(browse, &staging_path, 1, timeout, timeout).await {
            RemoveOutcome::Removed | RemoveOutcome::Refused => unstrand(server, &staging_path),
            RemoveOutcome::Kept => {}
            RemoveOutcome::Unresponsive => break,
        }
    }
}

/// Strands any unfinished set-aside replacements and staging files if teardown
/// is cancelled mid-loop (e.g. when `TEARDOWN_DEADLINE` expires).
struct StrandRemaining(Vec<(String, String)>);

impl Drop for StrandRemaining {
    fn drop(&mut self) {
        for (staging_path, server) in self.0.drain(..) {
            if !crate::protocol::strand_set_aside(&staging_path, &server) {
                strand(&server, &staging_path);
            }
        }
    }
}

/// Abandons everything held for a connection. Takes the browsing backend
/// directly because teardown already owns the session: the deletions have to
/// happen while the connection can still reach the server, and once it is
/// closed no route to those files is left.
fn take_abandoned(connection_id: &str) -> Vec<(String, String)> {
    let mut state = state().lock().unwrap();
    let keys: Vec<Key> = state
        .paused
        .keys()
        .filter(|key| key.connection_id == connection_id)
        .cloned()
        .collect();
    let mut abandoned: Vec<(String, String)> = keys
        .iter()
        .filter_map(|key| state.paused.remove(key))
        .map(|entry| (entry.staging_path, entry.server))
        .collect();
    // Uploads the disconnect cut off: their own cleanup finds no session.
    state.active.retain(|_, active| {
        if active.key.connection_id != connection_id {
            return true;
        }
        abandoned.push((
            std::mem::take(&mut active.staging_path),
            std::mem::take(&mut active.server),
        ));
        false
    });
    abandoned
}

pub async fn discard_for_connection(
    browse: &mut (dyn ProtocolBackend + Send),
    connection_id: &str,
) {
    let abandoned = take_abandoned(connection_id);
    for (staging_path, _) in &abandoned {
        // Log before awaiting: cancellation of teardown must not lose paths.
        log::warn!("Disconnect cleanup pending for {connection_id}: {staging_path}");
    }
    let mut guard = StrandRemaining(abandoned);
    let mut socket_unresponsive = false;
    while let Some((staging_path, server)) = guard.0.last().cloned() {
        if socket_unresponsive {
            if !crate::protocol::strand_set_aside(&staging_path, &server) {
                strand(&server, &staging_path);
            }
        } else {
            match remove_staging_with_budget(
                browse,
                &staging_path,
                REMOVE_ATTEMPTS,
                std::time::Duration::from_secs(10),
                std::time::Duration::from_secs(5),
            )
            .await
            {
                RemoveOutcome::Removed | RemoveOutcome::Kept => unstrand(&server, &staging_path),
                RemoveOutcome::Refused => strand(&server, &staging_path),
                RemoveOutcome::Unresponsive => {
                    socket_unresponsive = true;
                    if !crate::protocol::strand_set_aside(&staging_path, &server) {
                        strand(&server, &staging_path);
                    }
                }
            }
        }
        guard.0.pop();
    }
}

/// Shutdown counterpart to [`discard_for_connection`]: gives any active
/// `SET_ASIDE` replacement a priority budget to restore the original file on
/// a live server (falling back to `stranded-replacements.json` on timeout or
/// dead socket), while capping plain `.ftpeach-*.part` removals to a single
/// short-timeout attempt with no retries.
pub async fn discard_for_connection_for_shutdown(
    browse: &mut (dyn ProtocolBackend + Send),
    connection_id: &str,
) {
    let mut abandoned = take_abandoned(connection_id);
    for (staging_path, _) in &abandoned {
        log::warn!("Shutdown cleanup pending for {connection_id}: {staging_path}");
    }
    // `guard.0.last()` pops from the back, so placing `has_set_aside == true`
    // entries at the end ensures they consume the priority budget first.
    abandoned
        .sort_by_key(|(staging_path, server)| crate::protocol::has_set_aside(server, staging_path));
    let set_aside_deadline =
        tokio::time::Instant::now() + crate::protocol::SET_ASIDE_SHUTDOWN_BUDGET;
    let mut plain_deadline: Option<tokio::time::Instant> = None;
    let mut socket_unresponsive = false;
    let mut attempted = std::collections::HashSet::new();
    let mut guard = StrandRemaining(abandoned);
    while let Some((staging_path, server)) = guard.0.last().cloned() {
        attempted.insert(staging_path.clone());
        if crate::protocol::has_set_aside(&server, &staging_path) {
            let remaining =
                set_aside_deadline.saturating_duration_since(tokio::time::Instant::now());
            if socket_unresponsive || remaining.is_zero() {
                if !crate::protocol::strand_set_aside(&staging_path, &server) {
                    strand(&server, &staging_path);
                }
            } else {
                match remove_staging_with_budget(
                    browse,
                    &staging_path,
                    1,
                    remaining,
                    SHUTDOWN_REMOVE_TIMEOUT,
                )
                .await
                {
                    RemoveOutcome::Removed | RemoveOutcome::Kept => {
                        unstrand(&server, &staging_path)
                    }
                    RemoveOutcome::Refused => strand(&server, &staging_path),
                    RemoveOutcome::Unresponsive => {
                        socket_unresponsive = true;
                        if !crate::protocol::strand_set_aside(&staging_path, &server) {
                            strand(&server, &staging_path);
                        }
                    }
                }
            }
        } else if !socket_unresponsive {
            let deadline = *plain_deadline
                .get_or_insert_with(|| tokio::time::Instant::now() + SHUTDOWN_PLAIN_REMOVE_BUDGET);
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                strand(&server, &staging_path);
            } else {
                match remove_staging_with_budget(
                    browse,
                    &staging_path,
                    1,
                    std::time::Duration::ZERO,
                    remaining.min(SHUTDOWN_REMOVE_TIMEOUT),
                )
                .await
                {
                    RemoveOutcome::Removed | RemoveOutcome::Kept => {
                        unstrand(&server, &staging_path)
                    }
                    RemoveOutcome::Refused => strand(&server, &staging_path),
                    RemoveOutcome::Unresponsive => {
                        socket_unresponsive = true;
                        strand(&server, &staging_path);
                    }
                }
            }
        } else {
            strand(&server, &staging_path);
        }
        guard.0.pop();
    }

    if socket_unresponsive {
        return;
    }

    // Also try to restore any stranded set-aside entries on this server (such
    // as an interrupted direct rename) while the browse connection is still open.
    let server = browse.server().to_owned();
    for entry in crate::protocol::stranded_on(&server) {
        if !attempted.insert(entry.key.clone()) {
            continue;
        }
        let remaining = set_aside_deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        if crate::protocol::put_back_set_aside_with_timeout(browse, &entry.key, remaining).await
            && entry.delete_staging
        {
            if tokio::time::timeout(SHUTDOWN_REMOVE_TIMEOUT, browse.remove(&entry.key, false))
                .await
                .is_err()
            {
                break;
            }
        } else {
            break;
        }
    }
}

/// Release RAM even when shutdown exhausted its network budget. Any set-aside
/// replacements for those staging files are persisted to disk so the next
/// connection to the server puts the original files back.
pub fn retain_for_connection(connection_id: &str) {
    let retained: Vec<(String, String)> = {
        let mut state = state().lock().unwrap();
        let mut retained = Vec::new();
        state.paused.retain(|key, entry| {
            if key.connection_id != connection_id {
                return true;
            }
            log::warn!(
                "Disconnected staging retained for {connection_id}: {}",
                entry.staging_path
            );
            retained.push((
                std::mem::take(&mut entry.staging_path),
                std::mem::take(&mut entry.server),
            ));
            false
        });
        state.active.retain(|_, active| {
            if active.key.connection_id != connection_id {
                return true;
            }
            log::warn!(
                "Disconnected staging retained for {connection_id}: {}",
                active.staging_path
            );
            retained.push((
                std::mem::take(&mut active.staging_path),
                std::mem::take(&mut active.server),
            ));
            false
        });
        retained
    };
    for (staging_path, server) in retained {
        if !crate::protocol::strand_set_aside(&staging_path, &server) {
            strand(&server, &staging_path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn resumable_upload_len_verifies_local_path_pin_and_incomplete_bounds() {
        let root =
            std::env::temp_dir().join(format!("ftpeach-upload-staging-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let local = root.join("payload.bin");
        let other = root.join("other.bin");
        std::fs::write(&local, b"0123456789").unwrap();
        std::fs::write(&other, b"0123456789").unwrap();
        let initial_pin = pin(&local).await.unwrap();

        let key = Key {
            connection_id: format!("conn-{}", uuid::Uuid::new_v4()),
            remote_path: "/srv/payload.bin".into(),
        };
        let insert = |staged: u64| {
            state().lock().unwrap().paused.insert(
                key.clone(),
                Paused {
                    staging_path: "/srv/.ftpeach-part-1".into(),
                    server: "sftp".into(),
                    local_path: local.to_string_lossy().into_owned(),
                    pin: initial_pin,
                    staged,
                    attempt: "attempt-1".into(),
                },
            );
        };

        // Valid incomplete paused upload returns its staged byte count.
        insert(4);
        assert_eq!(resumable_upload_len(&key, &local).await, Some(4));

        // Different local source path is rejected.
        assert_eq!(resumable_upload_len(&key, &other).await, None);

        // 0-byte or already-complete staging is not offered for Resume.
        insert(0);
        assert_eq!(resumable_upload_len(&key, &local).await, None);
        insert(10);
        assert_eq!(resumable_upload_len(&key, &local).await, None);

        // Editing the local file invalidates the recorded SourcePin.
        insert(4);
        std::fs::write(&local, b"0123456789-modified").unwrap();
        assert_eq!(resumable_upload_len(&key, &local).await, None);

        state().lock().unwrap().paused.remove(&key);
        let _ = std::fs::remove_dir_all(&root);
    }
}
