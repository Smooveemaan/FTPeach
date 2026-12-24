use super::BusyGuard;
use super::backend_logger::{BackendLogger, LogSink};
use super::{BackendResult, EntryInfo, LogKind, ProgressInfo, ProgressSink, ProtocolBackend};
use crate::ipc::ErrorCode;
use crate::protocol::known_hosts::{HostKeyPinOutcome, KnownHostsStore};
use crate::security::connection_guard::{
    MAX_REMOTE_REMOVE_DEPTH, is_safe_path_segment, remote_remove_depth_allowed,
};
use anyhow::{Context, anyhow};
use async_trait::async_trait;
use jiff::Timestamp;
use russh::client;
use russh::keys::{PrivateKeyWithHashAlg, PublicKeyOrCertificate, load_secret_key};
use russh_sftp::client::error::Error as SftpClientError;
use russh_sftp::client::rawsession::RawSftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags, Packet, SftpHandle, StatusCode};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
#[cfg(test)]
use tokio::sync::Mutex as AsyncMutex;
mod connect;
#[cfg(test)]
use self::connect::key_file_error;
mod host_key;
pub use self::host_key::HostKeyMismatchError;
use self::host_key::TofuHandler;
#[cfg(test)]
use self::host_key::encode_hex;
mod pipeline;
use self::pipeline::{read_pipelined, write_pipelined};

const KEEP_ALIVE_INTERVAL: Duration = Duration::from_secs(20);
const CHUNK_SIZE: usize = 32 * 1024;
const MAX_NEGOTIATED_CHUNK_SIZE: usize = 128 * 1024;
const MIN_NEGOTIATED_CHUNK_SIZE: usize = 16 * 1024;
const TARGET_WINDOW_BYTES: usize = 2 * 1024 * 1024;
const GRACEFUL_IO_TIMEOUT: Duration = Duration::from_secs(5);
const STAT_WINDOW: usize = 24;
const TRANSFER_STALL_TIMEOUT: Duration = Duration::from_secs(60);
/// OpenSSH's rename that replaces an existing file, as POSIX rename(2) does.
const POSIX_RENAME: &str = "posix-rename@openssh.com";
/// OpenSSH's SFTP limits query (max packet, read and write sizes).
const LIMITS_EXT: &str = "limits@openssh.com";

/// Parses the 32-byte `limits@openssh.com` reply (`max_packet_len`, `max_read_len`,
/// `max_write_len`, `max_open_handles`) into safe `(read_chunk, write_chunk)` sizes.
fn parse_sftp_limits(data: &[u8]) -> Option<(usize, usize)> {
    if data.len() < 24 {
        return None;
    }
    let u64_at =
        |offset: usize| -> u64 { u64::from_be_bytes(data[offset..offset + 8].try_into().unwrap()) };
    let max_packet = u64_at(0);
    let max_read = u64_at(8);
    let max_write = u64_at(16);
    let packet_cap = if max_packet > 512 {
        usize::try_from(max_packet - 512).unwrap_or(MAX_NEGOTIATED_CHUNK_SIZE)
    } else {
        MAX_NEGOTIATED_CHUNK_SIZE
    };
    let clamp_limit = |server_max: u64| -> usize {
        let limit = if server_max == 0 {
            CHUNK_SIZE
        } else {
            usize::try_from(server_max).unwrap_or(MAX_NEGOTIATED_CHUNK_SIZE)
        };
        limit
            .min(packet_cap)
            .clamp(MIN_NEGOTIATED_CHUNK_SIZE, MAX_NEGOTIATED_CHUNK_SIZE)
    };
    Some((clamp_limit(max_read), clamp_limit(max_write)))
}

/// The body of a `posix-rename@openssh.com` request: both paths as SSH strings.
fn posix_rename_request(old_path: &str, new_path: &str) -> Vec<u8> {
    let mut data = Vec::with_capacity(8 + old_path.len() + new_path.len());
    for path in [old_path, new_path] {
        data.extend_from_slice(&(path.len() as u32).to_be_bytes());
        data.extend_from_slice(path.as_bytes());
    }
    data
}

fn already_exists(path: &str) -> anyhow::Error {
    super::fail(
        ErrorCode::AlreadyExists,
        format!("{path} already exists on the server; it was not replaced"),
    )
}

