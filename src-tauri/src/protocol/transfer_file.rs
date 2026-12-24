//! Shared local-file policy for downloads.

use crate::ipc::ErrorCode;
use crate::protocol::fail;
use anyhow::{Context, Result};
use std::path::{Path, PathBuf};

#[cfg(test)]
pub const PARTIAL_SUFFIX: &str = ".ftpeach-part";

#[cfg(test)]
pub fn partial_path(destination: &Path) -> PathBuf {
    let mut name = destination.file_name().unwrap_or_default().to_os_string();
    name.push(PARTIAL_SUFFIX);
    destination.with_file_name(name)
}

#[derive(serde::Serialize, serde::Deserialize, PartialEq, Eq, Clone)]
pub struct SourceIdentity {
    pub endpoint: String,
    pub remote_path: String,
    pub size: Option<u64>,
    pub version: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct ResumeRecord {
    source: SourceIdentity,
    artifact: uuid::Uuid,
}

fn sidecar(destination: &Path) -> PathBuf {
    let mut name = destination.as_os_str().to_os_string();
    name.push(".ftpeach-resume.json");
    PathBuf::from(name)
}

/// Diagnostic paths only: a sidecar is not proof of current object ownership.
pub(crate) fn retained_paths(destination: &Path) -> Vec<PathBuf> {
    let metadata = sidecar(destination);
    match read_record(&metadata) {
        Some(record) => vec![artifact_path(destination, record.artifact), metadata],
        None => Vec::new(),
    }
}

/// The resume record is another writable destination, so a parallel download
/// cannot select it as its own output while this transfer is using it.
pub fn reserve(destination: &Path) -> Result<DownloadReservation> {
    reserve_with_owner(destination, None)
}

fn reserve_with_owner(destination: &Path, owner: Option<String>) -> Result<DownloadReservation> {
    use crate::local_fs::target_reservation::Reservation;
    let target = Reservation::acquire_with_owner(&destination.to_string_lossy(), owner.clone())?;
    let metadata = Reservation::acquire_with_owner(&sidecar(destination).to_string_lossy(), owner)?;
    let keys = [target.key_str().to_owned(), metadata.key_str().to_owned()];
    let mut active = active_downloads().lock().unwrap();
    anyhow::ensure!(
        !keys.iter().any(|key| active.contains(key)),
        "Another download is using this destination or its resume metadata"
    );
    active.extend(keys.iter().cloned());
    Ok(DownloadReservation {
        _leases: (target, metadata),
        keys,
    })
}

fn active_downloads() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static ACTIVE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    ACTIVE.get_or_init(Default::default)
}

/// Root leases can be shared by one recursive operation, but its individual
/// downloads must never share a target or sidecar with one another.
pub struct DownloadReservation {
    _leases: (
        crate::local_fs::target_reservation::Reservation,
        crate::local_fs::target_reservation::Reservation,
    ),
    keys: [String; 2],
}
impl Drop for DownloadReservation {
    fn drop(&mut self) {
        let mut active = active_downloads().lock().unwrap();
        for key in &self.keys {
            active.remove(key);
        }
    }
}

/// Whether `name` is a working file a transfer keeps beside its destination:
/// a partial `.ftpeach-<uuid>.part` (a download's, a copy's, or an upload's
/// staging on a server), a download's `<name>.ftpeach-resume.json`, and that
/// record's `.ftpeach-<uuid>.json` while it is written.
pub(crate) fn is_artifact_name(name: &str) -> bool {
    let staged = |suffix| {
        name.strip_prefix(".ftpeach-")
            .and_then(|rest| rest.strip_suffix(suffix))
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
    };
    staged(".part") || staged(".json") || name.ends_with(".ftpeach-resume.json")
}

fn artifact_path(destination: &Path, id: uuid::Uuid) -> PathBuf {
    destination.with_file_name(format!(".ftpeach-{id}.part"))
}

