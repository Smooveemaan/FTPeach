use crate::ipc::{CommandError, CommandResult, ErrorCode, NO_SESSION};
use crate::local_fs::target_reservation::{Access, Reservation};
use crate::protocol::EntryInfo;
use crate::session::{ConnectingClients, Session, Sessions, TEARDOWN_DEADLINE, teardown_session};
use crate::terminal::Terminals;
use tauri::State;

const UNSAFE_PATH_MSG: &str = "Path must not contain carriage return or newline characters";
const BROWSE_TIMEOUT_MSG: &str = "Server response timed out. Connection dropped.";
const REPLACE_INTERRUPTED_MSG: &str = "The connection was lost while the file was being replaced. Its previous version will be put back the next time you connect to this server.";

/// FTP/WebDAV build wire commands by interpolating paths directly. Rejecting
/// CR/LF here prevents a renderer-provided path from injecting a second
/// command into the same control channel or request.
fn is_safe_path(path: &str) -> bool {
    crate::security::connection_guard::is_safe_remote_path_argument(path)
}

enum BrowseOutcome<T> {
    Completed(crate::protocol::BackendResult<T>),
    TimedOut,
    Cancelled,
}

async fn with_browse_timeout<T>(
    timeout_ms: u64,
    token: &tokio_util::sync::CancellationToken,
    fut: impl std::future::Future<Output = crate::protocol::BackendResult<T>>,
) -> BrowseOutcome<T> {
    if token.is_cancelled() {
        return BrowseOutcome::Cancelled;
    }
    tokio::pin!(fut);
    if timeout_ms == 0 {
        return tokio::select! {
            biased;
            _ = token.cancelled() => BrowseOutcome::Cancelled,
            res = &mut fut => BrowseOutcome::Completed(res),
        };
    }
    tokio::select! {
        biased;
        _ = token.cancelled() => BrowseOutcome::Cancelled,
        res = &mut fut => BrowseOutcome::Completed(res),
        _ = tokio::time::sleep(std::time::Duration::from_millis(timeout_ms)) => BrowseOutcome::TimedOut,
    }
}

/// Drops only the unresponsive browse connection without tearing down the
/// session's transfer pool or wiping session-shared secrets, so in-flight
/// transfers keep running.
async fn disconnect_unresponsive_browse(session: &mut Session, timeout_ms: u64) {
    let deadline = TEARDOWN_DEADLINE.min(std::time::Duration::from_millis(timeout_ms));
    let _ = tokio::time::timeout(deadline, session.browse_client.disconnect_transport_only()).await;
}

async fn finish_cancelled_browse(
    sessions: &Sessions,
    terminals: &Terminals,
    guard: &mut Option<Session>,
    connection_id: &str,
) -> CommandError {
    if !sessions.is_shutting_down() {
        terminals.close_for_connection(connection_id);
        teardown_session(guard, connection_id, Some(TEARDOWN_DEADLINE)).await;
    }
    CommandError::new(ErrorCode::Cancelled, "Operation cancelled")
}

async fn refresh_ssh_if_reconnected(
    sessions: &Sessions,
    slot: &crate::session::SessionSlot,
    connection_id: &str,
    session: &mut Session,
    reconnected: bool,
) {
    if reconnected && let Some(handle) = session.browse_client.ssh_handle() {
        sessions.register_ssh_handle(connection_id, slot, handle);
    }
}