fn parse_longname(longname: &str) -> (Option<String>, Option<String>, Option<String>) {
    let parts: Vec<&str> = longname.split_whitespace().collect();
    if parts.len() < 4 {
        return (None, None, None);
    }
    let permissions = parts[0].get(1..).map(|s| s.to_string());
    (
        permissions,
        Some(parts[2].to_string()),
        Some(parts[3].to_string()),
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ListMode {
    Browse,
    RecursiveTransfer,
    FolderStats,
}

pub type SharedPrivateKey = Arc<StdMutex<Option<Arc<russh::keys::PrivateKey>>>>;

pub struct SftpBackend {
    known_hosts: Arc<dyn KnownHostsStore>,
    fingerprint: Arc<StdMutex<Option<String>>>,
    session: Arc<StdRwLock<Option<Arc<client::Handle<TofuHandler>>>>>,
    sftp: Arc<StdRwLock<Option<Arc<RawSftpSession>>>>,
    cached_key: SharedPrivateKey,
    connected: Arc<AtomicBool>,
    busy: Arc<AtomicUsize>,
    keep_alive_handle: Option<tokio::task::JoinHandle<()>>,
    logger: BackendLogger,
    endpoint: String,
    server: String,
    /// Scheme and host, for the Mark of the Web a download carries. Never
    /// the account: the mark is a file attribute any program can read.
    origin_base: String,
    /// The server offered `posix-rename@openssh.com`, the only rename that
    /// may replace an existing file.
    posix_rename: bool,
    read_chunk_size: usize,
    write_chunk_size: usize,
}

impl Drop for SftpBackend {
    fn drop(&mut self) {
        if let Some(handle) = self.keep_alive_handle.take() {
            handle.abort();
        }
    }
}

impl SftpBackend {
    /// Takes only the host-key pinning it actually performs, not a whole
    /// `Store`: the backend has no other reason to know persistence exists.
    pub fn new(known_hosts: Arc<dyn KnownHostsStore>) -> Self {
        Self::with_shared_key(known_hosts, Arc::new(StdMutex::new(None)))
    }

    pub fn with_shared_key(
        known_hosts: Arc<dyn KnownHostsStore>,
        cached_key: SharedPrivateKey,
    ) -> Self {
        Self {
            known_hosts,
            fingerprint: Arc::new(StdMutex::new(None)),
            session: Arc::new(StdRwLock::new(None)),
            sftp: Arc::new(StdRwLock::new(None)),
            cached_key,
            connected: Arc::new(AtomicBool::new(false)),
            busy: Arc::new(AtomicUsize::new(0)),
            keep_alive_handle: None,
            logger: BackendLogger::default(),
            endpoint: String::new(),
            server: String::new(),
            origin_base: String::new(),
            posix_rename: false,
            read_chunk_size: CHUNK_SIZE,
            write_chunk_size: CHUNK_SIZE,
        }
    }

    /// What the server says about the file: its size and exact UTC mtime.
    async fn source_identity(
        &self,
        raw: &RawSftpSession,
        remote_path: &str,
    ) -> (super::transfer_file::SourceIdentity, Option<Timestamp>) {
        let attrs = raw
            .stat(remote_path.to_string())
            .await
            .ok()
            .map(|a| a.attrs);
        let remote_size = attrs.as_ref().and_then(|a| a.size);
        let mtime_secs = attrs.as_ref().and_then(|a| a.mtime);
        let version = mtime_secs.map(|mtime| mtime.to_string());
        let modified_at = mtime_secs.and_then(|t| Timestamp::from_second(i64::from(t)).ok());
        let source = super::transfer_file::SourceIdentity {
            endpoint: self.endpoint.clone(),
            remote_path: remote_path.to_string(),
            size: remote_size,
            version,
        };
        (source, modified_at)
    }

    async fn download_file(
        &self,
        remote_path: &str,
        local_path: &Path,
        resume: bool,
        progress: &ProgressSink,
    ) -> BackendResult<()> {
        let target = super::transfer_file::DownloadTarget::reserve(local_path).await?;
        let raw = self.sftp()?;
        let (source, modified_at) = self.source_identity(&raw, remote_path).await;
        let remote_size = source.size;
        let origin = crate::local_fs::provenance::Origin::for_url(&self.origin_base, remote_path);
        let Some(download) = target
            .prepare(resume, source.clone(), origin, modified_at)
            .await?
        else {
            return Ok(());
        };

        let start_at = download.start();
        let written: BackendResult<u64> = async {
            let mut file = download.open_at(start_at).await?;
            let handle = raw
                .open(
                    remote_path.to_string(),
                    OpenFlags::READ,
                    FileAttributes::empty(),
                )
                .await
                .context("opening remote file")?
                .handle;

            let read_result = read_pipelined(
                &raw,
                &handle,
                &mut file,
                start_at,
                remote_size,
                self.read_chunk_size,
                progress,
            )
            .await;
            let closed = raw.close(handle).await;
            let offset = read_result?;
            closed.context("closing remote file after download")?;
            file.flush().await.context("flushing local file")?;
            Ok(offset)
        }
        .await;
        let written = super::transfer_file::unless_changed(written, &source, || async {
            self.source_identity(&raw, remote_path).await.0
        })
        .await;
        download.finish(written, remote_size).await
    }

    /// russh-sftp keeps a request waiting after the SSH connection goes away
    /// and fails it only at its own request timeout, as `Timeout`. A closed
    /// session tells a dropped link from a server that is merely slow.
    async fn lost_if_closed<T>(&self, result: BackendResult<T>) -> BackendResult<T> {
        let Err(error) = result else { return result };
        let timed_out = error.chain().any(|source| {
            matches!(
                source.downcast_ref::<SftpClientError>(),
                Some(SftpClientError::Timeout)
            )
        });
        let closed = timed_out
            && self
                .session
                .read()
                .unwrap()
                .as_ref()
                .is_none_or(|session| session.is_closed());
        if closed {
            return Err(error.context(crate::ipc::CommandError::new(
                ErrorCode::ConnectionLost,
                "The server closed the connection",
            )));
        }
        Err(error)
    }

    fn sftp(&self) -> BackendResult<Arc<RawSftpSession>> {
        self.sftp.read().unwrap().clone().ok_or_else(|| {
            super::fail(
                ErrorCode::ConnectionLost,
                "No active connection to the server",
            )
        })
    }

    fn spawn_keep_alive(
        sftp: Arc<StdRwLock<Option<Arc<RawSftpSession>>>>,
        session: Arc<StdRwLock<Option<Arc<client::Handle<TofuHandler>>>>>,
        connected: Arc<AtomicBool>,
        busy: Arc<AtomicUsize>,
        interval_every: Duration,
        probe_timeout: Duration,
        logger: BackendLogger,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(interval_every);
            interval.tick().await; // first tick is immediate; skip it
            loop {
                interval.tick().await;
                if busy.load(Ordering::SeqCst) > 0 {
                    continue;
                }
                let raw = sftp.read().unwrap().clone();
                match raw {
                    Some(raw) => {
                        let reply = tokio::time::timeout(probe_timeout, raw.stat(".")).await;
                        // A permission-denied STAT is still a live server reply.
                        match reply {
                            Ok(Ok(_)) | Ok(Err(SftpClientError::Status(_))) => continue,
                            Ok(Err(error)) => {
                                logger.event(
                                    "keepAliveLost",
                                    serde_json::json!({ "error": format!("{error}") }),
                                    LogKind::Error,
                                );
                            }
                            Err(_) => {
                                logger.event(
                                    "keepAliveTimedOut",
                                    serde_json::json!({}),
                                    LogKind::Error,
                                );
                            }
                        }
                        connected.store(false, Ordering::SeqCst);
                        *sftp.write().unwrap() = None;
                        let handle = session.write().unwrap().take();
                        if let Some(handle) = handle {
                            let _ = tokio::time::timeout(
                                GRACEFUL_IO_TIMEOUT,
                                handle.disconnect(russh::Disconnect::ByApplication, "", "en"),
                            )
                            .await;
                        }
                        break;
                    }
                    None => break,
                }
            }
        })
    }

    async fn list_entries(&self, path: &str, mode: ListMode) -> BackendResult<super::StatsListing> {
        let _busy = BusyGuard::enter(&self.busy);
        let target = if path.is_empty() {
            "/".to_string()
        } else {
            path.to_string()
        };
        self.logger
            .emit(format!("READDIR {target}"), LogKind::Command);
        let raw = self.sftp()?;
        if mode != ListMode::Browse {
            let attrs = raw.lstat(target.clone()).await?.attrs;
            // ProFTPD answers LSTAT for a link with what it leads to; only
            // READLINK gives the link away there.
            let is_link = attrs.is_symlink() || raw.readlink(target.clone()).await.is_ok();
            if is_link {
                return Err(match mode {
                    ListMode::FolderStats => super::fail(
                        ErrorCode::LinkNotFollowed,
                        format!("Refusing to traverse an SFTP symbolic link: {target}"),
                    ),
                    ListMode::RecursiveTransfer => anyhow::anyhow!(
                        "Recursive operations cannot traverse an SFTP symbolic link: {target}"
                    ),
                    ListMode::Browse => unreachable!(),
                });
            }
        }

        let handle = match raw.opendir(target.clone()).await {
            Ok(dir) => dir.handle,
            Err(err) => {
                self.logger.event(
                    "listFailed",
                    serde_json::json!({ "error": format!("{err:#}") }),
                    LogKind::Error,
                );
                return Err(err).context("opendir failed");
            }
        };
        let mut raw_files = Vec::new();
        let mut text_bytes = 0usize;
        loop {
            match raw.readdir(&handle).await {
                Ok(name) => {
                    if name.files.is_empty() {
                        let _ = raw.close(handle).await;
                        anyhow::bail!("SFTP READDIR returned no entries without EOF");
                    }
                    for file in &name.files {
                        text_bytes = text_bytes
                            .saturating_add(file.filename.len())
                            .saturating_add(file.longname.len());
                    }
                    raw_files.extend(name.files);
                    if raw_files.len() > super::MAX_RAW_DIRECTORY_ENTRIES
                        || text_bytes > super::MAX_DIRECTORY_TEXT_BYTES
                    {
                        let _ = raw.close(handle).await;
                        anyhow::bail!(crate::ipc::CommandError::new(
                            crate::ipc::ErrorCode::ResourceLimit,
                            "Remote directory contains too many entries",
                        ));
                    }
                }
                Err(SftpClientError::Status(status)) if status.status_code == StatusCode::Eof => {
                    break;
                }
                Err(err) => {
                    let _ = raw.close(handle).await;
                    self.logger.event(
                        "listFailed",
                        serde_json::json!({ "error": format!("{err:#}") }),
                        LogKind::Error,
                    );
                    return Err(err.into());
                }
            }
        }
        let _ = raw.close(handle).await;

        let mut entries = Vec::with_capacity(raw_files.len());
        let mut symlinks: Vec<(usize, String)> = Vec::new();
        let mut skipped_links = 0u64;
        let parent_prefix = target.trim_end_matches('/');
        for file in raw_files {
            if file.filename == "." || file.filename == ".." {
                continue;
            }
            if !is_safe_path_segment(&file.filename) {
                self.logger.event(
                    "skippedUnsafeEntry",
                    serde_json::json!({ "name": file.filename }),
                    LogKind::Status,
                );
                continue;
            }
            let (permissions, owner, group) = parse_longname(&file.longname);

            let is_directory = file.attrs.is_dir();
            if file.attrs.is_symlink() {
                match mode {
                    ListMode::RecursiveTransfer => {
                        anyhow::bail!(
                            "Recursive operations cannot preserve SFTP symbolic links: {}",
                            file.filename
                        );
                    }
                    ListMode::FolderStats => {
                        skipped_links += 1;
                        continue;
                    }
                    ListMode::Browse => {
                        let child = format!("{parent_prefix}/{}", file.filename);
                        symlinks.push((entries.len(), child));
                    }
                }
            }

            let modified_at = file
                .attrs
                .mtime
                .and_then(|t| Timestamp::from_second(t as i64).ok())
                .map(|d| d.to_string());
            entries.push(EntryInfo {
                name: file.filename,
                is_directory,
                size: file.attrs.size.unwrap_or(0),
                modified_at_precision: modified_at
                    .as_ref()
                    .map(|_| super::TimestampPrecision::Exact),
                modified_at,
                permissions,
                owner,
                group,
            });
        }
        if !symlinks.is_empty() {
            let mut pending = tokio::task::JoinSet::new();
            let mut iter = symlinks.into_iter();
            loop {
                while pending.len() < STAT_WINDOW {
                    let Some((index, child)) = iter.next() else {
                        break;
                    };
                    let session = raw.clone();
                    pending.spawn(async move {
                        let is_dir = session
                            .stat(child)
                            .await
                            .is_ok_and(|target_attrs| target_attrs.attrs.is_dir());
                        (index, is_dir)
                    });
                }
                let Some(result) = pending.join_next().await else {
                    break;
                };
                if let Ok((index, is_dir)) = result {
                    entries[index].is_directory = is_dir;
                }
            }
        }
        self.logger.event(
            "receivedEntries",
            serde_json::json!({ "count": entries.len() }),
            LogKind::Response,
        );
        Ok(super::StatsListing {
            entries,
            skipped_links,
        })
    }

    /// Removes a tree depth-first from an explicit stack, so a deep folder
    /// costs memory for its path list rather than nested futures.
    async fn remove_tree(&mut self, root: &str) -> BackendResult<()> {
        let mut stack = vec![(root.to_string(), 0, false)];
        while let Some((path, depth, emptied)) = stack.pop() {
            if emptied {
                self.sftp()?.rmdir(path).await?;
                continue;
            }
            if !remote_remove_depth_allowed(depth) {
                return Err(anyhow!(
                    "Folder nesting too deep to remove (> {MAX_REMOTE_REMOVE_DEPTH} levels)"
                ));
            }
            let entries = self.list_for_recursive(&path).await?;
            stack.push((path.clone(), depth, true));
            for entry in entries {
                let child = format!("{}/{}", path.trim_end_matches('/'), entry.name);
                if entry.is_directory {
                    stack.push((child, depth + 1, false));
                } else {
                    self.sftp()?.remove(child).await?;
                }
            }
        }
        Ok(())
    }
}