pub(crate) async fn rename_no_replace(source: &Path, destination: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        use crate::local_fs::long_path;
        use std::os::windows::ffi::OsStrExt;
        use windows::{
            Win32::Storage::FileSystem::{MOVE_FILE_FLAGS, MoveFileExW},
            core::PCWSTR,
        };
        let source: Vec<u16> = long_path(source)?
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        let destination: Vec<u16> = long_path(destination)?
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        // SAFETY: both buffers are NUL-terminated and live through the call.
        // Omitting REPLACE_EXISTING makes a racing destination an error.
        unsafe {
            MoveFileExW(
                PCWSTR(source.as_ptr()),
                PCWSTR(destination.as_ptr()),
                MOVE_FILE_FLAGS(0),
            )
        }
        // The HRESULT wraps the system error code in its low word. As an
        // `io::Error` it keeps its kind, so a taken name or a file in use is
        // reported as that instead of as an unexpected failure.
        .map_err(|error| std::io::Error::from_raw_os_error(error.code().0 & 0xFFFF))?;
    }
    #[cfg(unix)]
    {
        crate::local_fs::unix_file::rename_no_replace(source, destination)?;
    }
    Ok(())
}

/// Open the actual artifact without following a final reparse point. Exclusive
/// Windows sharing prevents its replacement while the transfer owns the handle.
pub fn open_artifact(path: &Path, create_new: bool) -> Result<std::fs::File> {
    crate::local_fs::filesystem_safety::ensure_path_no_reparse_points_now(path)?;
    let mut options = std::fs::OpenOptions::new();
    options.read(true).write(true).create_new(create_new);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000).share_mode(0);
    }
    let file = options.open(path)?;
    anyhow::ensure!(
        file.metadata()?.is_file(),
        "Transfer artifact is not a regular file"
    );
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle},
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: file owns the live handle and info is valid writable storage.
        unsafe {
            GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info)?;
        }
        anyhow::ensure!(
            info.nNumberOfLinks == 1 && info.dwFileAttributes & 0x400 == 0,
            "Transfer artifact is linked or a reparse point"
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        anyhow::ensure!(
            file.metadata()?.nlink() == 1,
            "Transfer artifact has multiple links"
        );
    }
    Ok(file)
}

pub async fn prepare(
    destination: &Path,
    resume: bool,
    source: SourceIdentity,
    origin: crate::local_fs::provenance::Origin,
) -> Result<(PathBuf, u64)> {
    let metadata = sidecar(destination);
    let (existing, has_sidecar) = match while_busy(|| async { open_artifact(&metadata, false) })
        .await
    {
        Ok(mut file) => {
            use std::io::Read;
            let mut bytes = Vec::new();
            file.by_ref().take(16 * 1024).read_to_end(&mut bytes)?;
            if bytes.is_empty() {
                // A 0-byte sidecar can be left by a hard OS power loss after
                // atomic rename without fsync; treat it as absent and replace it.
                (None, true)
            } else {
                let record = serde_json::from_slice::<ResumeRecord>(&bytes).context(
                    "Invalid resume sidecar; preserve it and choose a new destination or explicitly remove it",
                )?;
                (Some(record), true)
            }
        }
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
        {
            (None, false)
        }
        Err(error) => return Err(error),
    };
    if resume
        && source.version.is_some()
        && source.size.is_some()
        && let Some(record) = existing
        && record.source == source
    {
        let path = artifact_path(destination, record.artifact);
        // Held by another program, the partial is not given up for a new
        // one: the record would then name the new one, and nothing would
        // ever remove the old.
        let opened = while_busy(|| async { open_artifact(&path, false) }).await;
        if let Err(error) = &opened
            && busy(error)
        {
            return Err(opened.unwrap_err());
        }
        if let Ok(file) = opened {
            let start = file.metadata()?.len();
            if source.size.is_some_and(|size| start <= size) {
                log::debug!(
                    "download: resuming from offset={start}; size={:?}; validation=source-identity",
                    source.size
                );
                // A resumed artifact already carries the mark, but one
                // written by a version that did not is caught up here
                // rather than committed without it.
                crate::local_fs::provenance::mark(&path, &origin);
                return Ok((path, start));
            }
        }
    }
    if resume {
        log::debug!(
            "download: starting fresh (offset=0); has_sidecar={has_sidecar}; size={:?}; has_version={}",
            source.size,
            source.version.is_some()
        );
    }
    let artifact = uuid::Uuid::new_v4();
    let path = artifact_path(destination, artifact);
    open_artifact(&path, true)?;
    // Marked on the artifact, not on the finished file: committing is a
    // rename on the same volume, which carries the stream with it, so the
    // mark cannot be lost between the last byte and the final name.
    crate::local_fs::provenance::mark(&path, &origin);
    let record = ResumeRecord { source, artifact };
    let temporary = destination.with_file_name(format!(".ftpeach-{}.json", uuid::Uuid::new_v4()));
    {
        use std::io::Write;
        let mut file = open_artifact(&temporary, true)?;
        file.write_all(&serde_json::to_vec(&record)?)?;
    }
    crate::local_fs::filesystem_safety::validate_write_destination(&metadata).await?;
    if has_sidecar {
        tokio::fs::rename(&temporary, &metadata).await?;
    } else {
        rename_no_replace(&temporary, &metadata).await?;
    }
    Ok((path, 0))
}

