mod backend_logger;
pub(crate) use backend_logger::{BackendLogger, LogSink};
mod failure;
pub use failure::fail;
mod limits;
pub use limits::{MAX_DIRECTORY_ENTRIES, MAX_DIRECTORY_TEXT_BYTES, MAX_RAW_DIRECTORY_ENTRIES};
pub mod config;
pub mod ftp;
pub(crate) mod ftp_charset;
pub mod known_hosts;
mod remote_path;
mod set_aside;
pub use remote_path::{MAX_REMOTE_PATH_LEN, validate_remote_path, validate_remote_relationship};
pub use set_aside::keep_stranded_in;
pub(crate) use set_aside::{
    SET_ASIDE_SHUTDOWN_BUDGET, has_set_aside, put_back_set_aside, put_back_set_aside_with_timeout,
    remove_set_aside, replace_by_setting_aside, strand_direct_rename, strand_set_aside,
    stranded_on,
};
#[cfg(test)]
pub(crate) use set_aside::{
    StrandedEntry, clear_set_aside_for_test, record_set_aside_for_test, write_stranded_for_test,
};
mod list_parse;
mod proxy;
pub mod sftp;
pub mod transfer_file;
pub mod transport;
pub mod webdav;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::io::{AsyncRead, AsyncWrite};

static PRESERVE_TIMESTAMPS: AtomicBool = AtomicBool::new(true);
tokio::task_local! { pub static PRESERVE_TIMESTAMPS_OVERRIDE: bool; }

/// Shared rustls CryptoProvider. Kept on `ring` alongside `suppaftp`,
/// `tokio-rustls` and `russh`; rustls 0.23.49 deprecated `ring::default_provider`
/// only for lacking post-quantum key exchange.
#[allow(deprecated)]
pub(crate) fn tls_crypto_provider() -> rustls::crypto::CryptoProvider {
    rustls::crypto::ring::default_provider()
}

/// Controls whether transfers preserve the source file's modification time.
pub fn set_preserve_timestamps(enabled: bool) {
    PRESERVE_TIMESTAMPS.store(enabled, Ordering::Release);
}

pub fn preserve_timestamps_enabled() -> bool {
    PRESERVE_TIMESTAMPS_OVERRIDE
        .try_with(|value| *value)
        .unwrap_or_else(|_| PRESERVE_TIMESTAMPS.load(Ordering::Acquire))
}

/// RAII counter for in-flight backend operations so keepalive tasks skip active sessions.
struct BusyGuard(Arc<AtomicUsize>);

impl BusyGuard {
    fn enter(busy: &Arc<AtomicUsize>) -> Self {
        busy.fetch_add(1, Ordering::SeqCst);
        Self(busy.clone())
    }
}

impl Drop for BusyGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

// Secrets are the security zone's business; the protocol layer only
// carries them. Re-exported under the name its own modules already use.
pub use crate::security::sensitive_string::SensitiveString;

/// Every backend operation reports failure as an `anyhow::Error`, because a
/// driver mostly forwards whatever its protocol crate produced. What the app
/// itself decides — "this was a timeout", "the user cancelled" — is carried
/// as a typed [`crate::ipc::CommandError`] inside that error; build those with
/// [`fail`] so both classification points read the code rather than the text.
pub type BackendResult<T> = anyhow::Result<T>;

#[cfg(test)]
mod secret_formatting_tests {
    use crate::protocol::config::ConnectionConfig;

    const MARKER: &str = "ftpeach-secret-marker";

    fn config(value: serde_json::Value) -> ConnectionConfig {
        ConnectionConfig::for_test(value.as_object().unwrap()).unwrap()
    }

    /// A `Debug` derive on a struct holding a `String` password is one
    /// `{config:?}` away from a password in the log file, and the types that
    /// hold one are ordinary enough to be printed that way by accident.
    #[test]
    fn no_real_config_type_prints_its_secrets() {
        let proxy = serde_json::json!({
            "proxyEnabled": true,
            "proxyType": "socks5",
            "proxyHost": "proxy.test",
            "proxyPort": 1080,
            "proxyUsername": "alice",
            "proxyPassword": MARKER,
        });
        let mut ftp = proxy.clone();
        let mut sftp = proxy.clone();
        let mut webdav = proxy;
        for (target, extra) in [
            (
                &mut ftp,
                serde_json::json!({ "protocol": "ftp", "host": "ftp.test", "password": MARKER }),
            ),
            (
                &mut sftp,
                serde_json::json!({
                    "protocol": "sftp",
                    "host": "sftp.test",
                    "password": MARKER,
                    "keyPassphrase": MARKER,
                }),
            ),
            (
                &mut webdav,
                serde_json::json!({
                    "protocol": "webdav",
                    "webdavUrl": "https://dav.test/remote",
                    "password": MARKER,
                }),
            ),
        ] {
            for (key, value) in extra.as_object().unwrap() {
                target
                    .as_object_mut()
                    .unwrap()
                    .insert(key.clone(), value.clone());
            }
        }

        for value in [ftp, sftp, webdav] {
            let typed = config(value);
            let printed = format!("{typed:?}");
            assert!(!printed.contains(MARKER), "{printed}");
            // The proxy rides inside the same config; print it on its own
            // too, since that is how a handshake failure would report it.
            let proxy = typed.common().proxy.clone().expect("proxy");
            assert!(!format!("{proxy:?}").contains(MARKER));
        }
    }
}

