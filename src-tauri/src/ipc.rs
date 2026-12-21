//! The wire between the renderer and the backend: the machine-readable
//! failure codes and the error every command fails with. What a site or a
//! connection *is* lives in `domain`.

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    AuthFailed,
    ConnectionRefused,
    /// The server's name did not resolve to an address.
    HostNotFound,
    TimedOut,
    HostKeyMismatch,
    InvalidCertificate,
    TlsNegotiationFailed,
    SshNegotiationFailed,
    ProxyFailed,
    NotFound,
    PermissionDenied,
    Cancelled,
    IntegrityMismatch,
    CleanupIncomplete,
    NetworkUnreachable,
    ConnectionLost,
    InvalidInput,
    ResourceLimit,
    /// The server has no room left for what is being written.
    StorageFull,
    /// A private key file could not be decrypted or parsed: most often a
    /// wrong passphrase.
    KeyUnreadable,
    /// The key or CA certificate file a connection names is not on disk; the
    /// message is that file's path.
    CredentialFileMissing,
    /// A network path the user has not chosen in a folder or file dialog.
    NetworkPathNotChosen,
    /// Another operation is already reading or writing the same place.
    Busy,
    /// Another program has the local file open and will not share it.
    FileInUse,
    VaultLocked,
    /// The vault refused to open: a wrong master password, too many attempts
    /// or a cancelled system prompt. One code for all of them on purpose.
    VaultAuthFailed,
    /// The vault files could not be read or saved; the master password was
    /// not what failed and is not counted as wrong.
    VaultUnreadable,
    /// A password or passphrase saved for a site cannot be opened on this
    /// computer, so there is nothing to sign in with.
    SavedSecretUnreadable,
    /// Something already stands where this would go, and replacing it was
    /// not asked for.
    AlreadyExists,
    /// The server would not let an existing file be replaced, not even by
    /// setting it aside first.
    ReplaceUnsupported,
    /// The connection was lost between setting an existing file aside and
    /// putting the new one in its place, and the old one could not be put
    /// back yet: the next connection to the server does it.
    ReplaceInterrupted,
    /// A stopped upload's staging file the server would not delete; the
    /// message is its path.
    StagingLeft,
    /// The protocol cannot exclusively create a file at the requested name.
    CreateUnsupported,
    /// In FTP active mode the server would not, or could not, connect back.
    ActiveModeFailed,
    /// A local path runs through a junction, symbolic link or other reparse
    /// point, which FTPeach does not follow.
    LinkNotFollowed,
    /// The item's location has no usable Recycle Bin or Trash; nothing was
    /// deleted.
    NoRecycleBin,
    /// A file of FTPeach's own data was saved by a newer version, so it is
    /// not written over.
    StoreNewer,
    /// A file of FTPeach's own data cannot be read and no copy of it could be
    /// kept, so it is not written over.
    StoreUnreadable,
    /// FTPeach may not write in the folder that keeps its data; the message is
    /// that folder.
    StoreNotWritable,
    /// The local file changed while it was being uploaded; nothing was put in
    /// place on the server.
    SourceChanged,
    /// The file on the server changed while it was being downloaded; nothing
    /// was put in place on this computer.
    RemoteChanged,
    /// A name Windows cannot hold; the message is that name.
    InvalidFileName,
    /// A folder copied or moved into itself or into a folder inside it.
    InsideSource,
    /// A WebDAV server that answers with a redirect; the message is where to.
    WebdavRedirect,
    /// A WebDAV server that asks for a password over plain http, which is not
    /// sent unless the connection allows it.
    CleartextSignIn,
    /// Recovered edits fill their limit, so no more files are opened.
    EditsRetained,
    /// A paused folder transfer whose record is gone, so it starts over.
    ResumeExpired,
    /// The program chosen for Open with is gone or cannot be run.
    ProgramUnavailable,
    /// Dragging remote files out to the host desktop is unavailable in this sandbox (e.g. Flatpak).
    RemoteDragOutUnavailable,
    /// A new password could not be encrypted, so the change was not saved.
    SecretNotProtected,
    /// A server reply no other code explains; the message is that reply.
    ServerRefused,
    Internal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub code: ErrorCode,
    /// Safe fallback only. The renderer normally localizes `code`.
    pub message: String,
    /// Diagnostic context for logs; never put credentials in this field.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
}

pub type CommandResult<T> = Result<T, CommandError>;

/// Every command that needs a live connection reports its absence the same
/// way, so the message lives with the error type rather than in whichever
/// command module happened to spell it first.
pub(crate) const NO_SESSION: &str = "No active connection";

/// The refusal every vault-backed read and write gives while the vault is
/// locked. The renderer answers this code with the unlock prompt and a retry.
pub(crate) fn vault_locked() -> anyhow::Error {
    anyhow::Error::new(CommandError::new(ErrorCode::VaultLocked, "Vault is locked"))
}