/// A download's hold on its local destination, from before the server is
/// asked anything until the file is committed: the destination and resume
/// record stay reserved for as long as this lives, which keeps local moves
/// and deletes of them or their folders out. Local mutations elsewhere are
/// kept out only while a step works by path (preparing, reopening and
/// committing the artifact); the bytes go through a handle. Held for the
/// whole transfer, a slow download stopped every move, delete and new folder
/// on the computer until it ended. Every backend's `download` goes through
/// it, so their local side cannot drift apart:
///
/// 1. [`DownloadTarget::reserve`] before reading remote metadata;
/// 2. [`DownloadTarget::prepare`] with the backend's own [`SourceIdentity`]
///    (FTP MDTM, SFTP attributes, WebDAV ETag; `None` when the server gives
///    none, never a made-up value);
/// 3. the backend's transport writes through [`LocalDownload::open_at`];
/// 4. [`LocalDownload::finish`] checks the length and commits;
/// 5. [`report_outcome`] sends the one terminal progress event.
pub struct DownloadTarget {
    destination: PathBuf,
    _lease: DownloadReservation,
}

impl DownloadTarget {
    pub async fn reserve(destination: &Path) -> Result<Self> {
        let owner = crate::local_fs::target_reservation::OWNER
            .try_with(Clone::clone)
            .ok();
        let dest = destination.to_path_buf();
        let lease = tokio::task::spawn_blocking(move || reserve_with_owner(&dest, owner))
            .await
            .context("joining download reservation")??;
        let _mutation = crate::local_fs::mutations::guard().read().await;
        crate::local_fs::mutations::validate_download_name(destination)?;
        crate::local_fs::filesystem_safety::validate_write_destination(destination).await?;
        Ok(Self {
            destination: destination.to_path_buf(),
            _lease: lease,
        })
    }

    /// Picks the artifact to write: the matching partial to resume, or a new
    /// one. `None` means a partial already held the whole file and has been
    /// committed, with nothing left to transfer.
    pub async fn prepare(
        self,
        resume: bool,
        source: SourceIdentity,
        origin: crate::local_fs::provenance::Origin,
        modified_at: Option<jiff::Timestamp>,
    ) -> Result<Option<LocalDownload>> {
        let expected = source.size;
        let _mutation = crate::local_fs::mutations::guard().read().await;
        let (partial, start) = prepare(&self.destination, resume, source, origin).await?;
        validate_resume_offset(start, expected)?;
        if commit_if_complete(&partial, &self.destination, start, expected, modified_at).await? {
            return Ok(None);
        }
        Ok(Some(LocalDownload {
            target: self,
            partial,
            start,
            modified_at,
        }))
    }
}

/// The artifact a download writes, still held by its [`DownloadTarget`].
pub struct LocalDownload {
    target: DownloadTarget,
    partial: PathBuf,
    start: u64,
    modified_at: Option<jiff::Timestamp>,
}

/// Disk I/O buffer size for buffered transfer reads and writes (256 KiB).
pub(crate) const IO_BUFFER_SIZE: usize = 256 * 1024;

/// Opens a local file for upload, optionally seeking to `offset`, wrapped in a
/// buffered reader so transfers do not issue small per-chunk blocking reads.
pub(crate) async fn open_upload_reader(
    local_path: &Path,
    offset: u64,
) -> Result<tokio::io::BufReader<tokio::fs::File>> {
    use tokio::io::AsyncSeekExt;
    let mut file = tokio::fs::File::open(local_path)
        .await
        .context("opening local file")?;
    if offset > 0 {
        file.seek(std::io::SeekFrom::Start(offset))
            .await
            .context("seeking local file")?;
    }
    Ok(tokio::io::BufReader::with_capacity(IO_BUFFER_SIZE, file))
}