pub(crate) async fn list_in_session(
    sessions: &Sessions,
    connecting: &ConnectingClients,
    terminals: &Terminals,
    connection_id: &str,
    remote_path: Option<&str>,
) -> CommandResult<Vec<EntryInfo>> {
    if let Some(path) = remote_path
        && let Err(error) = crate::protocol::validate_remote_path(path)
    {
        return Err(CommandError::from_anyhow(&error));
    }
    if !remote_path.is_none_or(is_safe_path) {
        return Err(invalid_path());
    }
    let slot = sessions.lookup_slot(connection_id);
    let mut guard = slot.lock().await;
    let Some(session) = guard.as_mut() else {
        return Err(CommandError::new(ErrorCode::ConnectionLost, NO_SESSION));
    };
    let timeout_ms = session.browse_timeout_ms;
    let token = connecting.start(connection_id);
    let path = remote_path.unwrap_or("/");
    let outcome = with_browse_timeout(timeout_ms, &token, async {
        let reconnected = session.ensure_browse_connected().await?;
        refresh_ssh_if_reconnected(sessions, &slot, connection_id, session, reconnected).await;
        match session.browse_client.list(path).await {
            Ok(entries) => Ok(entries),
            Err(err)
                if !reconnected
                    && session.browse_config.is_some()
                    && (!session.browse_client.is_connected()
                        || CommandError::from_anyhow(&err).code == ErrorCode::ConnectionLost) =>
            {
                session.reconnect_browse().await?;
                refresh_ssh_if_reconnected(sessions, &slot, connection_id, session, true).await;
                session.browse_client.list(path).await
            }
            Err(err) => Err(err),
        }
    })
    .await;
    connecting.finish(connection_id);
    let result = match outcome {
        BrowseOutcome::Completed(Ok(entries)) => {
            match crate::protocol::validate_listing(&entries) {
                Ok(()) => Ok(entries),
                Err(error) => Err(CommandError::from_anyhow(&error)),
            }
        }
        BrowseOutcome::Completed(Err(err)) => Err(CommandError::from_anyhow(&err)),
        BrowseOutcome::TimedOut => {
            disconnect_unresponsive_browse(session, timeout_ms).await;
            Err(CommandError::new(ErrorCode::TimedOut, BROWSE_TIMEOUT_MSG))
        }
        BrowseOutcome::Cancelled => {
            Err(finish_cancelled_browse(sessions, terminals, &mut guard, connection_id).await)
        }
    };
    drop(guard);
    sessions.remove_if_empty(connection_id, &slot);
    result
}

#[tauri::command]
pub async fn session_list(
    sessions: State<'_, Sessions>,
    connecting: State<'_, ConnectingClients>,
    terminals: State<'_, Terminals>,
    connection_id: String,
    remote_path: Option<String>,
) -> CommandResult<Vec<EntryInfo>> {
    list_in_session(
        &sessions,
        &connecting,
        &terminals,
        &connection_id,
        remote_path.as_deref(),
    )
    .await
}

/// Queries the exact UTC modification time of a single remote file (FTP `MDTM`,
/// SFTP `stat`, WebDAV `HEAD`/`PROPFIND`) for single-file conflict checks when
/// the directory listing only carried a coarse FTP `LIST` date.
#[tauri::command]
pub async fn session_file_mtime(
    sessions: State<'_, Sessions>,
    connecting: State<'_, ConnectingClients>,
    terminals: State<'_, Terminals>,
    connection_id: String,
    remote_path: String,
) -> CommandResult<Option<String>> {
    if let Err(error) = crate::protocol::validate_remote_path(&remote_path) {
        return Err(CommandError::from_anyhow(&error));
    }
    if !is_safe_path(&remote_path) {
        return Err(invalid_path());
    }
    let slot = sessions.lookup_slot(&connection_id);
    let mut guard = slot.lock().await;
    let Some(session) = guard.as_mut() else {
        return Err(CommandError::new(ErrorCode::ConnectionLost, NO_SESSION));
    };
    let timeout_ms = session.browse_timeout_ms;
    let token = connecting.start(&connection_id);
    let outcome = with_browse_timeout(timeout_ms, &token, async {
        let reconnected = session.ensure_browse_connected().await?;
        refresh_ssh_if_reconnected(&sessions, &slot, &connection_id, session, reconnected).await;
        Ok(session.browse_client.modified_time(&remote_path).await)
    })
    .await;
    connecting.finish(&connection_id);
    let result = match outcome {
        BrowseOutcome::Completed(Ok(mtime)) => Ok(mtime.map(|ts| ts.to_string())),
        BrowseOutcome::Completed(Err(err)) => Err(CommandError::from_anyhow(&err)),
        BrowseOutcome::TimedOut => {
            disconnect_unresponsive_browse(session, timeout_ms).await;
            Err(CommandError::new(ErrorCode::TimedOut, BROWSE_TIMEOUT_MSG))
        }
        BrowseOutcome::Cancelled => {
            Err(finish_cancelled_browse(&sessions, &terminals, &mut guard, &connection_id).await)
        }
    };
    drop(guard);
    sessions.remove_if_empty(&connection_id, &slot);
    result
}