#[async_trait]
impl super::SshSessionHandle for client::Handle<TofuHandler> {
    async fn open_session_channel(&self) -> BackendResult<russh::Channel<client::Msg>> {
        self.channel_open_session()
            .await
            .context("opening SSH session channel failed")
    }

    fn is_closed(&self) -> bool {
        client::Handle::is_closed(self)
    }
}

impl SftpBackend {
    pub(super) async fn disconnect_transport(&mut self) {
        if let Some(handle) = self.keep_alive_handle.take() {
            handle.abort();
        }
        self.connected.store(false, Ordering::SeqCst);
        *self.sftp.write().unwrap() = None;
        self.posix_rename = false;
        let session = self.session.write().unwrap().take();
        if let Some(session) = session {
            let _ = tokio::time::timeout(
                GRACEFUL_IO_TIMEOUT,
                session.disconnect(russh::Disconnect::ByApplication, "", "en"),
            )
            .await;
        }
    }
}

#[async_trait]
impl ProtocolBackend for SftpBackend {
    fn ssh_fingerprint(&self) -> Option<String> {
        self.fingerprint.lock().unwrap().clone()
    }

    fn ssh_handle(&self) -> Option<Arc<dyn super::SshSessionHandle>> {
        self.session
            .read()
            .unwrap()
            .as_ref()
            .map(|handle| Arc::clone(handle) as Arc<dyn super::SshSessionHandle>)
    }