/// Buffered writer for download partials that commits the very first non-empty
/// write directly to the underlying file before switching to 256 KiB buffering.
/// That guarantees an interrupted or cancelled fresh download never leaves a
/// 0-byte partial on disk when bytes were already received and reported.
pub struct DownloadWriter {
    inner: tokio::io::BufWriter<tokio::fs::File>,
    direct_first_write: bool,
}

impl tokio::io::AsyncWrite for DownloadWriter {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        if self.direct_first_write && !buf.is_empty() {
            let res = std::pin::Pin::new(self.inner.get_mut()).poll_write(cx, buf);
            if matches!(res, std::task::Poll::Ready(Ok(n)) if n > 0) {
                self.direct_first_write = false;
            }
            return res;
        }
        std::pin::Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

impl LocalDownload {
    /// Bytes already in the artifact, where the transfer resumes.
    pub fn start(&self) -> u64 {
        self.start
    }

    /// The artifact opened for writing at `offset`: the resume point, or 0
    /// when the server sends the whole file again, which drops what was there.
    pub async fn open_at(&self, offset: u64) -> Result<DownloadWriter> {
        use tokio::io::AsyncSeekExt;
        let file = while_busy(|| async {
            let _mutation = crate::local_fs::mutations::guard().read().await;
            open_artifact(&self.partial, false)
        })
        .await?;
        let mut file = tokio::fs::File::from_std(file);
        if offset == 0 {
            file.set_len(0).await?;
        } else {
            file.seek(std::io::SeekFrom::Start(offset))
                .await
                .context("seeking local file")?;
        }
        Ok(DownloadWriter {
            inner: tokio::io::BufWriter::with_capacity(IO_BUFFER_SIZE, file),
            direct_first_write: offset == 0,
        })
    }