macro_rules! run_unit_browse_operation {
    ($sessions:expr_2021, $connecting:expr_2021, $terminals:expr_2021, $connection_id:expr_2021, $method:ident $(, $argument:expr_2021)* $(,)?) => {{
        let slot = $sessions.lookup_slot(&$connection_id);
        let mut guard = slot.lock().await;
        let Some(session) = guard.as_mut() else {
            return Err(CommandError::new(ErrorCode::ConnectionLost, NO_SESSION));
        };
        let timeout_ms = session.browse_timeout_ms;
        let token = $connecting.start(&$connection_id);
        let outcome = with_browse_timeout(timeout_ms, &token, async {
            let reconnected = session.ensure_browse_connected().await?;
            refresh_ssh_if_reconnected(&$sessions, &slot, &$connection_id, session, reconnected)
                .await;
            session.browse_client.$method($($argument),*).await
        })
        .await;
        $connecting.finish(&$connection_id);
        let result = match outcome {
            BrowseOutcome::Completed(Ok(())) => Ok(()),
            BrowseOutcome::Completed(Err(err)) => Err(CommandError::from_anyhow(&err)),
            BrowseOutcome::TimedOut => {
                disconnect_unresponsive_browse(session, timeout_ms).await;
                Err(CommandError::new(ErrorCode::TimedOut, BROWSE_TIMEOUT_MSG))
            }
            BrowseOutcome::Cancelled => {
                Err(finish_cancelled_browse(&$sessions, &$terminals, &mut guard, &$connection_id).await)
            }
        };
        drop(guard);
        $sessions.remove_if_empty(&$connection_id, &slot);
        result
    }};
}

macro_rules! run_write_browse_operation {
    ($sessions:expr_2021, $connecting:expr_2021, $terminals:expr_2021, $connection_id:expr_2021, $remote_path:expr_2021, $method:ident $(, $argument:expr_2021)* $(,)?) => {{
        if !is_safe_path(&$remote_path) {
            return Err(invalid_path());
        }
        let _target = Reservation::acquire_remote(
            &$sessions,
            &$connection_id,
            &$remote_path,
            Access::Write,
        )
        .await
        .map_err(CommandError::from)?;
        run_unit_browse_operation!(
            $sessions,
            $connecting,
            $terminals,
            $connection_id,
            $method,
            &$remote_path
            $(, $argument)*
        )
    }};
}

fn invalid_path() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput, UNSAFE_PATH_MSG)
}

#[tauri::command]
pub async fn session_folder_stats(
    app: tauri::AppHandle,
    sessions: State<'_, Sessions>,
    request_id: String,
    connection_id: String,
    remote_path: String,
) -> CommandResult<crate::application::folder_stats::FolderStats> {
    crate::application::folder_stats::count_remote(
        &app,
        &sessions,
        &request_id,
        &connection_id,
        &remote_path,
    )
    .await
}

#[tauri::command]
pub fn session_cancel_folder_stats(request_id: String) {
    crate::application::folder_stats::cancel(&request_id);
}

#[tauri::command]
pub async fn session_mkdir(
    sessions: State<'_, Sessions>,
    connecting: State<'_, ConnectingClients>,
    terminals: State<'_, Terminals>,
    connection_id: String,
    remote_path: String,
) -> CommandResult<()> {
    run_write_browse_operation!(
        sessions,
        connecting,
        terminals,
        connection_id,
        remote_path,
        mkdir
    )
}

#[tauri::command]
pub async fn session_create_file(
    sessions: State<'_, Sessions>,
    connecting: State<'_, ConnectingClients>,
    terminals: State<'_, Terminals>,
    connection_id: String,
    remote_path: String,
) -> CommandResult<()> {
    run_write_browse_operation!(
        sessions,
        connecting,
        terminals,
        connection_id,
        remote_path,
        create_file
    )
}