    async fn connect(
        &mut self,
        config: &crate::protocol::config::ConnectionConfig,
    ) -> BackendResult<()> {
        self.open(config).await?;
        self.server = config.server();
        Ok(())
    }

    async fn disconnect(&mut self) -> BackendResult<()> {
        self.disconnect_transport().await;
        *self.cached_key.lock().unwrap() = None;
        Ok(())
    }

    async fn disconnect_transport_only(&mut self) -> BackendResult<()> {
        self.disconnect_transport().await;
        Ok(())
    }

    fn is_connected(&self) -> bool {
        self.connected.load(Ordering::SeqCst)
    }

    fn server(&self) -> &str {
        &self.server
    }

    fn set_log_sink(&mut self, sink: Option<LogSink>) {
        self.logger.set_sink(sink);
    }

    fn log_event(&self, key: &'static str, params: serde_json::Value, kind: LogKind) {
        self.logger.event(key, params, kind);
    }

    async fn list(&mut self, path: &str) -> BackendResult<Vec<EntryInfo>> {
        let result = self
            .list_entries(path, ListMode::Browse)
            .await
            .map(|listing| listing.entries);
        self.lost_if_closed(result).await
    }

    async fn list_for_recursive(&mut self, path: &str) -> BackendResult<Vec<EntryInfo>> {
        let result = self
            .list_entries(path, ListMode::RecursiveTransfer)
            .await
            .map(|listing| listing.entries);
        self.lost_if_closed(result).await
    }