impl From<anyhow::Error> for CommandError {
    fn from(error: anyhow::Error) -> Self {
        Self::from_anyhow(&error)
    }
}

impl From<std::io::Error> for CommandError {
    fn from(error: std::io::Error) -> Self {
        Self::from_anyhow(&error.into())
    }
}

impl std::fmt::Display for CommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CommandError {}

impl CommandError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: None,
        }
    }

    /// Names the place a failure happened at, classified first: a path
    /// such as `/photos/2401/` must not read as a failed login.
    pub fn at_path(error: anyhow::Error, place: impl std::fmt::Display) -> anyhow::Error {
        let mut typed = Self::from_anyhow(&error);
        typed.details = Some(format!(
            "{place}: {}",
            typed.details.as_deref().unwrap_or(&typed.message)
        ));
        typed.into()
    }

    pub fn from_anyhow(error: &anyhow::Error) -> Self {
        if error.chain().any(|source| {
            source
                .downcast_ref::<reqwest::Error>()
                .is_some_and(|error| error.is_timeout())
                || source.is::<tokio::time::error::Elapsed>()
        }) {
            return Self::with_safe_message(ErrorCode::TimedOut, format!("{error:#}"));
        }
        if let Some(command_error) = error.downcast_ref::<CommandError>() {
            let mut typed = command_error.clone();
            // A driver that wrapped its typed error with `.context(...)` still
            // classifies by the code, but the context is the only thing saying
            // *which* call failed — keep it for the log.
            let rendered = format!("{error:#}");
            if typed.details.is_none() && rendered != typed.message {
                typed.details = Some(rendered);
            }
            return typed;
        }
        let details = format!("{error:#}");
        let code = error
            .chain()
            .find_map(Self::code_for_server_reply)
            .or_else(|| {
                error
                    .chain()
                    .find_map(|source| source.downcast_ref::<std::io::Error>())
                    .and_then(Self::code_for_io_error)
            })
            .unwrap_or_else(|| Self::code_for_message(&details));
        // Nothing names the failure, but the server said something: show that.
        if code == ErrorCode::Internal
            && let Some(reply) = error.chain().find_map(Self::server_reply_text)
        {
            return Self {
                code: ErrorCode::ServerRefused,
                message: reply,
                details: Some(details),
            };
        }
        Self::with_safe_message(code, details)
    }

    /// True when no code explains the failure: callers that know more about
    /// the request may name it themselves.
    pub fn unexplained(error: &anyhow::Error) -> bool {
        matches!(
            Self::from_anyhow(error).code,
            ErrorCode::Internal | ErrorCode::ServerRefused
        )
    }

    /// The server's own reply, on one line and cut short: an FTP reply or an
    /// SFTP status message.
    fn server_reply_text(source: &(dyn std::error::Error + 'static)) -> Option<String> {
        let text = if let Some(suppaftp::FtpError::UnexpectedResponse(response)) =
            source.downcast_ref::<suppaftp::FtpError>()
        {
            String::from_utf8_lossy(&response.body).into_owned()
        } else if let Some(russh_sftp::client::error::Error::Status(status)) =
            source.downcast_ref::<russh_sftp::client::error::Error>()
        {
            status.error_message.clone()
        } else {
            return None;
        };
        let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
        (!line.is_empty()).then(|| line.chars().take(200).collect())
    }

    /// A server's own verdict: an FTP reply code or an SFTP status. The reply
    /// text only splits the codes that servers use for more than one thing.
    fn code_for_server_reply(source: &(dyn std::error::Error + 'static)) -> Option<ErrorCode> {
        let too_large = |error: &std::io::Error| {
            error
                .get_ref()
                .is_some_and(|inner| inner.is::<suppaftp::ReplyTooLarge>())
        };
        if let Some(suppaftp::FtpError::ConnectionError(error)) =
            source.downcast_ref::<suppaftp::FtpError>()
            && too_large(error)
        {
            return Some(ErrorCode::ResourceLimit);
        }
        if source
            .downcast_ref::<std::io::Error>()
            .is_some_and(too_large)
        {
            return Some(ErrorCode::ResourceLimit);
        }
        if let Some(suppaftp::FtpError::UnexpectedResponse(response)) =
            source.downcast_ref::<suppaftp::FtpError>()
        {
            let text = String::from_utf8_lossy(&response.body).to_ascii_lowercase();
            // pure-ftpd: "421 5 users (the maximum) are already logged in".
            let too_many = text.contains("too many") || text.contains("(the maximum)");
            return match response.status.code() {
                421 | 530 if too_many => Some(ErrorCode::ResourceLimit),
                530 => Some(ErrorCode::AuthFailed),
                421 => Some(ErrorCode::ConnectionLost),
                452 | 552 => Some(ErrorCode::StorageFull),
                // vsftpd's word for a write the disk would not take.
                451 if text.contains("failure writing") => Some(ErrorCode::StorageFull),
                553 if text.contains("site encoding") => Some(ErrorCode::InvalidInput),
                // "File name not allowed": servers answer it for a folder
                // they will not write to.
                553 => Some(ErrorCode::PermissionDenied),
                550 if text.contains("no such")
                    || text.contains("not found")
                    || text.contains("not exist")
                    || text.contains("doesn't exist") =>
                {
                    Some(ErrorCode::NotFound)
                }
                550 if text.contains("permission")
                    || text.contains("denied")
                    || text.contains("not permitted") =>
                {
                    Some(ErrorCode::PermissionDenied)
                }
                _ => None,
            };
        }
        use russh_sftp::client::error::Error as SftpError;
        match source.downcast_ref::<SftpError>() {
            Some(SftpError::Status(status)) => {
                use russh_sftp::protocol::StatusCode;
                match status.status_code {
                    StatusCode::NoSuchFile => Some(ErrorCode::NotFound),
                    StatusCode::PermissionDenied => Some(ErrorCode::PermissionDenied),
                    StatusCode::ConnectionLost | StatusCode::NoConnection => {
                        Some(ErrorCode::ConnectionLost)
                    }
                    // SFTP v3 has no code for a full disk; the message says so.
                    _ if Self::names_full_storage(&status.error_message.to_ascii_lowercase()) => {
                        Some(ErrorCode::StorageFull)
                    }
                    _ => None,
                }
            }
            // No server reply at all: the connection ended under a request
            // that was waiting for one, or before the request could be sent.
            // The library has no variant for either, only these two texts.
            Some(SftpError::UnexpectedBehavior(text))
                if matches!(text.as_str(), "sender dropped" | "session closed") =>
            {
                Some(ErrorCode::ConnectionLost)
            }
            _ => None,
        }
    }

    fn names_full_storage(lower: &str) -> bool {
        lower.contains("no space left")
            || lower.contains("disk full")
            || lower.contains("quota exceeded")
            || lower.contains("insufficient storage")
    }

    /// Typed classification for the errors third-party crates hand us most
    /// often. `io::ErrorKind` is a real enum, so unlike the message matching
    /// below it survives any rewording upstream.
    fn code_for_io_error(error: &std::io::Error) -> Option<ErrorCode> {
        use std::io::ErrorKind;
        // Windows failures std leaves `Uncategorized`.
        #[cfg(windows)]
        match error.raw_os_error() {
            // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
            Some(32 | 33) => return Some(ErrorCode::FileInUse),
            // ERROR_INVALID_DRIVE, ERROR_NOT_READY, ERROR_BAD_NETPATH,
            // ERROR_BAD_NET_NAME: a drive unplugged or without its medium, or a
            // share taken away; the path is not there.
            Some(15 | 21 | 53 | 67) => return Some(ErrorCode::NotFound),
            // WSAHOST_NOT_FOUND, WSANO_DATA: the resolver found no address.
            Some(11001 | 11004) => return Some(ErrorCode::HostNotFound),
            _ => {}
        }
        // getaddrinfo's failures carry no OS code there, only its text for
        // EAI_NONAME (glibc, then macOS), EAI_NODATA and EAI_AGAIN.
        #[cfg(unix)]
        if error.raw_os_error().is_none() {
            let text = error.to_string();
            if [
                "Name or service not known",
                "nodename nor servname provided",
                "No address associated with hostname",
                "Temporary failure in name resolution",
            ]
            .iter()
            .any(|known| text.contains(known))
            {
                return Some(ErrorCode::HostNotFound);
            }
        }
        Some(match error.kind() {
            ErrorKind::TimedOut => ErrorCode::TimedOut,
            ErrorKind::ConnectionRefused => ErrorCode::ConnectionRefused,
            ErrorKind::ConnectionReset
            | ErrorKind::ConnectionAborted
            | ErrorKind::BrokenPipe
            | ErrorKind::NotConnected
            | ErrorKind::UnexpectedEof => ErrorCode::ConnectionLost,
            ErrorKind::NotFound => ErrorCode::NotFound,
            ErrorKind::PermissionDenied => ErrorCode::PermissionDenied,
            ErrorKind::AlreadyExists => ErrorCode::AlreadyExists,
            ErrorKind::StorageFull => ErrorCode::StorageFull,
            ErrorKind::ResourceBusy => ErrorCode::FileInUse,
            // A typed path the system cannot read as one, such as a quoted one.
            ErrorKind::InvalidFilename => ErrorCode::InvalidInput,
            ErrorKind::NetworkDown | ErrorKind::NetworkUnreachable | ErrorKind::HostUnreachable => {
                ErrorCode::NetworkUnreachable
            }
            ErrorKind::Interrupted => ErrorCode::Cancelled,
            // `Other` and the kinds that say nothing about the cause fall
            // through to the message matching, which can still recognize a
            // protocol reply quoted inside the message.
            _ => return None,
        })
    }

    /// Last-resort fallback: matches the *rendered text* of errors that reach
    /// us untyped — third-party crate errors, and server replies quoted into a
    /// message. Every failure this app raises itself should carry a typed
    /// [`CommandError`] instead (see `protocol::fail`): reworded text silently
    /// reclassifies here, and nothing catches that.
    fn code_for_message(details: &str) -> ErrorCode {
        Self::code_for_message_on(details, cfg!(windows))
    }

    fn code_for_message_on(details: &str, is_windows: bool) -> ErrorCode {
        let lower = details.to_ascii_lowercase();
        let win_os = |code: &str| is_windows && lower.contains(code);
        let is_transport_drop = win_os("(os error 10052)")
            || win_os("(os error 10053)")
            || win_os("(os error 10054)")
            || lower.contains("connection closed")
            || lower.contains("connection reset")
            || lower.contains("connection aborted")
            || lower.contains("forcibly closed")
            || lower.contains("broken pipe")
            || lower.contains("unexpected eof")
            || lower.contains("early eof")
            || lower.contains("ssh handshake failed: disconnect");
        if lower.contains("host_key_mismatch") || lower.contains("host key mismatch") {
            ErrorCode::HostKeyMismatch
        } else if lower.contains("530 ")
            || lower.contains("login incorrect")
            || lower.contains("auth fail")
            || lower.contains("401 unauthorized")
            || lower.contains("http 401")
            || lower.contains("status 401")
            || lower.contains("status: 401")
            || lower.contains(" 401 ")
        {
            ErrorCode::AuthFailed
        } else if win_os("(os error 10061)") || lower.contains("connection refused") {
            ErrorCode::ConnectionRefused
        } else if lower.contains("timed out")
            || lower.contains("timeout")
            || win_os("(os error 10060)")
        {
            ErrorCode::TimedOut
        } else if lower.contains("certificate") || lower.contains("cert_") {
            ErrorCode::InvalidCertificate
        } else if !is_transport_drop
            && (lower.contains("tls handshake failed")
                || lower.contains("tls negotiation")
                || lower.contains("protocol version") && lower.contains("tls"))
        {
            ErrorCode::TlsNegotiationFailed
        } else if !is_transport_drop
            && (lower.contains("ssh handshake failed")
                || lower.contains("ssh negotiation")
                || lower.contains("no common") && lower.contains("algorithm"))
        {
            ErrorCode::SshNegotiationFailed
        } else if lower.contains("proxy handshake failed")
            || lower.contains("could not connect to proxy")
            || lower.contains("proxy rejected")
            || lower.contains("socks proxy")
        {
            ErrorCode::ProxyFailed
        } else if lower.contains("permission denied")
            || win_os("(os error 5)")
            || lower.contains("403 forbidden")
            || lower.contains("http 403")
            || lower.contains("status 403")
            || lower.contains("status: 403")
            || lower.contains(" 403 ")
        {
            ErrorCode::PermissionDenied
        } else if lower.contains("not found")
            || lower.contains("(os error 2)")
            || win_os("(os error 3)")
        {
            ErrorCode::NotFound
        } else if lower.contains("cancel") {
            ErrorCode::Cancelled
        } else if lower.contains("integrity")
            || lower.contains("checksum")
            || lower.contains("hash mismatch")
        {
            ErrorCode::IntegrityMismatch
        } else if win_os("(os error 10050)")
            || win_os("(os error 10051)")
            || win_os("(os error 10065)")
        {
            ErrorCode::NetworkUnreachable
        } else if is_transport_drop || lower.contains("socket") {
            ErrorCode::ConnectionLost
        } else if Self::names_full_storage(&lower) {
            ErrorCode::StorageFull
        } else {
            ErrorCode::Internal
        }
    }

    /// Pairs a code with the safe, non-leaking sentence the renderer falls
    /// back to when it has no translation for the code, keeping the raw text
    /// in `details` for the log only.
    fn with_safe_message(code: ErrorCode, details: String) -> Self {
        let message = match code {
            ErrorCode::AuthFailed => "Authentication failed",
            ErrorCode::ConnectionRefused => "Connection refused",
            ErrorCode::HostNotFound => "Server not found",
            ErrorCode::TimedOut => "Operation timed out",
            ErrorCode::HostKeyMismatch => "Server host key changed",
            ErrorCode::InvalidCertificate => "Server certificate is invalid",
            ErrorCode::TlsNegotiationFailed => "TLS negotiation failed",
            ErrorCode::SshNegotiationFailed => "SSH negotiation failed",
            ErrorCode::ProxyFailed => "Proxy connection failed",
            ErrorCode::NotFound => "File or folder not found",
            ErrorCode::PermissionDenied => "Permission denied",
            ErrorCode::Cancelled => "Operation cancelled",
            ErrorCode::CleanupIncomplete => "Cleanup incomplete; unverified objects retained",
            ErrorCode::IntegrityMismatch => "Integrity verification failed",
            ErrorCode::NetworkUnreachable => "Network is unreachable",
            ErrorCode::ConnectionLost => "Connection lost",
            ErrorCode::InvalidInput => "Invalid input",
            ErrorCode::ResourceLimit => "Resource limit exceeded",
            ErrorCode::StorageFull => "Not enough storage space",
            ErrorCode::KeyUnreadable => "The private key could not be read",
            ErrorCode::CredentialFileMissing => "The key or certificate file was not found",
            ErrorCode::NetworkPathNotChosen => "Network paths require native-dialog confirmation",
            ErrorCode::Busy => "Another operation is using this location",
            ErrorCode::FileInUse => "The file is in use by another process",
            ErrorCode::VaultLocked => "Vault is locked",
            ErrorCode::VaultAuthFailed => "Vault authentication failed or temporarily unavailable",
            ErrorCode::VaultUnreadable => "The password vault could not be read or saved",
            ErrorCode::SavedSecretUnreadable => "The saved password could not be read",
            ErrorCode::AlreadyExists => "A file or folder with that name already exists",
            ErrorCode::ReplaceUnsupported => {
                "The server did not allow the existing file to be replaced"
            }
            ErrorCode::ReplaceInterrupted => {
                "The connection was lost while the file was being replaced; its previous version will be put back on the next connection"
            }
            ErrorCode::StagingLeft => "The temporary file could not be deleted from the server",
            ErrorCode::Internal => "Command failed",
            ErrorCode::CreateUnsupported => "The FTP server does not support creating new files",
            ErrorCode::ActiveModeFailed => "The server could not connect back in FTP active mode",
            ErrorCode::LinkNotFollowed => "The path goes through a link, which is not followed",
            ErrorCode::NoRecycleBin => "This location has no Recycle Bin; nothing was deleted",
            ErrorCode::StoreNewer => "The data was saved by a newer version of FTPeach",
            ErrorCode::StoreUnreadable => "The data file cannot be read, so it is not overwritten",
            ErrorCode::StoreNotWritable => "The data folder cannot be written",
            ErrorCode::SourceChanged => "The file changed while it was uploading",
            ErrorCode::RemoteChanged => "The file on the server changed while it was downloading",
            ErrorCode::InvalidFileName => "Windows doesn't allow this name",
            ErrorCode::InsideSource => "A folder can't be copied or moved into itself",
            ErrorCode::WebdavRedirect => "The server redirects to another address",
            ErrorCode::CleartextSignIn => {
                "The server asks for a password over an unencrypted connection"
            }
            ErrorCode::EditsRetained => "Too many edits weren't uploaded",
            ErrorCode::ResumeExpired => "This paused transfer can't be resumed",
            ErrorCode::ProgramUnavailable => "The program wasn't found or can't be run",
            ErrorCode::RemoteDragOutUnavailable => {
                "Dragging remote files out of FTPeach isn't available in Flatpak"
            }
            ErrorCode::SecretNotProtected => "The password couldn't be encrypted",
            ErrorCode::ServerRefused => "The server refused",
        };
        Self {
            code,
            message: message.into(),
            details: Some(details),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn error_contract_is_camel_case_for_every_code() {
        let cases = [
            (ErrorCode::AuthFailed, "authFailed"),
            (ErrorCode::ConnectionRefused, "connectionRefused"),
            (ErrorCode::HostNotFound, "hostNotFound"),
            (ErrorCode::TimedOut, "timedOut"),
            (ErrorCode::HostKeyMismatch, "hostKeyMismatch"),
            (ErrorCode::InvalidCertificate, "invalidCertificate"),
            (ErrorCode::TlsNegotiationFailed, "tlsNegotiationFailed"),
            (ErrorCode::SshNegotiationFailed, "sshNegotiationFailed"),
            (ErrorCode::ProxyFailed, "proxyFailed"),
            (ErrorCode::NotFound, "notFound"),
            (ErrorCode::PermissionDenied, "permissionDenied"),
            (ErrorCode::Cancelled, "cancelled"),
            (ErrorCode::CleanupIncomplete, "cleanupIncomplete"),
            (ErrorCode::IntegrityMismatch, "integrityMismatch"),
            (ErrorCode::NetworkUnreachable, "networkUnreachable"),
            (ErrorCode::ConnectionLost, "connectionLost"),
            (ErrorCode::InvalidInput, "invalidInput"),
            (ErrorCode::ResourceLimit, "resourceLimit"),
            (ErrorCode::StorageFull, "storageFull"),
            (ErrorCode::KeyUnreadable, "keyUnreadable"),
            (ErrorCode::CredentialFileMissing, "credentialFileMissing"),
            (ErrorCode::NetworkPathNotChosen, "networkPathNotChosen"),
            (ErrorCode::Busy, "busy"),
            (ErrorCode::FileInUse, "fileInUse"),
            (ErrorCode::VaultLocked, "vaultLocked"),
            (ErrorCode::VaultAuthFailed, "vaultAuthFailed"),
            (ErrorCode::VaultUnreadable, "vaultUnreadable"),
            (ErrorCode::SavedSecretUnreadable, "savedSecretUnreadable"),
            (ErrorCode::AlreadyExists, "alreadyExists"),
            (ErrorCode::ReplaceUnsupported, "replaceUnsupported"),
            (ErrorCode::ReplaceInterrupted, "replaceInterrupted"),
            (ErrorCode::StagingLeft, "stagingLeft"),
            (ErrorCode::CreateUnsupported, "createUnsupported"),
            (ErrorCode::ActiveModeFailed, "activeModeFailed"),
            (ErrorCode::LinkNotFollowed, "linkNotFollowed"),
            (ErrorCode::NoRecycleBin, "noRecycleBin"),
            (ErrorCode::StoreNewer, "storeNewer"),
            (ErrorCode::StoreUnreadable, "storeUnreadable"),
            (ErrorCode::StoreNotWritable, "storeNotWritable"),
            (ErrorCode::SourceChanged, "sourceChanged"),
            (ErrorCode::RemoteChanged, "remoteChanged"),
            (ErrorCode::InvalidFileName, "invalidFileName"),
            (ErrorCode::InsideSource, "insideSource"),
            (ErrorCode::WebdavRedirect, "webdavRedirect"),
            (ErrorCode::CleartextSignIn, "cleartextSignIn"),
            (ErrorCode::EditsRetained, "editsRetained"),
            (ErrorCode::ResumeExpired, "resumeExpired"),
            (ErrorCode::ProgramUnavailable, "programUnavailable"),
            (ErrorCode::SecretNotProtected, "secretNotProtected"),
            (ErrorCode::ServerRefused, "serverRefused"),
            (ErrorCode::Internal, "internal"),
        ];
        for (code, expected) in cases {
            let value = serde_json::to_value(CommandError::new(code, "safe")).unwrap();
            assert_eq!(value["code"], expected);
            assert_eq!(value["message"], "safe");
        }
    }
    #[test]
    fn from_anyhow_passes_a_wrapped_command_error_through_unclassified() {
        let inner = CommandError::new(ErrorCode::InvalidInput, "Site name is required");
        let wrapped = anyhow::Error::new(inner.clone());

        assert_eq!(CommandError::from_anyhow(&wrapped), inner);
    }

    #[test]
    fn ftp_replies_and_sftp_statuses_classify_by_code() {
        let ftp = |code: u32, text: &str| {
            let error = anyhow::Error::from(suppaftp::FtpError::UnexpectedResponse(
                suppaftp::types::Response::new(
                    suppaftp::Status::from(code),
                    format!("{code} {text}").into_bytes(),
                ),
            ))
            .context("command failed");
            CommandError::from_anyhow(&error).code
        };
        assert_eq!(ftp(530, "Login incorrect."), ErrorCode::AuthFailed);
        assert_eq!(
            ftp(530, "Too many connections from your host (limit 8)"),
            ErrorCode::ResourceLimit
        );
        assert_eq!(
            ftp(
                421,
                "There are too many connections from your internet address."
            ),
            ErrorCode::ResourceLimit
        );
        assert_eq!(
            ftp(421, "5 users (the maximum) are already logged in, sorry"),
            ErrorCode::ResourceLimit
        );
        assert_eq!(ftp(421, "Timeout."), ErrorCode::ConnectionLost);
        assert_eq!(
            ftp(550, "/a.txt: No such file or directory"),
            ErrorCode::NotFound
        );
        assert_eq!(
            ftp(550, "/a.txt: Operation not permitted"),
            ErrorCode::PermissionDenied
        );
        assert_eq!(ftp(550, "Failed to open file."), ErrorCode::ServerRefused);
        assert_eq!(ftp(552, "Disk full"), ErrorCode::StorageFull);
        assert_eq!(
            ftp(451, "Failure writing to local file."),
            ErrorCode::StorageFull
        );
        assert_eq!(
            ftp(553, "Could not create file."),
            ErrorCode::PermissionDenied
        );

        let sftp = |status_code, message: &str| {
            let error = anyhow::Error::from(russh_sftp::client::error::Error::Status(
                russh_sftp::protocol::Status {
                    id: 1,
                    status_code,
                    error_message: message.to_owned(),
                    language_tag: String::new(),
                },
            ));
            CommandError::from_anyhow(&error).code
        };
        use russh_sftp::protocol::StatusCode;
        assert_eq!(
            sftp(StatusCode::NoSuchFile, "No such file"),
            ErrorCode::NotFound
        );
        assert_eq!(
            sftp(StatusCode::PermissionDenied, "Permission denied"),
            ErrorCode::PermissionDenied
        );
        assert_eq!(
            sftp(StatusCode::Failure, "No space left on device"),
            ErrorCode::StorageFull
        );

        // A link that drops under an SFTP request, as a transfer reports it.
        let unexpected = |text: &str| {
            let error = anyhow::Error::from(russh_sftp::client::error::Error::UnexpectedBehavior(
                text.to_owned(),
            ))
            .context("reading from server");
            CommandError::from_anyhow(&error).code
        };
        assert_eq!(unexpected("sender dropped"), ErrorCode::ConnectionLost);
        assert_eq!(unexpected("session closed"), ErrorCode::ConnectionLost);
        assert_eq!(unexpected("no file"), ErrorCode::Internal);
    }

    /// A reply nothing else explains is shown as the server gave it.
    #[test]
    fn an_unexplained_server_reply_is_shown_as_given() {
        let error = anyhow::Error::from(suppaftp::FtpError::UnexpectedResponse(
            suppaftp::types::Response::new(
                suppaftp::Status::from(550),
                b"550 Failed to open\r\n   file.\r\n".to_vec(),
            ),
        ))
        .context("RETR failed");
        let refused = CommandError::from_anyhow(&error);
        assert_eq!(refused.code, ErrorCode::ServerRefused);
        assert_eq!(refused.message, "550 Failed to open file.");
        assert!(CommandError::unexplained(&error));
        let sftp = anyhow::Error::from(russh_sftp::client::error::Error::Status(
            russh_sftp::protocol::Status {
                id: 1,
                status_code: russh_sftp::protocol::StatusCode::Failure,
                error_message: "x".repeat(300),
                language_tag: String::new(),
            },
        ));
        assert_eq!(CommandError::from_anyhow(&sftp).message.len(), 200);
    }

    /// What the user is told about the operating system's own failures. The
    /// raw codes are Windows': std names some with an `io::ErrorKind`, and
    /// leaves the rest `Uncategorized`. Elsewhere the same numbers mean other
    /// things, and the parser regressions replay this module on Linux.
    #[cfg(windows)]
    #[test]
    fn os_errors_classify_by_kind_or_windows_code() {
        let code = |raw: i32| {
            CommandError::from_anyhow(&anyhow::Error::from(std::io::Error::from_raw_os_error(raw)))
                .code
        };
        let cases = [
            (2, ErrorCode::NotFound),
            (3, ErrorCode::NotFound),
            (5, ErrorCode::PermissionDenied),
            // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
            (32, ErrorCode::FileInUse),
            (33, ErrorCode::FileInUse),
            // ERROR_INVALID_DRIVE, ERROR_NOT_READY, ERROR_BAD_NETPATH, ERROR_BAD_NET_NAME
            (15, ErrorCode::NotFound),
            (21, ErrorCode::NotFound),
            (53, ErrorCode::NotFound),
            (67, ErrorCode::NotFound),
            // ERROR_HANDLE_DISK_FULL, ERROR_DISK_FULL
            (39, ErrorCode::StorageFull),
            (112, ErrorCode::StorageFull),
            // ERROR_BUSY
            (170, ErrorCode::FileInUse),
            // ERROR_FILE_EXISTS, ERROR_ALREADY_EXISTS
            (80, ErrorCode::AlreadyExists),
            (183, ErrorCode::AlreadyExists),
            // ERROR_INVALID_NAME
            (123, ErrorCode::InvalidInput),
            // WSAENETDOWN, WSAENETUNREACH, WSAEHOSTUNREACH
            (10050, ErrorCode::NetworkUnreachable),
            (10051, ErrorCode::NetworkUnreachable),
            (10065, ErrorCode::NetworkUnreachable),
            (10060, ErrorCode::TimedOut),
            (10061, ErrorCode::ConnectionRefused),
            // WSAHOST_NOT_FOUND, WSANO_DATA
            (11001, ErrorCode::HostNotFound),
            (11004, ErrorCode::HostNotFound),
        ];
        for (raw, expected) in cases {
            assert_eq!(code(raw), expected, "os error {raw}");
        }
        // Only text reaches the last-resort matcher, where "os error 3" used
        // to match inside "os error 32", and "-34018" matched inside "401".
        let text = anyhow::anyhow!("{}", std::io::Error::from_raw_os_error(32));
        assert_eq!(CommandError::from_anyhow(&text).code, ErrorCode::Internal);
        let keychain_error = anyhow::anyhow!("SecItemAdd status -34018");
        assert_ne!(
            CommandError::from_anyhow(&keychain_error).code,
            ErrorCode::AuthFailed
        );
    }

    #[test]
    fn http_status_text_is_distinct_from_keychain_status_numbers() {
        for (message, expected) in [
            ("401 Unauthorized", ErrorCode::AuthFailed),
            ("HTTP 401", ErrorCode::AuthFailed),
            ("status: 401", ErrorCode::AuthFailed),
            ("403 Forbidden", ErrorCode::PermissionDenied),
            ("HTTP 403", ErrorCode::PermissionDenied),
            ("status: 403", ErrorCode::PermissionDenied),
            ("SecItemAdd status -34018", ErrorCode::Internal),
            ("native status -3403", ErrorCode::Internal),
        ] {
            let error = anyhow::anyhow!("{message}");
            assert_eq!(
                CommandError::from_anyhow(&error).code,
                expected,
                "{message}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_temporary_resolver_failure_is_reported_as_an_unresolvable_host() {
        let error = std::io::Error::other(
            "failed to lookup address information: Temporary failure in name resolution",
        );
        assert_eq!(
            CommandError::from_anyhow(&anyhow::Error::from(error)).code,
            ErrorCode::HostNotFound
        );
    }

    /// A name that does not resolve, as the system's resolver really reports it.
    #[tokio::test]
    async fn an_unresolvable_host_name_is_reported_as_such() {
        let Err(error) = tokio::net::lookup_host("nonexistent.invalid:21").await else {
            panic!("nonexistent.invalid resolved");
        };
        assert_eq!(
            CommandError::from_anyhow(&anyhow::Error::from(error)).code,
            ErrorCode::HostNotFound
        );
    }

    #[test]
    fn negotiation_and_proxy_failures_have_stable_codes() {
        let cases = [
            (
                "TLS handshake failed: peer aborted protocol negotiation",
                ErrorCode::TlsNegotiationFailed,
            ),
            (
                "SSH handshake failed: no common key exchange algorithm",
                ErrorCode::SshNegotiationFailed,
            ),
            (
                "SSH handshake failed: An existing connection was forcibly closed by the remote host. (os error 10054)",
                ErrorCode::ConnectionLost,
            ),
            (
                "SSH handshake failed: Disconnect",
                ErrorCode::ConnectionLost,
            ),
            (
                "TLS handshake failed: unexpected eof",
                ErrorCode::ConnectionLost,
            ),
            (
                "SOCKS5 proxy handshake failed: proxy rejected connection",
                ErrorCode::ProxyFailed,
            ),
            (
                "error connecting to socks proxy: SOCKS error: credentials not accepted",
                ErrorCode::ProxyFailed,
            ),
        ];
        for (details, expected) in cases {
            assert_eq!(
                CommandError::from_anyhow(&anyhow::anyhow!(details)).code,
                expected
            );
        }
    }

    #[test]
    fn windows_os_error_codes_do_not_misclassify_unix_errno_or_port_numbers() {
        // On Unix, errno 5 is EIO and errno 3 is ESRCH, not access denied / path not found.
        assert_eq!(
            CommandError::code_for_message_on("Input/output error (os error 5)", false),
            ErrorCode::Internal
        );
        assert_eq!(
            CommandError::code_for_message_on("No such process (os error 3)", false),
            ErrorCode::Internal
        );
        assert_eq!(
            CommandError::code_for_message_on("No such file or directory (os error 2)", false),
            ErrorCode::NotFound
        );
        // On Windows, exact (os error N) markers still classify.
        assert_eq!(
            CommandError::code_for_message_on("Access is denied. (os error 5)", true),
            ErrorCode::PermissionDenied
        );
        assert_eq!(
            CommandError::code_for_message_on(
                "The system cannot find the path specified. (os error 3)",
                true
            ),
            ErrorCode::NotFound
        );
        assert_eq!(
            CommandError::code_for_message_on("WSAECONNREFUSED (os error 10061)", true),
            ErrorCode::ConnectionRefused
        );
        assert_eq!(
            CommandError::code_for_message_on("WSAETIMEDOUT (os error 10060)", true),
            ErrorCode::TimedOut
        );
        assert_eq!(
            CommandError::code_for_message_on("WSAENETUNREACH (os error 10051)", true),
            ErrorCode::NetworkUnreachable
        );
        assert_eq!(
            CommandError::code_for_message_on("WSAECONNRESET (os error 10054)", true),
            ErrorCode::ConnectionLost
        );
        // Bare numbers like ports, filenames, or byte offsets must never match Winsock codes.
        for message in [
            "failed on 10.0.0.5:10054",
            "transfer failed on port 10061",
            "chunk 10060 failed",
            "file_10051.bin failed",
            "WSAECONNRESET (os error 10054)",
        ] {
            assert_eq!(
                CommandError::code_for_message_on(message, false),
                ErrorCode::Internal,
                "unix: {message}"
            );
        }
        for message in [
            "failed on 10.0.0.5:10054",
            "transfer failed on port 10061",
            "chunk 10060 failed",
            "file_10051.bin failed",
        ] {
            assert_eq!(
                CommandError::code_for_message_on(message, true),
                ErrorCode::Internal,
                "windows: {message}"
            );
        }
    }
}