pub const MAX_REMOTE_FILENAME_LEN: usize = 1024;
tokio::task_local! { pub static ALLOW_OVERWRITE: bool; }

pub fn overwrite_allowed() -> bool {
    ALLOW_OVERWRITE.try_with(|value| *value).unwrap_or(false)
}

/// The local file's length and where an upload starts on the server: from
/// the start, or for a resume from the length the server holds, which must
/// not be longer than the local file.
pub(crate) async fn upload_start<B: ProtocolBackend + ?Sized>(
    backend: &mut B,
    local_path: &Path,
    remote_path: &str,
    resume: bool,
) -> BackendResult<(u64, u64)> {
    let local_size = tokio::fs::metadata(local_path)
        .await
        .map(|m| m.len())
        .unwrap_or(0);
    let remote_size = if resume {
        backend.known_size(remote_path).await.unwrap_or(0)
    } else {
        0
    };
    if remote_size > local_size {
        return Err(fail(
            crate::ipc::ErrorCode::IntegrityMismatch,
            "The remote partial file is larger than the local source",
        ));
    }
    Ok((local_size, remote_size))
}

/// Ends an upload: a finished one must have the local file's length on the
/// server (a server that cannot tell is trusted), and the outcome goes to
/// the progress sink.
pub(crate) async fn upload_finish<B: ProtocolBackend + ?Sized>(
    backend: &mut B,
    remote_path: &str,
    local_size: u64,
    result: BackendResult<()>,
    progress: &ProgressSink,
) -> BackendResult<()> {
    let result = match result {
        Ok(()) => {
            let actual = backend.known_size(remote_path).await;
            transfer_file::validate_length(actual.unwrap_or(local_size), Some(local_size))
        }
        Err(err) => Err(err),
    };
    transfer_file::report_outcome(&result, progress);
    result
}

/// Runs a connection attempt under the site's timeout; 0 means no limit.
pub(crate) async fn with_connect_timeout<T>(
    timeout_ms: u64,
    connect: impl std::future::Future<Output = BackendResult<T>>,
) -> BackendResult<T> {
    if timeout_ms == 0 {
        return connect.await;
    }
    tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), connect)
        .await
        .unwrap_or_else(|_| {
            Err(fail(
                crate::ipc::ErrorCode::TimedOut,
                "Connection attempt timed out",
            ))
        })
}

pub fn validate_listing(entries: &[EntryInfo]) -> BackendResult<()> {
    let mut text_bytes = 0usize;
    if entries.len() > MAX_DIRECTORY_ENTRIES {
        anyhow::bail!(crate::ipc::CommandError::new(
            crate::ipc::ErrorCode::ResourceLimit,
            "Remote directory contains too many entries",
        ));
    }
    for entry in entries {
        if entry.name.len() > MAX_REMOTE_FILENAME_LEN {
            anyhow::bail!(crate::ipc::CommandError::new(
                crate::ipc::ErrorCode::ResourceLimit,
                "Remote filename exceeds the 1024-byte limit",
            ));
        }
        text_bytes = text_bytes.saturating_add(entry.name.len());
        if text_bytes > MAX_DIRECTORY_TEXT_BYTES {
            anyhow::bail!(crate::ipc::CommandError::new(
                crate::ipc::ErrorCode::ResourceLimit,
                format!(
                    "Remote directory listing exceeds the {} MiB text limit",
                    MAX_DIRECTORY_TEXT_BYTES >> 20
                ),
            ));
        }
    }
    Ok(())
}

/// Classifies each log line for the "Log" panel (the renderer colors by
/// this), loosely mirroring FileZilla's own status/command/response/error
/// distinction. No "listing"/"debug" kinds: unlike FileZilla's basic-ftp-style
/// wire trace, these backends only ever emit friendly, higher-level lines
/// (see ftp.rs's module doc), so there's no raw-listing or debug tier to
/// distinguish.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LogKind {
    Status,
    Command,
    Response,
    Error,
}

