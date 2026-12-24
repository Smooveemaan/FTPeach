use crate::local_fs::open_with::OpenWithSession;
use crate::local_fs::open_with::OpenWithWatchers;
use crate::runtime::app_log;
use crate::runtime::tray;
use crate::runtime::window_bounds::{self, BoundsPersister, WindowSnapshot};
use crate::security::vault::Vault;
use crate::session::{self, ConnectingClients, Sessions};
use crate::store::Store;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewWindow};

const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
/// How long the window has to show that it is asking about a quit before the
/// backend decides it cannot answer and quits anyway.
const QUIT_PROMPT_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the renderer gets to store what it still holds before the app goes
/// away for good. Tabs are the slowest writer at a 400 ms debounce plus a disk
/// write, so this is generous on purpose: what is not saved here is lost.
const SHUTDOWN_FLUSH_TIMEOUT: Duration = Duration::from_secs(3);
/// Safety net after `app.exit(0)`: if tao/WebView2 fails to unwind the process,
/// terminate cleanly instead of leaving a hidden zombie holding single-instance.
const EXIT_WATCHDOG_TIMEOUT: Duration = Duration::from_secs(3);

/// Makes application shutdown a single, coordinated operation. Window close
/// events can arrive more than once while cleanup is running; only the first
/// one is allowed to start it.
#[derive(Default)]
pub struct ShutdownCoordinator {
    started: AtomicBool,
    pending_flush: Mutex<Option<(String, tokio::sync::oneshot::Sender<bool>)>>,
}

impl ShutdownCoordinator {
    fn request_flush(&self) -> (String, tokio::sync::oneshot::Receiver<bool>) {
        let request_id = uuid::Uuid::new_v4().to_string();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        *self.pending_flush.lock().unwrap() = Some((request_id.clone(), sender));
        (request_id, receiver)
    }

    /// Only the current main-window handshake can complete the pending drain.
    pub fn state_flushed(&self, request_id: &str, ok: bool) -> bool {
        let mut pending = self.pending_flush.lock().unwrap();
        if pending.as_ref().is_none_or(|(id, _)| id != request_id) {
            return false;
        }
        if let Some((_, sender)) = pending.take() {
            let _ = sender.send(ok);
        }
        true
    }

    pub fn begin(&self) -> bool {
        self.started
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    /// Whether application shutdown has already begun.
    pub fn is_started(&self) -> bool {
        self.started.load(Ordering::Acquire)
    }
}

/// Whether a second-instance activation may restore the main window.
/// Blocked once shutdown has begun so a hidden dying window is never resurfaced.
pub(crate) fn begin_shutdown<R: Runtime>(app: &AppHandle<R>) -> bool {
    if !app.state::<ShutdownCoordinator>().begin() {
        return false;
    }
    if let Some(tray) = app.try_state::<tray::TrayState>() {
        tray.mark_shutting_down();
    }
    if let Some(reveal) = app.try_state::<window_bounds::StartupReveal>() {
        reveal.mark_revealed();
    }
    true
}

pub fn allow_single_instance_restore<R: Runtime>(app: &AppHandle<R>) -> bool {
    !app.state::<ShutdownCoordinator>().is_started()
}

/// What a request to quit does.
#[derive(Debug, PartialEq, Eq)]
pub enum QuitRoute {
    Now,
    /// Ask the window first: stop the transfers, wait for them, or stay.
    Ask,
}

/// Running or paused transfers and unsynced edits all need a decision before exit.
pub fn quit_route(
    active_transfers: u32,
    paused_transfers: u32,
    unsynced_edits: usize,
) -> QuitRoute {
    if active_transfers > 0 || paused_transfers > 0 || unsynced_edits > 0 {
        QuitRoute::Ask
    } else {
        QuitRoute::Now
    }
}

/// What a close request means for the window and application.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum CloseAction {
    /// Window is hidden to tray (or hidden with tray menu bar icon).
    HideToTray,
    /// Window is hidden without quitting (standard macOS behavior).
    HideWindow,
    /// Prompt user before quitting because of running/paused transfers or unsynced edits.
    AskQuit,
    /// Shut down the application.
    Shutdown,
}

/// Decides what closing the window should do.
///
/// On macOS, closing the window hides it without terminating the process: the app
/// remains alive in the Dock, and background transfers continue uninterrupted.
/// On Windows and Linux, closing the window without `closeToTray` initiates application
/// shutdown, prompting the user if transfers or edits are in flight.
pub fn close_action(
    is_macos: bool,
    close_to_tray: bool,
    active_transfers: u32,
    paused_transfers: u32,
    unsynced_edits: usize,
) -> CloseAction {
    if is_macos {
        CloseAction::HideWindow
    } else if close_to_tray {
        CloseAction::HideToTray
    } else if quit_route(active_transfers, paused_transfers, unsynced_edits) == QuitRoute::Ask {
        CloseAction::AskQuit
    } else {
        CloseAction::Shutdown
    }
}

/// Evaluates the close decision purely from in-memory runtime state so the
/// window responds immediately without waiting on disk I/O or renderer IPC.
fn resolve_close_action<R: Runtime>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
    is_macos: bool,
) -> CloseAction {
    let close_to_tray = app.state::<tray::TrayState>().close_to_tray();
    let active = app.state::<tray::TrayState>().active_transfers();
    let paused = app.state::<tray::TrayState>().paused_transfers();
    let unsynced = app.state::<OpenWithWatchers>().unsynced_count();
    let action = close_action(is_macos, close_to_tray, active, paused, unsynced);
    let win_state = window_bounds::describe_window_state(window);
    let msg = format!(
        "close: action={action:?}; closeToTray={close_to_tray}; active={active}; paused={paused}; unsynced={unsynced}; window=[{win_state}]"
    );
    log::info!("{msg}");
    app_log::record_event("lifecycle", &msg);
    action
}

/// Spawns a detached OS watchdog thread that forces process termination if the
/// GUI event loop fails to exit after `app.exit(0)`.
pub(crate) fn spawn_exit_watchdog() {
    let _ = std::thread::Builder::new()
        .name("exit-watchdog".into())
        .spawn(|| {
            std::thread::sleep(EXIT_WATCHDOG_TIMEOUT);
            log::warn!(
                "shutdown: process still alive {}ms after app.exit(0); forcing exit",
                EXIT_WATCHDOG_TIMEOUT.as_millis()
            );
            std::process::exit(0);
        });
}