    async fn list_for_stats(&mut self, path: &str) -> BackendResult<super::StatsListing> {
        let result = self.list_entries(path, ListMode::FolderStats).await;
        self.lost_if_closed(result).await
    }
    async fn mkdir(&mut self, path: &str) -> BackendResult<()> {
        let _busy = BusyGuard::enter(&self.busy);
        let result = async {
            let raw = self.sftp()?;
            raw.mkdir(path.to_string(), FileAttributes::empty()).await?;
            Ok(())
        }
        .await;
        self.lost_if_closed(result).await
    }

    async fn create_file(&mut self, path: &str) -> BackendResult<()> {
        let _busy = BusyGuard::enter(&self.busy);
        let result = async {
            let raw = self.sftp()?;
            let opened = raw
                .open(
                    path.to_string(),
                    OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
                    FileAttributes::empty(),
                )
                .await;
            let handle = match opened {
                Ok(handle) => handle.handle,
                // v3 has no "file exists" status: EXCLUDE on a taken name is a plain failure.
                Err(SftpClientError::Status(status))
                    if status.status_code == StatusCode::Failure
                        && raw.lstat(path.to_string()).await.is_ok() =>
                {
                    return Err(already_exists(path));
                }
                Err(error) => return Err(error.into()),
            };
            raw.close(handle).await?;
            Ok(())
        }
        .await;
        self.lost_if_closed(result).await
    }