/// Either literal protocol wire text (a raw FTP/WebDAV command, a server's
/// numeric-coded reply body, ...) which is inherently non-prose and never
/// translated — same convention FileZilla's own log follows — or a
/// translation key + interpolation params for a human-authored sentence
/// ("Connecting to...", "Received N entries"), resolved by the frontend via
/// i18next (`log.{key}`). `From<String>`/`From<&str>` produce `Raw`, so every
/// existing `self.logger.emit(format!(...), kind)` call site needs no change.
#[derive(Clone)]
pub enum LogText {
    Raw(String),
    Key {
        key: &'static str,
        params: serde_json::Value,
    },
}

impl LogText {
    pub fn event(key: &'static str, params: serde_json::Value) -> Self {
        Self::Key {
            key,
            params: sanitize_event_value(params, None),
        }
    }
}

fn sanitize_event_value(value: serde_json::Value, field: Option<&str>) -> serde_json::Value {
    use serde_json::Value;
    let sensitive = field.is_some_and(|name| {
        let name = name.to_ascii_lowercase().replace(['-', '_'], "");
        [
            "password",
            "passwd",
            "passphrase",
            "authorization",
            "privatekey",
            "token",
            "secret",
            "apikey",
        ]
        .iter()
        .any(|part| name.contains(part))
    });
    if sensitive {
        return Value::String("[REDACTED]".into());
    }
    match value {
        Value::Object(values) => Value::Object(
            values
                .into_iter()
                .map(|(key, value)| {
                    let value = sanitize_event_value(value, Some(&key));
                    (key, value)
                })
                .collect(),
        ),
        Value::Array(values) => Value::Array(
            values
                .into_iter()
                .map(|value| sanitize_event_value(value, field))
                .collect(),
        ),
        Value::String(value) => Value::String(crate::security::redaction::redact(&value)),
        other => other,
    }
}

impl From<String> for LogText {
    fn from(s: String) -> Self {
        LogText::Raw(s)
    }
}

impl From<&str> for LogText {
    fn from(s: &str) -> Self {
        LogText::Raw(s.to_string())
    }
}

#[cfg(test)]
mod log_safety_tests {
    use super::*;

    #[test]
    fn a_listing_over_the_text_limit_names_the_real_limit() {
        let entry = EntryInfo {
            name: "x".repeat(1024),
            is_directory: false,
            size: 0,
            modified_at: None,
            modified_at_precision: None,
            permissions: None,
            owner: None,
            group: None,
        };
        let entries = vec![entry; MAX_DIRECTORY_TEXT_BYTES / 1024 + 1];
        let error = crate::ipc::CommandError::from_anyhow(&validate_listing(&entries).unwrap_err());
        assert_eq!(error.code, crate::ipc::ErrorCode::ResourceLimit);
        assert_eq!(
            error.message,
            "Remote directory listing exceeds the 32 MiB text limit"
        );
    }

    #[test]
    fn remote_moves_reject_self_and_descendants_before_server_mutation() {
        for target in [
            "/data/folder",
            "/data/folder/child",
            "/data/folder/deep/child",
            "/DATA/FOLDER/child",
            r"\data\folder\child",
            "/data/folder/../folder/child",
        ] {
            assert!(
                validate_remote_relationship("/data/folder", target).is_err(),
                "{target}"
            );
        }
        assert!(validate_remote_relationship("/data/folder", "/data/folder-other").is_ok());
    }

    #[test]
    fn a_case_only_rename_is_not_a_move_into_itself() {
        assert!(validate_remote_relationship("/data/a.txt", "/data/A.txt").is_ok());
        assert!(validate_remote_relationship("/data/folder", "/DATA/FOLDER").is_err());
        let error = validate_remote_relationship("/data/folder", "/data/folder/child").unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            crate::ipc::ErrorCode::InsideSource
        );
    }

    #[test]
    fn sensitive_values_and_event_fields_are_never_formatted_verbatim() {
        let secret = SensitiveString::from("known-secret");
        assert_eq!(format!("{secret:?}"), "[REDACTED]");
        assert_eq!(secret.expose(), "known-secret");

        let LogText::Key { params, .. } = LogText::event(
            "example",
            serde_json::json!({"authorization":"Bearer known-secret", "nested":{"private_key":"known-secret"}}),
        ) else {
            panic!("expected structured event")
        };
        assert!(!params.to_string().contains("known-secret"));
    }

    #[test]
    fn listing_and_path_limits_have_stable_boundaries() {
        assert!(validate_remote_path(&"x".repeat(MAX_REMOTE_PATH_LEN)).is_ok());
        assert!(validate_remote_path(&"x".repeat(MAX_REMOTE_PATH_LEN + 1)).is_err());
        let entry = |name: String| EntryInfo {
            name,
            is_directory: false,
            size: 0,
            modified_at: None,
            modified_at_precision: None,
            permissions: None,
            owner: None,
            group: None,
        };
        assert!(validate_listing(&[entry("x".repeat(MAX_REMOTE_FILENAME_LEN))]).is_ok());
        assert!(validate_listing(&[entry("x".repeat(MAX_REMOTE_FILENAME_LEN + 1))]).is_err());
    }
}