/// What a close request means.
///
/// With `closeToTray` on, closing the window hides it to the tray immediately
/// without flushing renderer state; otherwise it shuts the application down
/// (or hides the window on macOS), asking first while transfers or unsynced
/// edits are in flight.
pub async fn on_close_requested(app: AppHandle, window: WebviewWindow) {
    if app.state::<ShutdownCoordinator>().is_started() {
        return;
    }
    let action = resolve_close_action(&app, &window, cfg!(target_os = "macos"));
    match action {
        CloseAction::HideToTray => {
            tray::hide_to_tray(window);
        }
        CloseAction::HideWindow => {
            let _ = window.hide();
            crate::runtime::confirmation_window::close_all(&app);
            crate::runtime::vault_auto_lock::enforce_now(&app);
        }
        CloseAction::AskQuit => {
            ask_window(&app);
        }
        CloseAction::Shutdown => {
            if begin_shutdown(&app) {
                run(app.clone(), window).await;
            }
        }
    }
}

/// Quitting from outside the window, such as from the tray icon's menu. With
/// transfers running the window comes back to ask.
pub fn quit(app: &AppHandle) {
    if app.state::<ShutdownCoordinator>().is_started() {
        return;
    }
    if quit_route(
        tray::active_transfers(app),
        tray::paused_transfers(app),
        app.state::<OpenWithWatchers>().unsynced_count(),
    ) == QuitRoute::Ask
    {
        tray::restore(app);
        ask_window(app);
        return;
    }
    quit_now(app);
}

/// Installing a downloaded update from the tray icon's menu. With transfers or
/// edits in flight the window comes back to confirm using the same quit dialog.
// coverage: os-wrapper (dispatches tray install-update through Tauri AppHandle)
pub fn install_update(app: &AppHandle) {
    if app.state::<ShutdownCoordinator>().is_started() {
        return;
    }
    let unsynced = app.state::<OpenWithWatchers>().unsynced_count();
    if quit_route(
        tray::active_transfers(app),
        tray::paused_transfers(app),
        unsynced,
    ) == QuitRoute::Ask
    {
        tray::restore(app);
    }
    tray::ask_to_install_update(app, unsynced);
}

/// Quits without asking about transfers: nothing is running, or the window
/// already asked.
pub fn quit_now(app: &AppHandle) {
    log::debug!("shutdown: immediate quit requested");
    app_log::record_event("lifecycle", "shutdown: immediate quit requested");
    match app.get_webview_window("main") {
        Some(window) => {
            if begin_shutdown(app) {
                tauri::async_runtime::spawn(run(app.clone(), window));
            }
        }
        None => {
            app.exit(0);
            spawn_exit_watchdog();
        }
    }
}

// coverage: os-wrapper (emits quit prompt through Tauri AppHandle and spawns timeout)
fn ask_window(app: &AppHandle) {
    let already_open = tray::quit_prompt_open(app);
    let generation = tray::model_generation(app);
    // Always notify the renderer even if a prompt is already open (e.g. for an
    // update install or with an older unsynced-edits count) so quit takes over.
    tray::ask_to_quit(app, app.state::<OpenWithWatchers>().unsynced_count());
    if already_open {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(QUIT_PROMPT_TIMEOUT).await;
        // A window that opens the question sends a model saying so. Hearing
        // nothing at all means it cannot answer, and quitting must not become
        // impossible because of that.
        if tray::model_generation(&app) == generation {
            log::warn!("the window did not answer a quit request in time; quitting");
            quit_now(&app);
        }
    });
}

async fn run_before_exit<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
) -> (bool, bool, u128) {
    log::debug!("shutdown: starting cleanup");
    if let Some(persister) = app.try_state::<BoundsPersister>() {
        persister.cancel();
    }
    let snapshot = window_bounds::capture_window_snapshot(&window);
    let _ = window.hide();
    wind_down_detailed(app, window, Some(snapshot)).await
}

pub async fn run(app: AppHandle, window: WebviewWindow) {
    let (state_saved, completed, elapsed_ms) = run_before_exit(app.clone(), window).await;
    let msg = format!(
        "shutdown: finished; completed={completed}; state_saved={state_saved}; elapsed_ms={elapsed_ms}; requesting exit"
    );
    log::info!("{msg}");
    app_log::record_event("lifecycle", &msg);
    app.exit(0);
    spawn_exit_watchdog();
    log::debug!("shutdown: event-loop exit queued");
}

/// Everything `run` does short of exiting: connections closed, window bounds
/// saved, temporary copies removed (edited ones kept for recovery) and the
/// vault locked. Installing an update needs the same tidy state before it
/// hands over to the installer.
#[cfg(any(unix, feature = "smoke-test"))]
pub async fn wind_down<R: Runtime>(app: AppHandle<R>, window: WebviewWindow<R>) -> bool {
    let (state_saved, completed, elapsed_ms) = wind_down_detailed(app, window, None).await;
    log::info!(
        "shutdown: wind_down finished; completed={completed}; state_saved={state_saved}; elapsed_ms={elapsed_ms}"
    );
    state_saved
}

#[cfg(not(unix))]
pub(crate) async fn wind_down_with_snapshot<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    snapshot: WindowSnapshot,
) -> bool {
    let (state_saved, completed, elapsed_ms) =
        wind_down_detailed(app, window, Some(snapshot)).await;
    log::info!(
        "shutdown: wind_down finished; completed={completed}; state_saved={state_saved}; elapsed_ms={elapsed_ms}"
    );
    state_saved
}