    async fn remove(&mut self, path: &str, is_dir: bool) -> BackendResult<()> {
        let _busy = BusyGuard::enter(&self.busy);
        let result = if is_dir {
            self.remove_tree(path).await
        } else {
            async {
                self.sftp()?.remove(path.to_string()).await?;
                Ok(())
            }
            .await
        };
        self.lost_if_closed(result).await
    }

    /// Replaces whatever stands at `new_path`. SSH_FXP_RENAME (v3) leaves an
    /// existing target unspecified and OpenSSH refuses it, so a server that
    /// offers posix-rename gets that. Any other still tries the plain rename,
    /// which some servers let replace, and when it is refused with both files
    /// still there, the existing one is set aside rather than deleted.
    async fn rename(&mut self, old_path: &str, new_path: &str) -> BackendResult<()> {
        let _busy = BusyGuard::enter(&self.busy);
        let result = async {
            let raw = self.sftp()?;
            if self.posix_rename {
                return match raw
                    .extended(POSIX_RENAME, posix_rename_request(old_path, new_path))
                    .await?
                {
                    Packet::Status(status) if status.status_code == StatusCode::Ok => Ok(()),
                    Packet::Status(status) => Err(SftpClientError::Status(status).into()),
                    _ => Err(anyhow!("Unexpected reply to {POSIX_RENAME}")),
                };
            }
            let Err(error) = raw.rename(old_path.to_string(), new_path.to_string()).await else {
                return Ok(());
            };
            let refused = matches!(
                &error,
                SftpClientError::Status(status) if status.status_code == StatusCode::Failure
            );
            // Only a file is set aside; a folder in the way stays an error.
            if refused
                && raw
                    .stat(new_path.to_string())
                    .await
                    .is_ok_and(|target| !target.attrs.is_dir())
                && raw.stat(old_path.to_string()).await.is_ok()
            {
                return super::replace_by_setting_aside(self, old_path, new_path).await;
            }
            Err(error.into())
        }
        .await;
        self.lost_if_closed(result).await
    }