/// Whether a directory entry's `modified_at` carries exact UTC seconds
/// (`MLSD`, `MDTM`, SFTP, WebDAV, local FS) or a coarse FTP `LIST` date
/// (missing seconds, missing time for older files, or server-local timezone).
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TimestampPrecision {
    Exact,
    Coarse,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EntryInfo {
    pub name: String,
    pub is_directory: bool,
    pub size: u64,
    pub modified_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_at_precision: Option<TimestampPrecision>,
    pub permissions: Option<String>,
    pub owner: Option<String>,
    pub group: Option<String>,
}

impl EntryInfo {
    /// Returns `modified_at` only when it is known to carry exact UTC seconds.
    pub fn exact_modified_at(&self) -> Option<&str> {
        matches!(self.modified_at_precision, Some(TimestampPrecision::Exact))
            .then_some(self.modified_at.as_deref())
            .flatten()
    }
}

/// Result of listing one remote folder for read-only size/item counting.
/// Symbolic links are omitted from `entries` and tallied in `skipped_links`
/// so folder inspection never follows links or aborts when a folder contains one.
#[derive(Clone, Default)]
pub struct StatsListing {
    pub entries: Vec<EntryInfo>,
    pub skipped_links: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum ProgressInfo {
    #[serde(rename = "progress")]
    Progress { bytes: u64, total: u64 },
    #[serde(rename = "done")]
    Done,
    #[serde(rename = "error")]
    Error {
        error: String,
        /// Classified once, here at the driver, from the typed error itself —
        /// so the category the renderer receives doesn't depend on the
        /// sentence surviving unchanged all the way to the command layer.
        code: crate::ipc::ErrorCode,
    },
}

impl ProgressInfo {
    /// The single way a driver reports a failed transfer: renders the error
    /// for the log and classifies it from the typed error, not from the text.
    pub fn failed(error: &anyhow::Error) -> Self {
        Self::Error {
            error: format!("{error:#}"),
            code: crate::ipc::CommandError::from_anyhow(error).code,
        }
    }
}

/// Progress callback threaded through every [`ProtocolBackend`]
/// upload/download operation; backends call it once per transferred chunk.
pub type ProgressSink = Arc<dyn Fn(ProgressInfo) + Send + Sync>;

/// Multiplexing handle to an active SSH transport so interactive terminal
/// channels can open without touching the SFTP browse lock or leaking the
/// client handler type out of `protocol::sftp`.
#[async_trait]
pub trait SshSessionHandle: Send + Sync {
    async fn open_session_channel(&self) -> BackendResult<russh::Channel<russh::client::Msg>>;
    fn is_closed(&self) -> bool;
}

#[async_trait]
pub trait ProtocolBackend: Send {
    async fn connect(&mut self, config: &config::ConnectionConfig) -> BackendResult<()>;
    async fn disconnect(&mut self) -> BackendResult<()>;
    /// Drops only the transport without clearing session-shared secrets (such
    /// as a cached SSH key shared with the transfer pool). Used when only the
    /// browse connection timed out while transfers continue.
    async fn disconnect_transport_only(&mut self) -> BackendResult<()> {
        self.disconnect().await
    }
    fn is_connected(&self) -> bool;
    /// The server this connection talks to, matching
    /// [`config::ConnectionConfig::server`]. Used to scope set-aside
    /// replacement records so identical paths on different servers never mix.
    fn server(&self) -> &str {
        ""
    }
    /// The verified SSH host key of this connection, when the protocol has one.
    fn ssh_fingerprint(&self) -> Option<String> {
        None
    }
    /// The live SSH session handle, when the protocol runs over SSH.
    fn ssh_handle(&self) -> Option<Arc<dyn SshSessionHandle>> {
        None
    }
    /// Validated HTTP client pair and session metadata for WebDAV workers in
    /// the same session, avoiding duplicate CA reads and `PROPFIND /` probes.
    fn webdav_shared_session(&self) -> Option<webdav::WebDavSharedSession> {
        None
    }
    fn set_log_sink(&mut self, sink: Option<Arc<dyn Fn(LogText, LogKind) + Send + Sync>>);
    /// Writes a translated line into this connection's log panel, for callers
    /// above the protocol layer that have something to tell the user about a
    /// connection they only hold as a `dyn ProtocolBackend`. Defaults to
    /// discarding it, so a backend with no log sink of its own needs no impl.
    fn log_event(&self, _key: &'static str, _params: serde_json::Value, _kind: LogKind) {}

    async fn list(&mut self, path: &str) -> BackendResult<Vec<EntryInfo>>;
    /// Recursive operations must not follow directory links outside their root.
    async fn list_for_recursive(&mut self, path: &str) -> BackendResult<Vec<EntryInfo>> {
        self.list(path).await
    }
    /// Read-only folder stats omit symbolic links rather than following or aborting on them.
    async fn list_for_stats(&mut self, path: &str) -> BackendResult<StatsListing> {
        Ok(StatsListing {
            entries: self.list_for_recursive(path).await?,
            skipped_links: 0,
        })
    }
    async fn mkdir(&mut self, path: &str) -> BackendResult<()>;
    async fn create_file(&mut self, path: &str) -> BackendResult<()>;
    async fn remove(&mut self, path: &str, is_dir: bool) -> BackendResult<()>;
    async fn rename(&mut self, old_path: &str, new_path: &str) -> BackendResult<()>;
    /// Protocols without an atomic no-replace primitive must fail closed.
    async fn rename_no_replace(&mut self, _old_path: &str, _new_path: &str) -> BackendResult<()> {
        Err(fail(
            crate::ipc::ErrorCode::InvalidInput,
            "This server protocol cannot guarantee no-replace commit; explicit overwrite permission is required",
        ))
    }
    async fn chmod(&mut self, _path: &str, _mode: u32) -> BackendResult<()> {
        anyhow::bail!("Changing permissions is only supported for SFTP connections")
    }
    /// Preserves the distinction between an unknown length and a real
    /// zero-byte file for transfer integrity checks.
    async fn known_size(&mut self, path: &str) -> Option<u64>;

    /// Exact UTC modification time of a single remote file (SFTP `stat`,
    /// FTP `MDTM`, WebDAV `HEAD`/`PROPFIND`), without spamming per-entry
    /// lookups during directory listings.
    async fn modified_time(&mut self, _path: &str) -> Option<jiff::Timestamp> {
        None
    }

    /// Best-effort modification time update after upload (SFTP `setstat`,
    /// FTP `MFMT`). Must never fail a completed transfer; protocol and server
    /// limitations are logged calmly.
    async fn set_modified_time(&mut self, _path: &str, _mtime: jiff::Timestamp) {}

    /// Reads at most `len` bytes at `offset`, returning fewer only at EOF.
    ///
    /// A resumed upload appends to bytes an earlier attempt wrote, so it must
    /// prove those bytes still match the local source before extending them.
    /// Protocols that cannot read a range have no way to prove it, and the
    /// default keeps them from resuming at all rather than trusting a length.
    ///
    /// Callers must request a range that ends at end of file. FTP can only
    /// position a read, not bound it, so bounding one there would mean aborting
    /// a transfer mid-stream and risking a desynchronised control channel. Since
    /// the only caller verifies the tail of a staging file, the restriction
    /// costs nothing and keeps every implementation to one safe shape.
    async fn read_range(
        &mut self,
        _path: &str,
        _offset: u64,
        _len: usize,
    ) -> BackendResult<Vec<u8>> {
        Err(fail(
            crate::ipc::ErrorCode::InvalidInput,
            "This protocol cannot read a byte range",
        ))
    }

    async fn upload(
        &mut self,
        local_path: &Path,
        remote_path: &str,
        resume: bool,
        progress: ProgressSink,
    ) -> BackendResult<()>;
    async fn download(
        &mut self,
        remote_path: &str,
        local_path: &Path,
        resume: bool,
        progress: ProgressSink,
    ) -> BackendResult<()>;

    async fn download_to_writer(
        &mut self,
        remote_path: &str,
        writer: &mut (dyn AsyncWrite + Unpin + Send),
    ) -> BackendResult<()>;
    async fn upload_from_reader(
        &mut self,
        reader: &mut (dyn AsyncRead + Unpin + Send),
        remote_path: &str,
    ) -> BackendResult<()>;
}