#[tauri::command]
pub async fn session_delete(
    sessions: State<'_, Sessions>,
    connecting: State<'_, ConnectingClients>,
    terminals: State<'_, Terminals>,
    connection_id: String,
    remote_path: String,
    is_dir: bool,
) -> CommandResult<()> {
    run_write_browse_operation!(
        sessions,
        connecting,
        terminals,
        connection_id,
        remote_path,
        remove,
        is_dir
    )
}

/// Persists a stranded direct-rename set-aside record if the rename future is
/// dropped (e.g. IPC abort) between setting the target aside and moving the
/// source into its place.
struct DirectRenameGuard {
    server: String,
    old_path: String,
    active: bool,
}

impl Drop for DirectRenameGuard {
    fn drop(&mut self) {
        if self.active {
            crate::protocol::strand_direct_rename(&self.server, &self.old_path);
        }
    }
}

async fn rename_with_overwrite(
    sessions: &Sessions,
    connecting: &ConnectingClients,
    terminals: &Terminals,
    connection_id: &str,
    old_path: &str,
    new_path: &str,
) -> CommandResult<()> {
    let slot = sessions.lookup_slot(connection_id);
    let mut guard = slot.lock().await;
    let Some(session) = guard.as_mut() else {
        return Err(CommandError::new(ErrorCode::ConnectionLost, NO_SESSION));
    };
    let timeout_ms = session.browse_timeout_ms;
    let server = session.server.clone();
    let token = connecting.start(connection_id);
    let mut rename_guard = DirectRenameGuard {
        server: server.clone(),
        old_path: old_path.to_owned(),
        active: true,
    };
    let outcome = with_browse_timeout(timeout_ms, &token, async {
        if session.ensure_browse_connected().await?
            && let Some(handle) = session.browse_client.ssh_handle()
        {
            sessions.register_ssh_handle(connection_id, &slot, handle);
        }
        session.browse_client.rename(old_path, new_path).await
    })
    .await;
    connecting.finish(connection_id);
    let result = match outcome {
        BrowseOutcome::Completed(Ok(())) => {
            rename_guard.active = false;
            Ok(())
        }
        BrowseOutcome::Completed(Err(err)) => {
            rename_guard.active = false;
            if crate::protocol::strand_direct_rename(&server, old_path) {
                Err(CommandError::new(
                    ErrorCode::ReplaceInterrupted,
                    REPLACE_INTERRUPTED_MSG,
                ))
            } else {
                Err(CommandError::from_anyhow(&err))
            }
        }
        BrowseOutcome::TimedOut => {
            disconnect_unresponsive_browse(session, timeout_ms).await;
            rename_guard.active = false;
            if crate::protocol::strand_direct_rename(&server, old_path) {
                Err(CommandError::new(
                    ErrorCode::ReplaceInterrupted,
                    REPLACE_INTERRUPTED_MSG,
                ))
            } else {
                Err(CommandError::new(ErrorCode::TimedOut, BROWSE_TIMEOUT_MSG))
            }
        }
        BrowseOutcome::Cancelled => {
            if !sessions.is_shutting_down() {
                terminals.close_for_connection(connection_id);
                teardown_session(&mut guard, connection_id, Some(TEARDOWN_DEADLINE)).await;
            }
            rename_guard.active = false;
            if crate::protocol::strand_direct_rename(&server, old_path) {
                Err(CommandError::new(
                    ErrorCode::ReplaceInterrupted,
                    REPLACE_INTERRUPTED_MSG,
                ))
            } else {
                Err(CommandError::new(
                    ErrorCode::Cancelled,
                    "Operation cancelled",
                ))
            }
        }
    };
    drop(guard);
    sessions.remove_if_empty(connection_id, &slot);
    result
}