    /// Ends the local side of the transfer. `written` is the transport's
    /// outcome: the total length of the artifact, flushed. On success the
    /// length is checked against `expected` and the artifact committed; on
    /// any failure, commit included, a partial this attempt created empty is
    /// removed and a resumable one is kept.
    pub async fn finish(self, written: Result<u64>, expected: Option<u64>) -> Result<()> {
        let _mutation = crate::local_fs::mutations::guard().read().await;
        let result = match written {
            Ok(length) => match validate_length(length, expected) {
                Ok(()) => commit(&self.partial, &self.target.destination, self.modified_at).await,
                Err(error) => Err(error),
            },
            Err(error) => Err(error),
        };
        if let Err(error) = &result {
            // Bytes of two versions or a taken destination when replacement was
            // refused: nothing to resume from, so clear the partial and sidecar.
            let code = crate::ipc::CommandError::from_anyhow(error).code;
            if matches!(code, ErrorCode::RemoteChanged | ErrorCode::AlreadyExists) {
                log::debug!("download: removing local .part artifact after {code:?}");
                if let Err(error) = remove_artifact(&self.partial) {
                    log::warn!("A failed download left its partial: {error:#}");
                }
            }
            remove_empty_new_partial(&self.partial, self.start).await;
            // Gone, the partial has nothing to resume; its record would only
            // be litter beside the destination.
            if tokio::fs::symlink_metadata(&self.partial).await.is_err() {
                forget_resume_record(&self.partial, &self.target.destination).await;
            }
        }
        result
    }
}

/// The terminal progress event for a finished download, whatever step it
/// ended at, so the queue row always agrees with the returned result.
pub fn report_outcome(result: &Result<()>, progress: &super::ProgressSink) {
    match result {
        Ok(()) => progress(super::ProgressInfo::Done),
        Err(error) => progress(super::ProgressInfo::failed(error)),
    }
}

pub fn validate_resume_offset(start: u64, expected: Option<u64>) -> Result<()> {
    if let Some(size) = expected
        && start > size
    {
        return Err(fail(
            ErrorCode::IntegrityMismatch,
            format!(
                "The local partial file ({start} bytes) is larger than the remote file ({size} bytes)"
            ),
        ));
    }
    Ok(())
}

/// The transport's outcome, or a `RemoteChanged` failure when the file on the
/// server is no longer the one `before` described. Only a whole read and a
/// read of the wrong length can hide a change, so only they ask the server
/// again. A change is reported only from what the server answered both
/// times: an answer missing the second time keeps the outcome as it is.
pub async fn unless_changed<F: Future<Output = SourceIdentity>>(
    written: Result<u64>,
    before: &SourceIdentity,
    after: impl FnOnce() -> F,
) -> Result<u64> {
    let may_have_changed = match &written {
        Ok(_) => true,
        Err(error) => {
            crate::ipc::CommandError::from_anyhow(error).code == ErrorCode::IntegrityMismatch
        }
    };
    if !may_have_changed || before.size.is_none() && before.version.is_none() {
        return written;
    }
    let after = after().await;
    let versions = before.version.as_ref().zip(after.version.as_ref());
    let sizes = before.size.zip(after.size);
    if versions.is_some_and(|(before, after)| before != after)
        || sizes.is_some_and(|(before, after)| before != after)
    {
        return Err(fail(
            ErrorCode::RemoteChanged,
            "The file on the server changed while it was downloading",
        ));
    }
    if written.is_ok() && versions.is_none() {
        let why = if sizes.is_some() {
            "the server gives no version, so only the size shows it did not change during the download"
        } else {
            "the server did not answer after the download, so it is not known whether the file changed meanwhile"
        };
        log::warn!("{}: {why}", before.remote_path);
    }
    written
}

pub fn validate_length(actual: u64, expected: Option<u64>) -> Result<()> {
    if let Some(expected) = expected
        && actual != expected
    {
        return Err(fail(
            ErrorCode::IntegrityMismatch,
            format!("Expected {expected} bytes, received {actual}"),
        ));
    }
    Ok(())
}

/// Finish a partial that already contains the complete remote file.
///
/// This can happen when cancellation lands after the final write but before
/// the verified partial is renamed. Handling it here keeps FTP, SFTP and
/// WebDAV identical and avoids protocol-specific edge cases such as an HTTP
/// `Range: bytes=<size>-` request being rejected with 416.
pub async fn commit_if_complete(
    partial: &Path,
    destination: &Path,
    start: u64,
    expected: Option<u64>,
    modified_at: Option<jiff::Timestamp>,
) -> Result<bool> {
    if expected != Some(start) || tokio::fs::metadata(partial).await.is_err() {
        return Ok(false);
    }
    commit(partial, destination, modified_at).await?;
    Ok(true)
}

async fn rename_into_place(partial: &Path, destination: &Path, label: &str) -> Result<()> {
    if super::overwrite_allowed() {
        while_busy(|| async { Ok(tokio::fs::rename(partial, destination).await?) })
            .await
            .map_err(|error| match error.downcast::<std::io::Error>() {
                Ok(error) => held_by_another_program(error, destination).into(),
                Err(error) => error,
            })
            .with_context(|| format!("committing verified {label}"))?;
    } else {
        while_busy(|| rename_no_replace(partial, destination))
            .await
            .with_context(|| format!("committing {label} without replacement"))?;
    }
    Ok(())
}

/// Applies `modified_at` to an open file handle. Filesystem or permission
/// failures warn without failing the transfer.
pub(crate) fn apply_modified_time(
    file: &std::fs::File,
    destination: &Path,
    modified_at: Option<std::time::SystemTime>,
) {
    let Some(mtime) = modified_at else {
        return;
    };
    if let Err(error) = file.set_modified(mtime) {
        log::warn!(
            "Could not preserve modification time for {}: {error}",
            destination.display()
        );
    }
}

pub async fn commit(
    partial: &Path,
    destination: &Path,
    modified_at: Option<jiff::Timestamp>,
) -> Result<()> {
    // The partial is a sibling on the same volume. Native rename replaces the
    // destination in one step (MoveFileExW with REPLACE_EXISTING on Windows).
    // Never move or delete the old file first: a failed commit leaves it intact,
    // and interruption before commit leaves the verified partial recoverable.
    // A virus scanner or a search indexer reading the partial holds it
    // only for a moment; waiting it out saves the download. A destination
    // held by another program fails access denied, so it is not waited for.
    let target_mtime = super::preserve_timestamps_enabled()
        .then(|| modified_at.and_then(|ts| std::time::SystemTime::try_from(ts).ok()))
        .flatten();
    while_busy(|| async {
        let partial = partial.to_path_buf();
        let destination = destination.to_path_buf();
        tokio::task::spawn_blocking(move || -> Result<()> {
            let file = open_artifact(&partial, false)?;
            file.sync_all()?;
            // Set on the partial after sync and before atomic rename so the
            // destination never appears with a transient "now" timestamp.
            apply_modified_time(&file, &destination, target_mtime);
            Ok(())
        })
        .await
        .context("joining download sync task")?
    })
    .await
    .context("flushing verified download")?;
    rename_into_place(partial, destination, "download").await?;
    // The destination now holds the whole file, so the record kept to resume
    // it is spent; left behind, one would sit beside every downloaded file.
    forget_resume_record(partial, destination).await;
    Ok(())
}

/// Renames an already-synced local staging artifact into `destination` without
/// re-syncing or touching download resume sidecars. Used by local staged copies.
pub(crate) async fn commit_synced_without_sidecar(
    partial: &Path,
    destination: &Path,
) -> Result<()> {
    rename_into_place(partial, destination, "copy").await
}

/// Windows refuses to replace a file another program holds without sharing
/// delete (as Word does) with access denied, not a sharing violation, which
/// would send the user looking at permissions instead of closing the file.
/// Opening the file for delete tells the two apart.
pub(crate) fn held_by_another_program(error: std::io::Error, destination: &Path) -> std::io::Error {
    #[cfg(windows)]
    if error.raw_os_error() == Some(5) {
        use std::os::windows::fs::OpenOptionsExt;
        const DELETE: u32 = 0x0001_0000;
        // FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
        let probe = std::fs::OpenOptions::new()
            .access_mode(DELETE)
            .share_mode(7)
            .open(destination);
        if let Err(busy) = probe
            && busy.raw_os_error() == Some(32)
        {
            return busy;
        }
    }
    #[cfg(not(windows))]
    let _ = destination;
    error
}

pub async fn remove_empty_new_partial(path: &Path, started_at: u64) {
    if started_at == 0
        && tokio::fs::metadata(path).await.is_ok_and(|m| m.len() == 0)
        && tokio::fs::remove_file(path).await.is_ok()
    {
        log::debug!("download: removed empty local .part artifact");
    }
}

/// The resume record kept beside a destination, if one can be read.
fn read_record(metadata: &Path) -> Option<ResumeRecord> {
    load_record(metadata).ok().flatten()
}

/// The resume record, `None` when there is none or it is not one; an error
/// when it cannot be read, as while another program holds it.
fn load_record(metadata: &Path) -> Result<Option<ResumeRecord>> {
    use std::io::Read;
    let file = match open_artifact(metadata, false) {
        Ok(file) => file,
        Err(error) if not_found(&error) => return Ok(None),
        Err(error) => return Err(error.context("reading the resume record")),
    };
    let mut bytes = Vec::new();
    file.take(16 * 1024)
        .read_to_end(&mut bytes)
        .context("reading the resume record")?;
    if bytes.is_empty() {
        return Ok(None);
    }
    Ok(serde_json::from_slice(&bytes).ok())
}

fn io_errors(error: &anyhow::Error) -> impl Iterator<Item = &std::io::Error> {
    error.chain().filter_map(|cause| cause.downcast_ref())
}

fn not_found(error: &anyhow::Error) -> bool {
    io_errors(error).any(|error| error.kind() == std::io::ErrorKind::NotFound)
}

/// How many times, half a second apart, a step is tried while another
/// program (a virus scanner, a search indexer, a preview) holds its file.
const BUSY_TRIES: u32 = 10;

/// Whether `error` is a file another program holds open:
/// ERROR_SHARING_VIOLATION or ERROR_LOCK_VIOLATION, which only Windows has.
fn busy(error: &anyhow::Error) -> bool {
    cfg!(windows) && io_errors(error).any(|error| matches!(error.raw_os_error(), Some(32 | 33)))
}

/// Runs `step` again while it fails on a file another program holds open.
async fn while_busy<T, F: Future<Output = Result<T>>>(mut step: impl FnMut() -> F) -> Result<T> {
    let mut tries = 1;
    loop {
        match step().await {
            Err(error) if tries < BUSY_TRIES && busy(&error) => {
                tries += 1;
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            }
            result => return result,
        }
    }
}

/// Removes `path` unless it is already gone or behind a link.
fn remove_artifact(path: &Path) -> Result<()> {
    crate::local_fs::filesystem_safety::ensure_path_no_reparse_points_now(path)?;
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(error).with_context(|| format!("removing {}", path.display()))
        }
        _ => Ok(()),
    }
}

