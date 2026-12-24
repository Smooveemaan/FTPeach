//! A server held in memory for the transfer and resume tests, with switches
//! for the ways a real one stalls, refuses or races the user.
use crate::ipc::ErrorCode;
use crate::protocol::{BackendResult, EntryInfo, ProgressInfo, ProgressSink, ProtocolBackend};
use std::collections::HashMap;
use std::sync::atomic::Ordering::SeqCst;
use std::sync::atomic::{AtomicBool, AtomicUsize};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub(crate) type UploadLocalHook = Box<dyn Fn(&std::path::Path) + Send>;

#[derive(Default)]
pub(crate) struct Remote {
    pub(crate) files: Mutex<HashMap<String, Vec<u8>>>,
    /// Per-path modification times observed or set via `set_modified_time`.
    pub(crate) mtimes: Mutex<HashMap<String, jiff::Timestamp>>,
    /// Directory entries returned by `list` when a test inspects recursive work.
    pub(crate) entries: Mutex<Vec<EntryInfo>>,
    /// Per-path listings for tests exercising multi-folder walks and stats.
    pub(crate) tree: Mutex<HashMap<String, crate::protocol::StatsListing>>,
    /// Per-path listing failures `(code, message)` for folder-stats error tests.
    pub(crate) list_errors: Mutex<HashMap<String, (ErrorCode, &'static str)>>,
    /// Paths requested via `list` / `list_for_stats`, in call order.
    pub(crate) listed_paths: Mutex<Vec<String>>,
    /// When set, `list` / `list_for_stats` notifies `list_started` and waits forever.
    pub(crate) stall_list: AtomicBool,
    /// Woken when a stalled listing begins.
    pub(crate) list_started: tokio::sync::Notify,
    /// When set, `download` fails immediately with this structured error.
    pub(crate) fail_download: Mutex<Option<(ErrorCode, &'static str)>>,
    /// Woken when an upload or a download starts writing.
    pub(crate) writing: tokio::sync::Notify,
    /// Uploads and downloads never finish.
    pub(crate) stall: bool,
    /// Byte-range reads never finish.
    pub(crate) stall_read: AtomicBool,
    /// Disconnecting and removing never finish.
    pub(crate) stall_cleanup: bool,
    pub(crate) reject_rename: bool,
    /// Forces `rename` through `replace_by_setting_aside` and stalls right
    /// after setting the existing target aside, signalling `set_aside_ready`.
    pub(crate) set_aside_stall: AtomicBool,
    pub(crate) set_aside_ready: tokio::sync::Notify,
    /// Simulates a dead link during `rename_no_replace` recovery.
    pub(crate) reject_restore: AtomicBool,
    /// Mirrors a protocol with no ranged read, which must never be resumed.
    pub(crate) refuse_ranged_read: bool,
    /// Saves over the local source at its own length while it uploads.
    pub(crate) rewrite_source: bool,
    /// Saves a longer version over the local source while it uploads, so
    /// the upload fails its length check.
    pub(crate) lengthen_source: bool,
    /// Optional hook run against the local source path mid-upload.
    pub(crate) on_upload_local: Mutex<Option<UploadLocalHook>>,
    /// When set, removing a path absent from `files` returns `ErrorCode::NotFound`.
    pub(crate) error_on_missing_remove: bool,
    /// Removals refused before the server lets go, as a Windows server does
    /// while a stopped upload still holds the file open.
    pub(crate) held_removals: AtomicUsize,
    /// Simulates a connection that was silently dropped (e.g. keepalive NOOP).
    pub(crate) disconnected: AtomicBool,
    /// Simulates a connection dropping on `remove` (`ErrorCode::ConnectionLost`).
    pub(crate) fail_remove_connection_lost: AtomicBool,
    /// Simulates a connection dropping on `read_range` (`ErrorCode::ConnectionLost`).
    pub(crate) fail_read_connection_lost: AtomicBool,
    /// Simulates a remote full disk during `upload` after creating `.part`.
    pub(crate) fail_upload_storage_full: AtomicBool,
    /// Counts how many times `remove` was called on this backend.
    pub(crate) remove_attempts: AtomicUsize,
    /// Translation keys this connection put in front of the user.
    pub(crate) logged: Mutex<Vec<String>>,
    /// Every byte range asked of the server, as `(offset, len)`. What a resume
    /// costs the user is exactly what it reads back.
    pub(crate) ranges: Mutex<Vec<(u64, usize)>>,
}

pub(crate) struct MemoryBackend {
    remote: Arc<Remote>,
    server: String,
    connected: bool,
}

impl MemoryBackend {
    /// A connected backend over `remote` scoped to `server`.
    pub(crate) fn over_server(remote: Arc<Remote>, server: impl Into<String>) -> Self {
        Self {
            remote,
            server: server.into(),
            connected: true,
        }
    }
}

#[async_trait::async_trait]
impl ProtocolBackend for MemoryBackend {
    async fn connect(
        &mut self,
        _: &crate::protocol::config::ConnectionConfig,
    ) -> BackendResult<()> {
        Ok(())
    }
    async fn disconnect(&mut self) -> BackendResult<()> {
        if self.remote.stall_cleanup {
            std::future::pending::<()>().await;
        }
        self.connected = false;
        Ok(())
    }
    fn is_connected(&self) -> bool {
        self.connected && !self.remote.disconnected.load(SeqCst)
    }
    fn server(&self) -> &str {
        &self.server
    }
    fn set_log_sink(
        &mut self,
        _: Option<Arc<dyn Fn(crate::protocol::LogText, crate::protocol::LogKind) + Send + Sync>>,
    ) {
    }
    fn log_event(&self, key: &'static str, _: serde_json::Value, _: crate::protocol::LogKind) {
        self.remote.logged.lock().unwrap().push(key.to_string());
    }
    async fn list(&mut self, path: &str) -> BackendResult<Vec<EntryInfo>> {
        Ok(self.list_for_stats(path).await?.entries)
    }
    async fn list_for_stats(&mut self, path: &str) -> BackendResult<crate::protocol::StatsListing> {
        self.remote
            .listed_paths
            .lock()
            .unwrap()
            .push(path.to_owned());
        if self.remote.stall_list.load(SeqCst) {
            self.remote.list_started.notify_waiters();
            std::future::pending::<()>().await;
        }
        if !self.is_connected() {
            return Err(crate::protocol::fail(
                ErrorCode::ConnectionLost,
                "No active connection to the server",
            ));
        }
        if let Some((code, msg)) = self.remote.list_errors.lock().unwrap().get(path).copied() {
            return Err(crate::protocol::fail(code, msg));
        }
        if let Some(listing) = self.remote.tree.lock().unwrap().get(path).cloned() {
            return Ok(listing);
        }
        Ok(crate::protocol::StatsListing {
            entries: self.remote.entries.lock().unwrap().clone(),
            skipped_links: 0,
        })
    }
    async fn mkdir(&mut self, _: &str) -> BackendResult<()> {
        unreachable!()
    }
    async fn create_file(&mut self, _: &str) -> BackendResult<()> {
        unreachable!()
    }
    async fn remove(&mut self, path: &str, _: bool) -> BackendResult<()> {
        self.remote.remove_attempts.fetch_add(1, SeqCst);
        if self.remote.stall_cleanup {
            std::future::pending::<()>().await;
        }
        if !self.is_connected() || self.remote.fail_remove_connection_lost.load(SeqCst) {
            self.connected = false;
            return Err(crate::protocol::fail(
                ErrorCode::ConnectionLost,
                "No active connection to the server",
            ));
        }
        let held = &self.remote.held_removals;
        if held
            .try_update(SeqCst, SeqCst, |left| left.checked_sub(1))
            .is_ok()
        {
            anyhow::bail!("Permission denied");
        }
        let removed = self.remote.files.lock().unwrap().remove(path);
        if removed.is_none() && self.remote.error_on_missing_remove {
            return Err(crate::protocol::fail(
                ErrorCode::NotFound,
                format!("{path} not found"),
            ));
        }
        Ok(())
    }
    async fn rename(&mut self, old: &str, new: &str) -> BackendResult<()> {
        if self.remote.set_aside_stall.load(SeqCst) {
            return crate::protocol::replace_by_setting_aside(self, old, new).await;
        }
        anyhow::ensure!(
            !self.remote.reject_rename,
            "Server cannot replace via rename"
        );
        let mut files = self.remote.files.lock().unwrap();
        let bytes = files.remove(old).unwrap();
        files.insert(new.into(), bytes);
        let mut mtimes = self.remote.mtimes.lock().unwrap();
        if let Some(mtime) = mtimes.remove(old) {
            mtimes.insert(new.into(), mtime);
        }
        Ok(())
    }
    async fn rename_no_replace(&mut self, old: &str, new: &str) -> BackendResult<()> {
        if self.remote.set_aside_stall.load(SeqCst) && !new.ends_with(".old") {
            self.remote.set_aside_ready.notify_one();
            std::future::pending::<()>().await;
        }
        if self.remote.reject_restore.load(SeqCst) {
            return Err(crate::protocol::fail(
                ErrorCode::ConnectionLost,
                "connection lost during rename",
            ));
        }
        let mut files = self.remote.files.lock().unwrap();
        if files.contains_key(new) {
            return Err(crate::protocol::fail(
                ErrorCode::AlreadyExists,
                format!("{new} already exists"),
            ));
        }
        let Some(bytes) = files.remove(old) else {
            return Err(crate::protocol::fail(
                ErrorCode::NotFound,
                format!("{old} not found"),
            ));
        };
        files.insert(new.into(), bytes);
        let mut mtimes = self.remote.mtimes.lock().unwrap();
        if let Some(mtime) = mtimes.remove(old) {
            mtimes.insert(new.into(), mtime);
        }
        Ok(())
    }
    async fn known_size(&mut self, path: &str) -> Option<u64> {
        if !self.is_connected() {
            return None;
        }
        self.remote
            .files
            .lock()
            .unwrap()
            .get(path)
            .map(|bytes| bytes.len() as u64)
    }
    async fn modified_time(&mut self, path: &str) -> Option<jiff::Timestamp> {
        if !self.is_connected() {
            return None;
        }
        self.remote.mtimes.lock().unwrap().get(path).copied()
    }
    async fn set_modified_time(&mut self, path: &str, mtime: jiff::Timestamp) {
        if self.is_connected() {
            self.remote
                .mtimes
                .lock()
                .unwrap()
                .insert(path.into(), mtime);
        }
    }
    async fn read_range(&mut self, path: &str, offset: u64, len: usize) -> BackendResult<Vec<u8>> {
        self.remote.ranges.lock().unwrap().push((offset, len));
        if self.remote.stall_read.load(SeqCst) {
            std::future::pending::<()>().await;
        }
        if !self.is_connected() || self.remote.fail_read_connection_lost.load(SeqCst) {
            self.connected = false;
            return Err(crate::protocol::fail(
                ErrorCode::ConnectionLost,
                "No active connection to the server",
            ));
        }
        if self.remote.refuse_ranged_read {
            return Err(crate::protocol::fail(
                ErrorCode::InvalidInput,
                "This protocol cannot read a byte range",
            ));
        }
        let files = self.remote.files.lock().unwrap();
        let bytes = files.get(path).cloned().unwrap_or_default();
        let from = (offset as usize).min(bytes.len());
        let to = (from + len).min(bytes.len());
        Ok(bytes[from..to].to_vec())
    }
    async fn upload(
        &mut self,
        local: &std::path::Path,
        path: &str,
        resume: bool,
        sink: ProgressSink,
    ) -> BackendResult<()> {
        assert!(!resume);
        self.remote
            .files
            .lock()
            .unwrap()
            .insert(path.into(), b"new".to_vec());
        self.remote.writing.notify_one();
        if let Some(hook) = self.remote.on_upload_local.lock().unwrap().as_ref() {
            hook(local);
        }
        if self.remote.rewrite_source {
            std::fs::write(local, b"xyz").unwrap();
        }
        if self.remote.lengthen_source {
            std::fs::write(local, b"abcdef").unwrap();
            return Err(crate::protocol::fail(
                ErrorCode::IntegrityMismatch,
                "Expected 3 bytes, received 6",
            ));
        }
        if self.remote.fail_upload_storage_full.load(SeqCst) {
            return Err(crate::protocol::fail(
                ErrorCode::StorageFull,
                "552 Exceeded storage allocation",
            ));
        }
        if self.remote.stall {
            std::future::pending::<()>().await;
        }
        sink(ProgressInfo::Done);
        Ok(())
    }
    async fn download(
        &mut self,
        remote_path: &str,
        local_path: &std::path::Path,
        resume: bool,
        sink: ProgressSink,
    ) -> BackendResult<()> {
        if let Some((code, message)) = *self.remote.fail_download.lock().unwrap() {
            return Err(crate::protocol::fail(code, message));
        }
        if self.remote.stall {
            let source = crate::protocol::transfer_file::SourceIdentity {
                endpoint: "sftp://example.test".into(),
                remote_path: remote_path.into(),
                size: Some(1024),
                version: Some("v1".into()),
            };
            let origin =
                crate::local_fs::provenance::Origin::for_url("sftp://example.test", remote_path);
            let (part, _) =
                crate::protocol::transfer_file::prepare(local_path, resume, source, origin).await?;
            tokio::fs::write(&part, b"partial-bytes").await?;
            sink(ProgressInfo::Progress {
                bytes: 13,
                total: 1024,
            });
            self.remote.writing.notify_one();
            std::future::pending::<()>().await;
            return Ok(());
        }
        unreachable!()
    }
    async fn download_to_writer(
        &mut self,
        path: &str,
        writer: &mut (dyn AsyncWrite + Unpin + Send),
    ) -> BackendResult<()> {
        self.remote.writing.notify_one();
        if self.remote.stall {
            std::future::pending::<()>().await;
        }
        let bytes = self.remote.files.lock().unwrap()[path].clone();
        writer.write_all(&bytes).await?;
        Ok(())
    }
    async fn upload_from_reader(
        &mut self,
        reader: &mut (dyn AsyncRead + Unpin + Send),
        path: &str,
    ) -> BackendResult<()> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        self.remote.files.lock().unwrap().insert(path.into(), bytes);
        Ok(())
    }
}

/// A live session over an in-memory server pair, reachable through `Sessions`
/// the same way real upload and cleanup paths reach it.
pub(crate) async fn sessions_with_pair(
    browse_remote: &Arc<Remote>,
    transfer_remote: &Arc<Remote>,
) -> (crate::session::Sessions, String) {
    let sessions = crate::session::Sessions::default();
    let connection_id = uuid::Uuid::new_v4().to_string();
    let factory_remote = transfer_remote.clone();
    let factory_server = connection_id.clone();
    let pool = crate::transfer::transfer_pool::TransferPool::new(
        Arc::new(move || {
            let remote = factory_remote.clone();
            let server = factory_server.clone();
            Box::pin(async move {
                Ok(Box::new(MemoryBackend::over_server(remote, server))
                    as crate::transfer::transfer_pool::BoxBackend)
            })
        }),
        crate::transfer::transfer_pool::PoolSize::Fixed(1),
    );
    let slot = sessions.slot_for(&connection_id);
    assert!(sessions.register_pool(&connection_id, &slot, pool.clone()));
    *slot.lock().await = Some(crate::session::Session {
        browse_client: Box::new(MemoryBackend::over_server(
            browse_remote.clone(),
            connection_id.clone(),
        )),
        server: connection_id.clone(),
        origin_base: String::new(),
        transfer_pool: pool,
        browse_timeout_ms: 1_000,
        browse_config: None,
    });
    (sessions, connection_id)
}

/// A live session sharing one in-memory remote for both browse and transfer pool.
pub(crate) async fn session_for(remote: &Arc<Remote>) -> (crate::session::Sessions, String) {
    sessions_with_pair(remote, remote).await
}