#[tauri::command]
pub async fn session_rename(
    sessions: State<'_, Sessions>,
    connecting: State<'_, ConnectingClients>,
    terminals: State<'_, Terminals>,
    connection_id: String,
    old_path: String,
    new_path: String,
    overwrite: Option<bool>,
) -> CommandResult<()> {
    if !is_safe_path(&old_path) || !is_safe_path(&new_path) {
        return Err(invalid_path());
    }
    if let Err(error) = crate::protocol::validate_remote_relationship(&old_path, &new_path) {
        return Err(CommandError::from_anyhow(&error));
    }
    let _leases = Reservation::acquire_remote_pair(
        &sessions,
        &connection_id,
        &old_path,
        &new_path,
        Access::Write,
    )
    .await
    .map_err(CommandError::from)?;
    // Only an explicit `true` may replace: a caller that omits the flag has
    // not resolved a conflict, so an existing target must survive.
    if overwrite == Some(true) {
        return rename_with_overwrite(
            &sessions,
            &connecting,
            &terminals,
            &connection_id,
            &old_path,
            &new_path,
        )
        .await;
    }
    run_unit_browse_operation!(
        sessions,
        connecting,
        terminals,
        connection_id,
        rename_no_replace,
        &old_path,
        &new_path
    )
}

#[tauri::command]
pub async fn session_chmod(
    sessions: State<'_, Sessions>,
    connecting: State<'_, ConnectingClients>,
    terminals: State<'_, Terminals>,
    connection_id: String,
    remote_path: String,
    mode: String,
) -> CommandResult<()> {
    let mode = match parse_permission_mode(&mode) {
        Some(mode) => mode,
        None => {
            return Err(CommandError::new(
                ErrorCode::InvalidInput,
                "Permission mode must be an octal value from 0000 to 7777",
            ));
        }
    };
    if !is_safe_path(&remote_path) {
        return Err(invalid_path());
    }
    run_unit_browse_operation!(
        sessions,
        connecting,
        terminals,
        connection_id,
        chmod,
        &remote_path,
        mode
    )
}