    async fn chmod(&mut self, path: &str, mode: u32) -> BackendResult<()> {
        let _busy = BusyGuard::enter(&self.busy);
        let result = async {
            anyhow::ensure!(mode <= 0o7777, "Invalid permission mode");
            let raw = self.sftp()?;
            let mut attrs = FileAttributes::empty();
            attrs.permissions = Some(mode);
            raw.setstat(path.to_string(), attrs).await?;
            Ok(())
        }
        .await;
        self.lost_if_closed(result).await
    }

    async fn rename_no_replace(&mut self, old_path: &str, new_path: &str) -> BackendResult<()> {
        let _busy = BusyGuard::enter(&self.busy);
        // SSH_FXP_RENAME (v3), without the posix-rename extension, fails when
        // newpath exists. Do not substitute the overwriting POSIX extension.
        // Not every server keeps to that (SFTPGo replaces the target), so an
        // existing target is refused before the rename is sent.
        let result = async {
            let raw = self.sftp()?;
            if raw.lstat(new_path.to_string()).await.is_ok() {
                return Err(already_exists(new_path));
            }
            let Err(error) = raw.rename(old_path.to_string(), new_path.to_string()).await else {
                return Ok(());
            };
            let refused = matches!(
                &error,
                SftpClientError::Status(status) if status.status_code == StatusCode::Failure
            );
            if refused && raw.stat(new_path.to_string()).await.is_ok() {
                return Err(already_exists(new_path));
            }
            Err(error.into())
        }
        .await;
        self.lost_if_closed(result).await
    }

    async fn known_size(&mut self, path: &str) -> Option<u64> {
        let _busy = BusyGuard::enter(&self.busy);
        let Ok(raw) = self.sftp() else { return None };
        raw.stat(path.to_string())
            .await
            .ok()
            .and_then(|a| a.attrs.size)
    }

    async fn modified_time(&mut self, path: &str) -> Option<Timestamp> {
        let _busy = BusyGuard::enter(&self.busy);
        let Ok(raw) = self.sftp() else { return None };
        raw.stat(path.to_string())
            .await
            .ok()
            .and_then(|a| a.attrs.mtime)
            .and_then(|t| Timestamp::from_second(i64::from(t)).ok())
    }

    async fn set_modified_time(&mut self, path: &str, mtime: Timestamp) {
        let _busy = BusyGuard::enter(&self.busy);
        let Ok(secs) = u32::try_from(mtime.as_second()) else {
            log::warn!("Skipping SFTP mtime for {path}: timestamp {mtime} out of range");
            return;
        };
        let Ok(raw) = self.sftp() else {
            return;
        };
        let mut attrs = FileAttributes::empty();
        // SFTP v3 packs atime and mtime together under SSH_FILEXFER_ATTR_ACMODTIME.
        attrs.atime = Some(secs);
        attrs.mtime = Some(secs);
        if let Err(error) = raw.setstat(path.to_string(), attrs).await {
            log::warn!("SFTP setstat mtime failed for {path}: {error}");
        }
    }

    async fn read_range(&mut self, path: &str, offset: u64, len: usize) -> BackendResult<Vec<u8>> {
        let _busy = BusyGuard::enter(&self.busy);
        let raw = self.sftp()?;
        let handle = raw
            .open(path.to_string(), OpenFlags::READ, FileAttributes::empty())
            .await
            .context("opening remote file")?
            .handle;
        let read = async {
            let mut buf: Vec<u8> = Vec::with_capacity(len.min(CHUNK_SIZE));
            while buf.len() < len {
                let want = (len - buf.len()).min(CHUNK_SIZE) as u32;
                match raw
                    .read(
                        &handle,
                        offset
                            .checked_add(buf.len() as u64)
                            .context("SFTP range offset overflow")?,
                        want,
                    )
                    .await
                {
                    // A short read is not EOF; only an empty one ends the range.
                    Ok(data) if data.data.is_empty() => break,
                    Ok(data) => {
                        anyhow::ensure!(
                            data.data.len() <= want as usize,
                            "SFTP server exceeded requested read length"
                        );
                        buf.extend_from_slice(&data.data);
                        // Verification bytes cross the wire like any others, so
                        // they are paced by the same bandwidth limit.
                        crate::transfer::rate_limiter::shared()
                            .acquire(data.data.len() as u64)
                            .await;
                    }
                    Err(SftpClientError::Status(status))
                        if status.status_code == StatusCode::Eof =>
                    {
                        break;
                    }
                    Err(err) => return Err(err).context("reading from server"),
                }
            }
            Ok(buf)
        }
        .await;
        let _ = raw.close(handle).await;
        self.lost_if_closed(read).await
    }