/// Forgets the record naming `partial` once `partial` has become the
/// destination. A record naming any other artifact is not this download's.
async fn forget_resume_record(partial: &Path, destination: &Path) {
    let metadata = &sidecar(destination);
    let forgotten = while_busy(|| async {
        match load_record(metadata)? {
            Some(record) if artifact_path(destination, record.artifact) == partial => {
                remove_artifact(metadata)
            }
            _ => Ok(()),
        }
    })
    .await;
    if let Err(error) = forgotten {
        log::warn!("A spent resume record was left beside the download: {error:#}");
    }
}

/// Removes what a stopped download kept beside `destination`: the partial its
/// resume record names, then the record. Left alone if another download is
/// using the destination now.
pub async fn discard(destination: &Path) {
    let Ok(_lease) = reserve(destination) else {
        return;
    };
    let _mutation = crate::local_fs::mutations::guard().read().await;
    let metadata = &sidecar(destination);
    let discarded = while_busy(|| async {
        let Some(record) = load_record(metadata)? else {
            return Ok(());
        };
        // The record is what finds the partial again, so it goes only after
        // the partial; a retry after either step starts from the record.
        remove_artifact(&artifact_path(destination, record.artifact))?;
        remove_artifact(metadata)?;
        log::debug!("download: discarded stopped local .part artifact and sidecar");
        Ok(())
    })
    .await;
    if let Err(error) = discarded {
        log::warn!("A stopped download left files beside its destination: {error:#}");
    }
}