fn parse_permission_mode(value: &str) -> Option<u32> {
    let trimmed = value.trim();
    if !(3..=4).contains(&trimmed.len()) {
        return None;
    }
    u32::from_str_radix(trimmed, 8)
        .ok()
        .filter(|mode| *mode <= 0o7777)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{BackendResult, ProgressSink, ProtocolBackend};
    use crate::session::Session;
    use crate::transfer::transfer_pool::{PoolSize, TransferPool};
    use std::collections::HashMap;
    use std::path::Path;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncRead, AsyncWrite};

    struct RenameFixture {
        files: Mutex<HashMap<String, Vec<u8>>>,
        cut_after_set_aside: std::sync::atomic::AtomicBool,
        removed: Mutex<Vec<String>>,
    }

    struct RenameBackend {
        server: String,
        fixture: Arc<RenameFixture>,
    }

    #[async_trait::async_trait]
    impl ProtocolBackend for RenameBackend {
        async fn connect(
            &mut self,
            _: &crate::protocol::config::ConnectionConfig,
        ) -> BackendResult<()> {
            Ok(())
        }
        async fn disconnect(&mut self) -> BackendResult<()> {
            Ok(())
        }
        fn is_connected(&self) -> bool {
            true
        }
        fn server(&self) -> &str {
            &self.server
        }
        fn set_log_sink(
            &mut self,
            _: Option<
                Arc<dyn Fn(crate::protocol::LogText, crate::protocol::LogKind) + Send + Sync>,
            >,
        ) {
        }
        async fn list(&mut self, _: &str) -> BackendResult<Vec<EntryInfo>> {
            Ok(vec![])
        }
        async fn mkdir(&mut self, _: &str) -> BackendResult<()> {
            Ok(())
        }
        async fn create_file(&mut self, _: &str) -> BackendResult<()> {
            Ok(())
        }
        async fn remove(&mut self, path: &str, _: bool) -> BackendResult<()> {
            self.fixture.removed.lock().unwrap().push(path.to_owned());
            self.fixture.files.lock().unwrap().remove(path);
            Ok(())
        }
        async fn rename(&mut self, old_path: &str, new_path: &str) -> BackendResult<()> {
            crate::protocol::replace_by_setting_aside(self, old_path, new_path).await
        }
        async fn rename_no_replace(&mut self, old_path: &str, new_path: &str) -> BackendResult<()> {
            let cut = self
                .fixture
                .cut_after_set_aside
                .load(std::sync::atomic::Ordering::SeqCst);
            if cut && !new_path.ends_with(".old") {
                return Err(crate::protocol::fail(
                    ErrorCode::ConnectionLost,
                    "connection dropped mid-replace",
                ));
            }
            let mut files = self.fixture.files.lock().unwrap();
            if files.contains_key(new_path) {
                return Err(crate::protocol::fail(
                    ErrorCode::AlreadyExists,
                    "target already exists",
                ));
            }
            let Some(bytes) = files.remove(old_path) else {
                return Err(crate::protocol::fail(ErrorCode::NotFound, "source missing"));
            };
            files.insert(new_path.to_owned(), bytes);
            Ok(())
        }
        async fn known_size(&mut self, _: &str) -> Option<u64> {
            None
        }
        async fn upload(
            &mut self,
            _: &Path,
            _: &str,
            _: bool,
            _: ProgressSink,
        ) -> BackendResult<()> {
            unreachable!()
        }
        async fn download(
            &mut self,
            _: &str,
            _: &Path,
            _: bool,
            _: ProgressSink,
        ) -> BackendResult<()> {
            unreachable!()
        }
        async fn download_to_writer(
            &mut self,
            _: &str,
            _: &mut (dyn AsyncWrite + Unpin + Send),
        ) -> BackendResult<()> {
            unreachable!()
        }
        async fn upload_from_reader(
            &mut self,
            _: &mut (dyn AsyncRead + Unpin + Send),
            _: &str,
        ) -> BackendResult<()> {
            unreachable!()
        }
    }

    #[test]
    fn permission_mode_accepts_only_three_or_four_octal_digits() {
        assert_eq!(parse_permission_mode("644"), Some(0o644));
        assert_eq!(parse_permission_mode(" 0755 "), Some(0o755));
        assert_eq!(parse_permission_mode("88"), None);
        assert_eq!(parse_permission_mode("10000"), None);
    }

    #[tokio::test]
    async fn direct_rename_overwrite_failure_strands_and_reconnect_restores_without_deleting_source()
     {
        let server = format!("direct-rename-{}", uuid::Uuid::new_v4());
        let fixture = Arc::new(RenameFixture {
            files: Mutex::new(HashMap::from([
                ("/dir/source.txt".into(), b"user-source".to_vec()),
                ("/dir/target.txt".into(), b"previous-target".to_vec()),
            ])),
            cut_after_set_aside: std::sync::atomic::AtomicBool::new(true),
            removed: Mutex::new(Vec::new()),
        });
        let sessions = Sessions::default();
        let connecting = ConnectingClients::default();
        let pool = TransferPool::new(
            Arc::new(|| Box::pin(async { Err(anyhow::anyhow!("unused")) })),
            PoolSize::Fixed(1),
        );
        *sessions.slot_for("conn-1").lock().await = Some(Session {
            browse_client: Box::new(RenameBackend {
                server: server.clone(),
                fixture: fixture.clone(),
            }),
            server: server.clone(),
            origin_base: String::new(),
            transfer_pool: pool,
            browse_timeout_ms: 5_000,
            browse_config: None,
        });

        let error = rename_with_overwrite(
            &sessions,
            &connecting,
            &Terminals::default(),
            "conn-1",
            "/dir/source.txt",
            "/dir/target.txt",
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::ReplaceInterrupted);
        let stranded = crate::protocol::stranded_on(&server);
        assert_eq!(stranded.len(), 1);
        assert!(!stranded[0].delete_staging);

        // Next connection to the same server restores target.txt and leaves source.txt intact.
        fixture
            .cut_after_set_aside
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let mut reconnected = RenameBackend {
            server: server.clone(),
            fixture: fixture.clone(),
        };
        crate::transfer::upload_staging::put_back_stranded(&mut reconnected, &server).await;

        assert!(crate::protocol::stranded_on(&server).is_empty());
        assert!(fixture.removed.lock().unwrap().is_empty());
        let files = fixture.files.lock().unwrap();
        assert_eq!(
            files.get("/dir/target.txt").map(Vec::as_slice),
            Some(b"previous-target".as_slice())
        );
        assert_eq!(
            files.get("/dir/source.txt").map(Vec::as_slice),
            Some(b"user-source".as_slice())
        );
    }
}