async fn wind_down_detailed<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    pre_hide_snapshot: Option<WindowSnapshot>,
) -> (bool, bool, u128) {
    let started = Instant::now();
    // Ensure tray::restore and hide_to_tray are blocked before any await,
    // including for updater/smoke wind_down entrypoints.
    if let Some(tray) = app.try_state::<tray::TrayState>() {
        tray.mark_shutting_down();
    }
    if let Some(reveal) = app.try_state::<window_bounds::StartupReveal>() {
        reveal.mark_revealed();
    }
    let store = app.state::<Store>().inner().clone();
    let persister = app
        .try_state::<BoundsPersister>()
        .map(|state| state.inner().clone())
        .unwrap_or_else(|| BoundsPersister::new(store));
    persister.cancel();
    log::debug!("shutdown: flushing renderer state");
    let state_saved = flush_renderer(&app, SHUTDOWN_FLUSH_TIMEOUT).await;
    log::debug!("shutdown: renderer state flushed; saved={state_saved}");
    let connecting = app.state::<ConnectingClients>().inner().clone();
    let sessions = app.state::<Sessions>().inner().clone();
    let terminals = app
        .try_state::<crate::terminal::Terminals>()
        .map(|state| state.inner().clone());
    let watchers = app.state::<OpenWithWatchers>().inner().clone();
    let open_with_dir = app.state::<OpenWithSession>().dir.clone();
    let recovery_root = crate::local_fs::edit_recovery::root(&app);
    let vault = app.state::<Vault>().inner().clone();
    // These are synchronous signals, so issue them before spending any of the
    // timeout waiting for locks or network disconnects.
    log::debug!("shutdown: canceling connections");
    sessions.begin_shutdown();
    connecting.cancel_all();
    let slots = sessions.all_slots();
    let slot_ids: Vec<String> = slots.iter().map(|(id, _)| id.clone()).collect();
    if let Some(terminals) = terminals {
        log::debug!("shutdown: closing terminals");
        terminals.close_all();
    }
    log::debug!("shutdown: stopping file watchers");
    watchers.stop_all();
    log::debug!("shutdown: file watchers stopped");

    let persist_done = Arc::new(AtomicBool::new(false));
    let disconnect_done = Arc::new(AtomicBool::new(false));
    let open_with_done = Arc::new(AtomicBool::new(false));
    let vault_done = Arc::new(AtomicBool::new(false));

    let persist_flag = persist_done.clone();
    let disconnect_flag = disconnect_done.clone();
    let open_with_flag = open_with_done.clone();
    let vault_flag = vault_done.clone();

    let cleanup = async move {
        let persist = async {
            log::debug!("shutdown: saving window bounds");
            if let Some(snapshot) = pre_hide_snapshot {
                persister.persist_snapshot(snapshot).await;
            } else {
                persister.persist_now(&window).await;
            }
            persist_flag.store(true, Ordering::Release);
            log::debug!("shutdown: window bounds save finished");
        };
        let disconnect = async {
            log::debug!("shutdown: disconnecting sessions");
            let mut tasks = tokio::task::JoinSet::new();
            for (connection_id, slot) in slots {
                tasks.spawn(async move {
                    let mut guard = slot.lock().await;
                    session::teardown_session_for_shutdown(&mut guard, &connection_id).await;
                });
            }
            while tasks.join_next().await.is_some() {}
            disconnect_flag.store(true, Ordering::Release);
            log::debug!("shutdown: session disconnect finished");
        };
        // Copies with edits nobody uploaded move to the recovery folder; only
        // the rest is deleted. Cut short by the deadline, the next start
        // collects the session the same way.
        let end_open_with = async {
            log::debug!("shutdown: collecting edited files for recovery");
            if let Some(root) = recovery_root {
                let collected = tokio::task::spawn_blocking(move || {
                    crate::local_fs::edit_recovery::collect(&open_with_dir, &root)
                })
                .await;
                if let Ok(Err(error)) = collected {
                    log::warn!("kept the open-with session for recovery: {error}");
                }
            }
            open_with_flag.store(true, Ordering::Release);
            log::debug!("shutdown: edited-file recovery finished");
        };
        let lock_vault = async {
            log::debug!("shutdown: locking vault");
            vault.lock().await;
            vault_flag.store(true, Ordering::Release);
            log::debug!("shutdown: vault locked");
        };

        tokio::join!(persist, disconnect, end_open_with, lock_vault);
    };

    // A stuck network operation or locked temp file must never make the app
    // impossible to close. Dropping cleanup after the deadline is deliberate.
    let cleanup_finished = tokio::time::timeout(SHUTDOWN_TIMEOUT, cleanup)
        .await
        .is_ok();
    if !cleanup_finished {
        // Any session whose slot lock was still held when SHUTDOWN_TIMEOUT fired
        // never reached teardown's StagingRelease guard; persist its active
        // set-aside replacements so the next connection restores the originals.
        for connection_id in &slot_ids {
            crate::transfer::upload_staging::retain_for_connection(connection_id);
        }
        let mut unfinished = Vec::new();
        if !persist_done.load(Ordering::Acquire) {
            unfinished.push("persist_bounds");
        }
        if !disconnect_done.load(Ordering::Acquire) {
            unfinished.push("disconnect_sessions");
        }
        if !open_with_done.load(Ordering::Acquire) {
            unfinished.push("open_with_recovery");
        }
        if !vault_done.load(Ordering::Acquire) {
            unfinished.push("lock_vault");
        }
        let msg = format!(
            "shutdown: cleanup timed out after {}ms; unfinished=[{}]",
            SHUTDOWN_TIMEOUT.as_millis(),
            unfinished.join(", ")
        );
        log::warn!("{msg}");
        app_log::record_event("lifecycle", &msg);
        app_log::dump_flight_recorder("shutdown-timeout");
    } else {
        log::debug!("shutdown: cleanup finished; completed=true");
    }
    if let Some(emitter) = app.try_state::<crate::runtime::log_emitter::LogEmitter>() {
        log::debug!("shutdown: flushing protocol log");
        emitter.flush().await;
        log::debug!("shutdown: protocol log flush finished");
    }
    (state_saved, cleanup_finished, started.elapsed().as_millis())
}

async fn flush_renderer<R: Runtime>(app: &AppHandle<R>, deadline: Duration) -> bool {
    let coordinator = app.state::<ShutdownCoordinator>();
    let (request_id, receiver) = coordinator.request_flush();
    log::debug!("renderer flush: requesting {request_id}; deadline={deadline:?}");
    let emitted = app.emit_to(
        "main",
        "app:flush-state",
        serde_json::json!({"requestId": request_id}),
    );
    let saved = match emitted {
        Ok(()) => wait_for_flush(receiver, deadline).await,
        Err(error) => {
            log::warn!("could not request renderer state flush: {error}");
            false
        }
    };
    coordinator.state_flushed(&request_id, false);
    log::debug!("renderer flush: finished {request_id}; saved={saved}");
    saved
}