/// How far into `destination` a download could carry on from: the length of
/// the partial its resume record names, when both are there.
pub fn resumable_len(destination: &Path) -> Option<u64> {
    let record = read_record(&sidecar(destination))?;
    std::fs::symlink_metadata(artifact_path(destination, record.artifact))
        .ok()
        .filter(|metadata| metadata.is_file())
        .map(|metadata| metadata.len())
}

fn endpoint_matches_server(endpoint: &str, server: &str) -> bool {
    if endpoint == server {
        return true;
    }
    let (Ok(serde_json::Value::Array(ep)), Ok(serde_json::Value::Array(srv))) =
        (serde_json::from_str(endpoint), serde_json::from_str(server))
    else {
        return false;
    };
    if ep.len() == 3
        && srv.len() == 3
        && ep[0] == "webdav"
        && srv[0] == "webdav"
        && ep[2] == srv[2]
        && let (Some(ep_url), Some(srv_url)) = (ep[1].as_str(), srv[1].as_str())
    {
        return ep_url.trim_end_matches('/') == srv_url.trim_end_matches('/');
    }
    !srv.is_empty() && ep.len() >= srv.len() && ep[..srv.len()] == srv[..]
}

/// Returns the verified partial byte length beside `destination` only when
/// FTPeach owns a resumable `.ftpeach-resume.json` sidecar + regular `.part`
/// artifact for `server` + `remote_path` (with versioned identity and non-zero
/// incomplete bytes). Never treats an existing completed file as resumable.
pub fn resumable_len_for_source(
    destination: &Path,
    server: &str,
    remote_path: &str,
    expected_size: Option<u64>,
) -> Option<u64> {
    let record = read_record(&sidecar(destination))?;
    if !endpoint_matches_server(&record.source.endpoint, server)
        || record.source.remote_path != remote_path
        || record.source.version.is_none()
    {
        return None;
    }
    let source_size = record.source.size?;
    if expected_size.is_some_and(|size| size != source_size) {
        return None;
    }
    let len = std::fs::symlink_metadata(artifact_path(destination, record.artifact))
        .ok()
        .filter(|metadata| metadata.is_file())
        .map(|metadata| metadata.len())?;
    (len > 0 && len < source_size).then_some(len)
}

/// Whether a resume sidecar may exist beside `destination`. Only returns
/// `false` when the sidecar is definitively absent (`NotFound`) or an empty
/// 0-byte leftover; any other state (including a momentary AV/indexer lock or
/// symlink) returns `true` so callers go through `prepare`'s `while_busy` and
/// safety validation.
pub fn has_resume_record(destination: &Path) -> bool {
    match std::fs::symlink_metadata(sidecar(destination)) {
        Ok(meta) => !(meta.is_file() && meta.len() == 0),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

#[cfg(test)]
#[path = "transfer_file_tests.rs"]
mod tests;