    async fn upload(
        &mut self,
        local_path: &Path,
        remote_path: &str,
        resume: bool,
        progress: ProgressSink,
    ) -> BackendResult<()> {
        let _busy = BusyGuard::enter(&self.busy);
        let raw = match self.sftp() {
            Ok(raw) => raw,
            Err(err) => {
                progress(ProgressInfo::failed(&err));
                return Err(err);
            }
        };
        let (local_size, remote_size) =
            super::upload_start(self, local_path, remote_path, resume).await?;

        let result: BackendResult<()> = async {
            let offset = if resume { remote_size } else { 0 };
            let mut file = super::transfer_file::open_upload_reader(local_path, offset).await?;
            let flags = if resume && remote_size > 0 {
                OpenFlags::WRITE
            } else {
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::TRUNCATE
            };
            let handle = raw
                .open(remote_path.to_string(), flags, FileAttributes::empty())
                .await
                .context("opening remote file")?
                .handle;

            let write_result = write_pipelined(
                &raw,
                &handle,
                &mut file,
                remote_size,
                local_size,
                self.write_chunk_size,
                &progress,
            )
            .await;
            let closed = raw.close(handle).await;
            let written = write_result?;
            closed.context("closing remote file after upload")?;
            super::transfer_file::validate_length(written, Some(local_size))?;
            Ok(())
        }
        .await;

        let result = self.lost_if_closed(result).await;
        super::upload_finish(self, remote_path, local_size, result, &progress).await
    }

    async fn download(
        &mut self,
        remote_path: &str,
        local_path: &Path,
        resume: bool,
        progress: ProgressSink,
    ) -> BackendResult<()> {
        let _busy = BusyGuard::enter(&self.busy);
        let result = self
            .download_file(remote_path, local_path, resume, &progress)
            .await;
        let result = self.lost_if_closed(result).await;
        super::transfer_file::report_outcome(&result, &progress);
        result
    }

    async fn download_to_writer(
        &mut self,
        remote_path: &str,
        writer: &mut (dyn tokio::io::AsyncWrite + Unpin + Send),
    ) -> BackendResult<()> {
        let _busy = BusyGuard::enter(&self.busy);
        let raw = self.sftp()?;
        let handle = raw
            .open(
                remote_path.to_string(),
                OpenFlags::READ,
                FileAttributes::empty(),
            )
            .await
            .context("opening remote file")?
            .handle;

        let progress: ProgressSink = Arc::new(|_| {});
        let result = read_pipelined(
            &raw,
            &handle,
            writer,
            0,
            None,
            self.read_chunk_size,
            &progress,
        )
        .await;
        let closed = raw.close(handle).await;
        self.lost_if_closed(result).await?;
        closed.context("closing remote file")?;
        Ok(())
    }

    async fn upload_from_reader(
        &mut self,
        reader: &mut (dyn tokio::io::AsyncRead + Unpin + Send),
        remote_path: &str,
    ) -> BackendResult<()> {
        let _busy = BusyGuard::enter(&self.busy);
        let raw = self.sftp()?;
        let handle = raw
            .open(
                remote_path.to_string(),
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::TRUNCATE,
                FileAttributes::empty(),
            )
            .await
            .context("opening remote file")?
            .handle;

        let progress: ProgressSink = Arc::new(|_| {});
        let result = write_pipelined(
            &raw,
            &handle,
            reader,
            0,
            0,
            self.write_chunk_size,
            &progress,
        )
        .await;
        let closed = raw.close(handle).await;
        self.lost_if_closed(result).await?;
        closed.context("closing remote file after upload")?;
        Ok(())
    }
}

#[cfg(test)]
#[path = "sftp_tests.rs"]
mod protocol_tests;