async fn wait_for_flush(
    receiver: tokio::sync::oneshot::Receiver<bool>,
    deadline: Duration,
) -> bool {
    match tokio::time::timeout(deadline, receiver).await {
        Ok(Ok(true)) => true,
        Ok(Ok(false)) => {
            log::warn!("renderer reported a failed state flush");
            false
        }
        Ok(Err(error)) => {
            log::warn!("renderer state flush acknowledgement was dropped: {error}");
            false
        }
        Err(_) => {
            let msg = format!("renderer state flush acknowledgement timed out after {deadline:?}");
            log::warn!("{msg}");
            app_log::record_event("lifecycle", &msg);
            app_log::dump_flight_recorder("flush-renderer-timeout");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn setup_mock_app(
        dir: &std::path::Path,
        bounds_debounce: Duration,
    ) -> (
        tauri::App<tauri::test::MockRuntime>,
        tauri::WebviewWindow<tauri::test::MockRuntime>,
    ) {
        let app = tauri::test::mock_app();
        let store = Store::new_at(dir.join("store"));
        let session = crate::local_fs::open_with::OpenWithSession {
            dir: dir.join("session"),
        };
        app.manage(ShutdownCoordinator::default());
        app.manage(ConnectingClients::default());
        app.manage(Sessions::default());
        app.manage(crate::terminal::Terminals::default());
        app.manage(OpenWithWatchers::new(session.dir.clone()));
        app.manage(session);
        app.manage(tray::TrayState::default());
        app.manage(BoundsPersister::with_debounce(
            store.clone(),
            bounds_debounce,
        ));
        app.manage(store);
        app.manage(Vault::new(dir.join("store")));
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        (app, window)
    }

    #[test]
    fn quitting_asks_for_transfers_or_unsynced_edits() {
        assert_eq!(quit_route(0, 0, 0), QuitRoute::Now);
        assert_eq!(quit_route(1, 0, 0), QuitRoute::Ask);
        assert_eq!(quit_route(u32::MAX, 0, 0), QuitRoute::Ask);
        assert_eq!(quit_route(0, 1, 0), QuitRoute::Ask);
        assert_eq!(quit_route(0, 0, 1), QuitRoute::Ask);
    }

    #[test]
    fn close_action_respects_platform_and_preferences() {
        // On Windows/Linux with closeToTray enabled, closing hides to tray
        assert_eq!(close_action(false, true, 0, 0, 0), CloseAction::HideToTray);
        assert_eq!(close_action(false, true, 5, 1, 2), CloseAction::HideToTray);

        // On macOS, closing always hides the window without quitting, prompting, or toggling the menu bar icon
        assert_eq!(close_action(true, true, 0, 0, 0), CloseAction::HideWindow);
        assert_eq!(close_action(true, true, 5, 1, 2), CloseAction::HideWindow);
        assert_eq!(close_action(true, false, 0, 0, 0), CloseAction::HideWindow);
        assert_eq!(close_action(true, false, 5, 1, 2), CloseAction::HideWindow);

        // On Windows/Linux without closeToTray, closing shuts down or asks if busy
        assert_eq!(close_action(false, false, 0, 0, 0), CloseAction::Shutdown);
        assert_eq!(close_action(false, false, 1, 0, 0), CloseAction::AskQuit);
        assert_eq!(close_action(false, false, 0, 1, 0), CloseAction::AskQuit);
        assert_eq!(close_action(false, false, 0, 0, 1), CloseAction::AskQuit);
    }

    #[test]
    fn shutdown_can_only_begin_once() {
        let coordinator = ShutdownCoordinator::default();
        assert!(!coordinator.is_started());
        assert!(coordinator.begin());
        assert!(coordinator.is_started());
        assert!(!coordinator.begin());
    }

    #[tokio::test]
    async fn only_the_current_flush_request_can_acknowledge_shutdown() {
        let coordinator = ShutdownCoordinator::default();
        let (old, old_reply) = coordinator.request_flush();
        let (current, reply) = coordinator.request_flush();
        assert!(!coordinator.state_flushed(&old, true));
        assert!(old_reply.await.is_err());
        assert!(coordinator.state_flushed(&current, false));
        assert!(!reply.await.unwrap());
        assert!(!coordinator.state_flushed(&current, true));
    }

    /// Winding down flushes the renderer exactly once, cancels any pending
    /// debounced resize write, and saves settings, tabs and window bounds.
    #[tokio::test]
    async fn shutdown_flushes_once_cancels_pending_bounds_debounce_and_saves_state() {
        use tauri::Listener;
        let dir = std::env::temp_dir().join(format!("ftpeach-wind-down-{}", uuid::Uuid::new_v4()));
        let (app, window) = setup_mock_app(&dir, Duration::from_millis(80));
        let flush_count = Arc::new(AtomicUsize::new(0));
        let flush_count_listener = flush_count.clone();
        let handle = app.handle().clone();
        app.listen_any("app:flush-state", move |event| {
            flush_count_listener.fetch_add(1, Ordering::SeqCst);
            let request: serde_json::Value = serde_json::from_str(event.payload()).unwrap();
            let id = request["requestId"].as_str().unwrap().to_owned();
            let app = handle.clone();
            tauri::async_runtime::spawn(async move {
                let store = app.state::<Store>().inner().clone();
                store
                    .set_settings(
                        serde_json::from_value(serde_json::json!({ "theme": "light" })).unwrap(),
                    )
                    .await
                    .unwrap();
                store
                    .set_tabs(serde_json::json!({
                        "activeTabId": "tab-1",
                        "tabs": [{ "id": "tab-1", "name": "Saved on exit" }]
                    }))
                    .await
                    .unwrap();
                app.state::<ShutdownCoordinator>().state_flushed(&id, true);
            });
        });

        // Simulate a resize less than 400 ms before clicking Close.
        let scheduled_handle = app.state::<BoundsPersister>().schedule(window.clone());
        assert_eq!(
            resolve_close_action(app.handle(), &window, false),
            CloseAction::Shutdown
        );
        assert!(app.state::<ShutdownCoordinator>().begin());
        let (state_saved, completed, _) = run_before_exit(app.handle().clone(), window).await;
        assert!(state_saved);
        assert!(completed);
        assert_eq!(flush_count.load(Ordering::SeqCst), 1);

        // Wait for the cancelled debounce task to exit and verify it did not clobber anything.
        scheduled_handle.await.unwrap();
        let settings = app.state::<Store>().get_settings().await;
        assert_eq!(settings.get("theme"), Some(&serde_json::json!("light")));
        assert!(settings.contains_key("windowMaximized"));
        let tabs = app.state::<Store>().get_tabs().await;
        assert_eq!(tabs["activeTabId"], serde_json::json!("tab-1"));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Hiding to tray must not emit `app:flush-state`, preserving `tabs.json`
    /// even when `saveSessionOnExit` is false.
    #[tokio::test]
    async fn hide_to_tray_skips_renderer_flush_and_preserves_tabs_file() {
        use tauri::Listener;
        let dir = std::env::temp_dir().join(format!("ftpeach-tray-close-{}", uuid::Uuid::new_v4()));
        let (app, window) = setup_mock_app(&dir, Duration::from_millis(80));
        let store = app.state::<Store>().inner().clone();
        store
            .set_tabs(serde_json::json!({
                "activeTabId": "t1",
                "tabs": [{ "id": "t1", "name": "Keep me" }]
            }))
            .await
            .unwrap();
        app.state::<tray::TrayState>().apply_settings(
            &serde_json::from_value(serde_json::json!({
                "closeToTray": true,
                "saveSessionOnExit": false
            }))
            .unwrap(),
        );
        let flush_count = Arc::new(AtomicUsize::new(0));
        let flush_count_listener = flush_count.clone();
        let store_for_listener = store.clone();
        app.listen_any("app:flush-state", move |_event| {
            flush_count_listener.fetch_add(1, Ordering::SeqCst);
            let store = store_for_listener.clone();
            tauri::async_runtime::spawn(async move {
                let _ = store.clear_tabs().await;
            });
        });

        assert_eq!(
            resolve_close_action(app.handle(), &window, false),
            CloseAction::HideToTray
        );
        assert_eq!(flush_count.load(Ordering::SeqCst), 0);
        assert!(!app.state::<ShutdownCoordinator>().is_started());
        let tabs = store.get_tabs().await;
        assert_eq!(tabs["tabs"][0]["name"], serde_json::json!("Keep me"));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Once shutdown begins, a second-instance activation must not restore the
    /// hidden dying window during `wind_down`.
    #[tokio::test]
    async fn single_instance_restore_is_blocked_while_shutdown_is_active() {
        use tauri::Listener;
        let dir =
            std::env::temp_dir().join(format!("ftpeach-single-inst-{}", uuid::Uuid::new_v4()));
        let (app, window) = setup_mock_app(&dir, Duration::from_millis(80));
        assert!(allow_single_instance_restore(app.handle()));

        let saw_blocked_during_wind_down = Arc::new(AtomicBool::new(false));
        let flag = saw_blocked_during_wind_down.clone();
        let handle = app.handle().clone();
        app.listen_any("app:flush-state", move |event| {
            flag.store(!allow_single_instance_restore(&handle), Ordering::SeqCst);
            let request: serde_json::Value = serde_json::from_str(event.payload()).unwrap();
            let id = request["requestId"].as_str().unwrap();
            handle
                .state::<ShutdownCoordinator>()
                .state_flushed(id, true);
        });

        assert!(app.state::<ShutdownCoordinator>().begin());
        assert!(!allow_single_instance_restore(app.handle()));
        let (state_saved, _, _) = run_before_exit(app.handle().clone(), window).await;
        assert!(state_saved);
        assert!(saw_blocked_during_wind_down.load(Ordering::SeqCst));
        assert!(!allow_single_instance_restore(app.handle()));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Active transfers (local or remote) or unsynced OpenWith edits ask before
    /// quitting instead of starting shutdown.
    #[tokio::test]
    async fn close_asks_to_quit_when_transfers_or_unsynced_open_with_edits_exist() {
        let dir = std::env::temp_dir().join(format!("ftpeach-ask-quit-{}", uuid::Uuid::new_v4()));
        let (app, window) = setup_mock_app(&dir, Duration::from_millis(80));

        // 1. Active transfer reported through TrayState (covers local copies, recursive scan, drag-out, remote).
        app.state::<tray::TrayState>()
            .set_active_transfers_for_test(1);
        assert_eq!(
            resolve_close_action(app.handle(), &window, false),
            CloseAction::AskQuit
        );
        app.state::<tray::TrayState>()
            .set_active_transfers_for_test(0);
        assert_eq!(
            resolve_close_action(app.handle(), &window, false),
            CloseAction::Shutdown
        );

        // 1b. Paused transfer reported through TrayState also asks before quitting.
        app.state::<tray::TrayState>()
            .set_paused_transfers_for_test(2);
        assert_eq!(
            resolve_close_action(app.handle(), &window, false),
            CloseAction::AskQuit
        );
        app.state::<tray::TrayState>()
            .set_paused_transfers_for_test(0);
        assert_eq!(
            resolve_close_action(app.handle(), &window, false),
            CloseAction::Shutdown
        );

        // 2. Unsynced OpenWith edit.
        let edit_dir = app.state::<OpenWithSession>().dir.join("doc");
        std::fs::create_dir_all(&edit_dir).unwrap();
        let file = edit_dir.join("notes.txt");
        std::fs::write(&file, b"before").unwrap();
        app.state::<OpenWithWatchers>().register(
            "conn-1",
            std::fs::canonicalize(&file).unwrap(),
            "/notes.txt".into(),
        );
        std::fs::write(&file, b"modified locally").unwrap();
        assert_eq!(app.state::<OpenWithWatchers>().unsynced_count(), 1);
        assert_eq!(
            resolve_close_action(app.handle(), &window, false),
            CloseAction::AskQuit
        );
        app.state::<OpenWithWatchers>().stop_all();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn an_unresponsive_renderer_does_not_prevent_shutdown() {
        let (_sender, receiver) = tokio::sync::oneshot::channel();
        assert!(!wait_for_flush(receiver, Duration::from_millis(10)).await);
        let (sender, receiver) = tokio::sync::oneshot::channel();
        sender.send(true).unwrap();
        assert!(wait_for_flush(receiver, Duration::from_millis(10)).await);
        let (sender, receiver) = tokio::sync::oneshot::channel();
        sender.send(false).unwrap();
        assert!(!wait_for_flush(receiver, Duration::from_millis(10)).await);
        let (sender, receiver) = tokio::sync::oneshot::channel();
        drop(sender);
        assert!(!wait_for_flush(receiver, Duration::from_millis(10)).await);
    }
    #[derive(Default)]
    struct MockBehavior {
        list_started: Option<Arc<tokio::sync::Notify>>,
        hang_list: bool,
        hang_disconnect: bool,
        hang_remove: bool,
        rename_delay: Option<Duration>,
        hang_rename: bool,
    }

    struct ShutdownMockBackend {
        server: String,
        files: Arc<Mutex<std::collections::HashMap<String, Vec<u8>>>>,
        removed: Arc<Mutex<Vec<String>>>,
        behavior: MockBehavior,
    }

    #[async_trait::async_trait]
    impl crate::protocol::ProtocolBackend for ShutdownMockBackend {
        fn server(&self) -> &str {
            &self.server
        }
        fn is_connected(&self) -> bool {
            true
        }
        fn set_log_sink(
            &mut self,
            _: Option<
                Arc<dyn Fn(crate::protocol::LogText, crate::protocol::LogKind) + Send + Sync>,
            >,
        ) {
        }
        async fn disconnect(&mut self) -> crate::protocol::BackendResult<()> {
            if self.behavior.hang_disconnect {
                std::future::pending::<()>().await;
            }
            Ok(())
        }
        async fn list(
            &mut self,
            _: &str,
        ) -> crate::protocol::BackendResult<Vec<crate::protocol::EntryInfo>> {
            if let Some(notify) = &self.behavior.list_started {
                notify.notify_waiters();
            }
            if self.behavior.hang_list {
                std::future::pending::<()>().await;
            }
            Ok(vec![])
        }
        async fn remove(&mut self, path: &str, _: bool) -> crate::protocol::BackendResult<()> {
            self.removed.lock().unwrap().push(path.to_owned());
            if self.behavior.hang_remove {
                std::future::pending::<()>().await;
            }
            self.files.lock().unwrap().remove(path);
            Ok(())
        }
        async fn rename_no_replace(
            &mut self,
            old_path: &str,
            new_path: &str,
        ) -> crate::protocol::BackendResult<()> {
            if self.behavior.hang_rename {
                std::future::pending::<()>().await;
            }
            if let Some(delay) = self.behavior.rename_delay {
                tokio::time::sleep(delay).await;
            }
            let mut files = self.files.lock().unwrap();
            if files.contains_key(new_path) {
                return Err(crate::protocol::fail(
                    crate::ipc::ErrorCode::AlreadyExists,
                    "target exists",
                ));
            }
            let Some(bytes) = files.remove(old_path) else {
                return Err(crate::protocol::fail(
                    crate::ipc::ErrorCode::NotFound,
                    "source missing",
                ));
            };
            files.insert(new_path.to_owned(), bytes);
            Ok(())
        }
        async fn connect(
            &mut self,
            _: &crate::protocol::config::ConnectionConfig,
        ) -> crate::protocol::BackendResult<()> {
            unimplemented!()
        }
        async fn mkdir(&mut self, _: &str) -> crate::protocol::BackendResult<()> {
            unimplemented!()
        }
        async fn create_file(&mut self, _: &str) -> crate::protocol::BackendResult<()> {
            unimplemented!()
        }
        async fn rename(&mut self, _: &str, _: &str) -> crate::protocol::BackendResult<()> {
            unimplemented!()
        }
        async fn known_size(&mut self, _: &str) -> Option<u64> {
            None
        }
        async fn upload(
            &mut self,
            _: &std::path::Path,
            _: &str,
            _: bool,
            _: crate::protocol::ProgressSink,
        ) -> crate::protocol::BackendResult<()> {
            unimplemented!()
        }
        async fn download(
            &mut self,
            _: &str,
            _: &std::path::Path,
            _: bool,
            _: crate::protocol::ProgressSink,
        ) -> crate::protocol::BackendResult<()> {
            unimplemented!()
        }
        async fn download_to_writer(
            &mut self,
            _: &str,
            _: &mut (dyn tokio::io::AsyncWrite + Unpin + Send),
        ) -> crate::protocol::BackendResult<()> {
            unimplemented!()
        }
        async fn upload_from_reader(
            &mut self,
            _: &mut (dyn tokio::io::AsyncRead + Unpin + Send),
            _: &str,
        ) -> crate::protocol::BackendResult<()> {
            unimplemented!()
        }
    }

    fn attach_immediate_flush_ack<R: Runtime>(app: &tauri::App<R>) {
        use tauri::Listener;
        let handle = app.handle().clone();
        app.listen_any("app:flush-state", move |event| {
            let request: serde_json::Value = serde_json::from_str(event.payload()).unwrap();
            if let Some(id) = request["requestId"].as_str() {
                handle
                    .state::<ShutdownCoordinator>()
                    .state_flushed(id, true);
            }
        });
    }

    async fn install_mock_session(
        sessions: &Sessions,
        conn_id: &str,
        backend: ShutdownMockBackend,
        pool: crate::transfer::transfer_pool::TransferPool,
    ) {
        let server = backend.server.clone();
        let slot = sessions.slot_for(conn_id);
        assert!(sessions.register_pool(conn_id, &slot, pool.clone()));
        *slot.lock().await = Some(crate::session::Session {
            browse_client: Box::new(backend),
            server,
            origin_base: String::new(),
            transfer_pool: pool,
            browse_timeout_ms: 30_000,
            browse_config: None,
        });
    }

    fn unused_pool() -> crate::transfer::transfer_pool::TransferPool {
        crate::transfer::transfer_pool::TransferPool::new(
            Arc::new(|| Box::pin(async { Err(anyhow::anyhow!("unused")) })),
            crate::transfer::transfer_pool::PoolSize::Fixed(1),
        )
    }

    async fn remember_staging(
        dir: &std::path::Path,
        conn_id: &str,
        server: &str,
        remote_path: &str,
        staging: &str,
    ) {
        let local = dir.join(format!("pin-{}.bin", uuid::Uuid::new_v4()));
        std::fs::write(&local, b"data").unwrap();
        let pin = crate::transfer::upload_staging::pin(&local).await.unwrap();
        crate::transfer::upload_staging::remember_on_server(
            crate::transfer::upload_staging::Key {
                connection_id: conn_id.into(),
                remote_path: remote_path.into(),
            },
            staging.into(),
            server.into(),
            local.to_string_lossy().into_owned(),
            pin,
            4,
        );
    }

    struct SetAsideFixture {
        dir: std::path::PathBuf,
        app: tauri::App<tauri::test::MockRuntime>,
        window: WebviewWindow<tauri::test::MockRuntime>,
        server: String,
        staging: String,
        aside: String,
        target: &'static str,
        files: Arc<Mutex<std::collections::HashMap<String, Vec<u8>>>>,
        removed: Arc<Mutex<Vec<String>>>,
    }

    async fn setup_set_aside_shutdown_fixture(
        prefix: &str,
        behavior: MockBehavior,
    ) -> SetAsideFixture {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (app, window) = setup_mock_app(&dir, Duration::from_millis(80));
        attach_immediate_flush_ack(&app);

        let server = format!("{prefix}-srv-{}", uuid::Uuid::new_v4());
        let staging = format!("/dir/.ftpeach-{}.part", uuid::Uuid::new_v4());
        let aside = format!("/dir/.ftpeach-{}.old", uuid::Uuid::new_v4());
        let target = "/dir/report.txt";
        let files = Arc::new(Mutex::new(std::collections::HashMap::from([
            (aside.clone(), b"original-version".to_vec()),
            (staging.clone(), b"partial-new".to_vec()),
        ])));
        let removed = Arc::new(Mutex::new(Vec::new()));
        let sessions = app.state::<Sessions>().inner().clone();
        install_mock_session(
            &sessions,
            "conn-sa",
            ShutdownMockBackend {
                server: server.clone(),
                files: files.clone(),
                removed: removed.clone(),
                behavior,
            },
            unused_pool(),
        )
        .await;
        remember_staging(&dir, "conn-sa", &server, target, &staging).await;
        crate::protocol::record_set_aside_for_test(&server, &staging, &aside, target);

        SetAsideFixture {
            dir,
            app,
            window,
            server,
            staging,
            aside,
            target,
            files,
            removed,
        }
    }

    /// Hung browse listing, hung recursive scan, hung transfer worker, and hung
    /// staging removal must all unwind promptly without stalling 5 s on
    /// `slot.lock()`, 2 s on `STOPPED_LISTING_GRACE`, or 10 staging retries.
    #[tokio::test]
    async fn shutdown_cancels_hung_listing_and_transfer_without_five_second_stall() {
        use crate::transfer::transfer_pool::{PoolSize, TransferPool};

        let dir = std::env::temp_dir().join(format!("ftpeach-hung-exit-{}", uuid::Uuid::new_v4()));
        let local_target = dir.join("recursive-target");
        std::fs::create_dir_all(&local_target).unwrap();
        let (app, window) = setup_mock_app(&dir, Duration::from_millis(80));
        attach_immediate_flush_ack(&app);

        let sessions = app.state::<Sessions>().inner().clone();
        let connecting = app.state::<ConnectingClients>().inner().clone();

        let browse_started = Arc::new(tokio::sync::Notify::new());
        install_mock_session(
            &sessions,
            "conn-browse",
            ShutdownMockBackend {
                server: "hung-browse".into(),
                files: Default::default(),
                removed: Default::default(),
                behavior: MockBehavior {
                    list_started: Some(browse_started.clone()),
                    hang_list: true,
                    hang_disconnect: true,
                    ..Default::default()
                },
            },
            unused_pool(),
        )
        .await;

        let scan_started = Arc::new(tokio::sync::Notify::new());
        let scan_started_for_pool = scan_started.clone();
        let scan_pool = TransferPool::new(
            Arc::new(move || {
                let started = scan_started_for_pool.clone();
                Box::pin(async move {
                    Ok(Box::new(ShutdownMockBackend {
                        server: "hung-scan".into(),
                        files: Default::default(),
                        removed: Default::default(),
                        behavior: MockBehavior {
                            list_started: Some(started),
                            hang_list: true,
                            hang_disconnect: true,
                            ..Default::default()
                        },
                    })
                        as crate::transfer::transfer_pool::BoxBackend)
                })
            }),
            PoolSize::Fixed(1),
        );
        install_mock_session(
            &sessions,
            "conn-scan",
            ShutdownMockBackend {
                server: "hung-scan".into(),
                files: Default::default(),
                removed: Default::default(),
                behavior: MockBehavior {
                    hang_disconnect: true,
                    ..Default::default()
                },
            },
            scan_pool,
        )
        .await;

        let transfer_started = Arc::new(tokio::sync::Notify::new());
        let worker_pool = TransferPool::new(
            Arc::new(|| {
                Box::pin(async {
                    Ok(Box::new(ShutdownMockBackend {
                        server: "hung-transfer".into(),
                        files: Default::default(),
                        removed: Default::default(),
                        behavior: MockBehavior {
                            hang_disconnect: true,
                            ..Default::default()
                        },
                    })
                        as crate::transfer::transfer_pool::BoxBackend)
                })
            }),
            PoolSize::Fixed(1),
        );
        let removed_plain = Arc::new(Mutex::new(Vec::new()));
        install_mock_session(
            &sessions,
            "conn-transfer",
            ShutdownMockBackend {
                server: "hung-transfer".into(),
                files: Default::default(),
                removed: removed_plain.clone(),
                behavior: MockBehavior {
                    hang_disconnect: true,
                    hang_remove: true,
                    ..Default::default()
                },
            },
            worker_pool.clone(),
        )
        .await;
        remember_staging(
            &dir,
            "conn-transfer",
            "hung-transfer",
            "/up/plain.bin",
            &format!("/up/.ftpeach-{}.part", uuid::Uuid::new_v4()),
        )
        .await;

        let browse_wait = browse_started.notified();
        tokio::pin!(browse_wait);
        browse_wait.as_mut().enable();
        let app_for_browse = app.handle().clone();
        let browse_task = tokio::spawn(async move {
            crate::commands::session::browse::session_list(
                app_for_browse.state::<Sessions>(),
                app_for_browse.state::<ConnectingClients>(),
                app_for_browse.state::<crate::terminal::Terminals>(),
                "conn-browse".into(),
                Some("/".into()),
            )
            .await
        });

        let scan_wait = scan_started.notified();
        tokio::pin!(scan_wait);
        scan_wait.as_mut().enable();
        let sessions_for_scan = sessions.clone();
        let target_str = local_target.to_string_lossy().into_owned();
        let scan_task = tokio::spawn(async move {
            crate::application::recursive_transfer::run(
                &sessions_for_scan,
                None,
                crate::application::recursive_transfer::Intent {
                    id: uuid::Uuid::new_v4().to_string(),
                    source: crate::application::recursive_transfer::Endpoint::Remote {
                        connection_id: "conn-scan".into(),
                        path: "/src".into(),
                    },
                    target: crate::application::recursive_transfer::Endpoint::Local {
                        path: target_str,
                    },
                    moving: false,
                    overwrite: false,
                    skip_existing: false,
                    conflict_policy: None,
                    resume_from: None,
                },
            )
            .await
        });

        let transfer_wait = transfer_started.notified();
        tokio::pin!(transfer_wait);
        transfer_wait.as_mut().enable();
        let transfer_started_for_task = transfer_started.clone();
        let transfer_task = tokio::spawn(async move {
            worker_pool
                .run(
                    "hung-tx".into(),
                    Box::new(move |_| {
                        Box::pin(async move {
                            transfer_started_for_task.notify_waiters();
                            std::future::pending::<()>().await;
                            Ok(())
                        })
                    }),
                )
                .await
        });

        tokio::time::timeout(Duration::from_secs(2), async {
            browse_wait.await;
            scan_wait.await;
            transfer_wait.await;
        })
        .await
        .expect("all three hung operations should enter flight");

        let started = Instant::now();
        let (state_saved, completed, _) = run_before_exit(app.handle().clone(), window).await;
        let elapsed = started.elapsed();

        assert!(state_saved);
        assert!(
            completed,
            "shutdown must finish cleanly without hitting SHUTDOWN_TIMEOUT"
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "expected prompt shutdown under 2s, took {elapsed:?}"
        );

        let browse_err = match tokio::time::timeout(Duration::from_secs(1), browse_task)
            .await
            .unwrap()
            .unwrap()
        {
            Err(err) => err,
            Ok(_) => panic!("expected hung browse listing to return Cancelled"),
        };
        assert_eq!(browse_err.code, crate::ipc::ErrorCode::Cancelled);

        let scan_report = tokio::time::timeout(Duration::from_secs(1), scan_task)
            .await
            .unwrap()
            .unwrap();
        assert!(!scan_report.ok);
        let _ = tokio::time::timeout(Duration::from_secs(1), transfer_task).await;

        assert_eq!(removed_plain.lock().unwrap().len(), 1);
        assert!(connecting.start("late").is_cancelled());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// On a live slow server, shutdown allocates its priority budget to
    /// `put_back_set_aside` so the original file is restored in place instead of
    /// staying stranded.
    #[tokio::test]
    async fn shutdown_restores_active_set_aside_on_slow_live_server() {
        let fx = setup_set_aside_shutdown_fixture(
            "ftpeach-sa-live",
            MockBehavior {
                rename_delay: Some(Duration::from_millis(450)),
                ..Default::default()
            },
        )
        .await;

        let (state_saved, completed, _) = run_before_exit(fx.app.handle().clone(), fx.window).await;
        assert!(state_saved);
        assert!(completed);

        let files_after = fx.files.lock().unwrap();
        assert_eq!(
            files_after.get(fx.target).map(Vec::as_slice),
            Some(b"original-version".as_slice())
        );
        assert!(!files_after.contains_key(&fx.aside));
        assert!(!files_after.contains_key(&fx.staging));
        assert!(crate::protocol::stranded_on(&fx.server).is_empty());
        assert!(!crate::protocol::has_set_aside(&fx.server, &fx.staging));

        crate::protocol::clear_set_aside_for_test(&fx.server, &fx.staging);
        let _ = std::fs::remove_dir_all(fx.dir);
    }

    /// When a server with an active `SET_ASIDE` replacement is completely
    /// unresponsive, shutdown spends only the priority budget, leaves the staging
    /// file untouched, and records the replacement for `stranded-replacements.json`.
    #[tokio::test]
    async fn shutdown_strands_active_set_aside_when_server_is_unresponsive() {
        let fx = setup_set_aside_shutdown_fixture(
            "ftpeach-sa-dead",
            MockBehavior {
                hang_disconnect: true,
                hang_remove: true,
                hang_rename: true,
                ..Default::default()
            },
        )
        .await;

        let started = Instant::now();
        let (state_saved, completed, _) = run_before_exit(fx.app.handle().clone(), fx.window).await;
        let elapsed = started.elapsed();

        assert!(state_saved);
        assert!(
            completed,
            "shutdown must finish via bounded budget without hitting SHUTDOWN_TIMEOUT"
        );
        assert!(
            elapsed >= Duration::from_millis(1800) && elapsed < Duration::from_millis(4800),
            "expected ~2s SET_ASIDE budget + short disconnect cap, took {elapsed:?}"
        );
        assert!(fx.removed.lock().unwrap().is_empty());
        assert_eq!(
            crate::protocol::stranded_on(&fx.server),
            vec![crate::protocol::StrandedEntry {
                key: fx.staging.clone(),
                delete_staging: true,
            }]
        );

        let stranded_file = fx.dir.join("stranded-replacements.json");
        crate::protocol::write_stranded_for_test(&stranded_file).unwrap();
        let json: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&stranded_file).unwrap()).unwrap();
        assert!(json.as_array().unwrap().iter().any(|r| {
            r["server"] == fx.server
                && r["staging"] == fx.staging
                && r["aside"] == fx.aside
                && r["name"] == fx.target
        }));

        crate::protocol::clear_set_aside_for_test(&fx.server, &fx.staging);
        let _ = std::fs::remove_dir_all(fx.dir);
    }
}
