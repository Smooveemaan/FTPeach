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
/// The same handshake before merely hiding the window to the tray. Nothing is
/// lost if it times out — the app keeps running and the debounce fires on its
/// own — and the window has to disappear when the user clicks the close button,
/// so this waits only long enough to settle the 75 ms settings debounce.
const TRAY_FLUSH_TIMEOUT: Duration = Duration::from_millis(400);
/// Upper bound on reading `closeToTray` during a close request so a contended
/// store lock cannot make the window unclosable.
const CLOSE_SETTINGS_TIMEOUT: Duration = Duration::from_secs(1);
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
}

/// What a request to quit does.
#[derive(Debug, PartialEq, Eq)]
pub enum QuitRoute {
    Now,
    /// Ask the window first: stop the transfers, wait for them, or stay.
    Ask,
}

/// Running transfers and edits that have not been uploaded both need a decision.
pub fn quit_route(active_transfers: u32, unsynced_edits: usize) -> QuitRoute {
    if active_transfers > 0 || unsynced_edits > 0 {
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
    /// Prompt user before quitting because of running transfers or unsynced edits.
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
    unsynced_edits: usize,
) -> CloseAction {
    if is_macos {
        CloseAction::HideWindow
    } else if close_to_tray {
        CloseAction::HideToTray
    } else if quit_route(active_transfers, unsynced_edits) == QuitRoute::Ask {
        CloseAction::AskQuit
    } else {
        CloseAction::Shutdown
    }
}

async fn read_close_to_tray(store: &Store, deadline: Duration) -> bool {
    match tokio::time::timeout(deadline, store.get_settings()).await {
        Ok(settings) => settings
            .get("closeToTray")
            .and_then(|value| value.as_bool())
            .unwrap_or(false),
        Err(_) => {
            let msg = format!(
                "close: reading settings timed out after {deadline:?}; proceeding with shutdown"
            );
            log::warn!("{msg}");
            app_log::record_event("lifecycle", &msg);
            false
        }
    }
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
/// With `closeToTray` on, closing the window hides it to the tray; otherwise it shuts the
/// application down (or hides the window on macOS), asking first while transfers run.
/// Reading that setting and choosing between the options is a decision, not wiring,
/// so it lives with shutdown rather than inside `run()`'s window-event closure.
pub async fn on_close_requested(app: AppHandle, window: WebviewWindow, store: Store) {
    log::debug!("close: flushing renderer before reading settings");
    // The close-to-tray preference itself may still be debounced in the UI, so
    // ask for it to be stored before reading it -- briefly, because the window
    // has to go away when the button is clicked and nothing is lost if the
    // debounce fires by itself a moment later.
    flush_renderer(&app, TRAY_FLUSH_TIMEOUT).await;
    log::debug!("close: reading settings");
    let close_to_tray = read_close_to_tray(&store, CLOSE_SETTINGS_TIMEOUT).await;
    let active = tray::active_transfers(&app);
    let unsynced = app.state::<OpenWithWatchers>().unsynced_count();
    let action = close_action(cfg!(target_os = "macos"), close_to_tray, active, unsynced);
    let win_state = window_bounds::describe_window_state(&window);
    let msg = format!(
        "close: action={action:?}; closeToTray={close_to_tray}; active={active}; unsynced={unsynced}; window=[{win_state}]"
    );
    log::info!("{msg}");
    app_log::record_event("lifecycle", &msg);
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
            if app.state::<ShutdownCoordinator>().begin() {
                run(app.clone(), window).await;
            }
        }
    }
}

/// Quitting from outside the window, such as from the tray icon's menu. With
/// transfers running the window comes back to ask.
pub fn quit(app: &AppHandle) {
    if quit_route(
        tray::active_transfers(app),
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
    let unsynced = app.state::<OpenWithWatchers>().unsynced_count();
    if quit_route(tray::active_transfers(app), unsynced) == QuitRoute::Ask {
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
            if app.state::<ShutdownCoordinator>().begin() {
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

pub async fn run(app: AppHandle, window: WebviewWindow) {
    log::debug!("shutdown: starting cleanup");
    let snapshot = window_bounds::capture_window_snapshot(&window);
    let _ = window.hide();
    let (state_saved, completed, elapsed_ms) =
        wind_down_detailed(app.clone(), window, Some(snapshot)).await;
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
#[cfg(any(unix, test, feature = "smoke-test"))]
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
    let store = app.state::<Store>().inner().clone();
    let vault = app.state::<Vault>().inner().clone();

    // These are synchronous signals, so issue them before spending any of the
    // timeout waiting for locks or network disconnects.
    log::debug!("shutdown: canceling connections");
    connecting.cancel_all();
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
        let persister = BoundsPersister::new(store);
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
            for (connection_id, slot) in sessions.all_slots() {
                tasks.spawn(async move {
                    let mut guard = slot.lock().await;
                    session::teardown_session(&mut guard, &connection_id, None).await;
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

    #[test]
    fn quitting_asks_for_transfers_or_unsynced_edits() {
        assert_eq!(quit_route(0, 0), QuitRoute::Now);
        assert_eq!(quit_route(1, 0), QuitRoute::Ask);
        assert_eq!(quit_route(u32::MAX, 0), QuitRoute::Ask);
        assert_eq!(quit_route(0, 1), QuitRoute::Ask);
    }

    #[test]
    fn close_action_respects_platform_and_preferences() {
        // On Windows/Linux with closeToTray enabled, closing hides to tray
        assert_eq!(close_action(false, true, 0, 0), CloseAction::HideToTray);
        assert_eq!(close_action(false, true, 5, 2), CloseAction::HideToTray);

        // On macOS, closing always hides the window without quitting, prompting, or toggling the menu bar icon
        assert_eq!(close_action(true, true, 0, 0), CloseAction::HideWindow);
        assert_eq!(close_action(true, true, 5, 2), CloseAction::HideWindow);
        assert_eq!(close_action(true, false, 0, 0), CloseAction::HideWindow);
        assert_eq!(close_action(true, false, 5, 2), CloseAction::HideWindow);

        // On Windows/Linux without closeToTray, closing shuts down or asks if busy
        assert_eq!(close_action(false, false, 0, 0), CloseAction::Shutdown);
        assert_eq!(close_action(false, false, 1, 0), CloseAction::AskQuit);
        assert_eq!(close_action(false, false, 0, 1), CloseAction::AskQuit);
    }

    #[test]
    fn shutdown_can_only_begin_once() {
        let coordinator = ShutdownCoordinator::default();
        assert!(coordinator.begin());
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

    #[test]
    fn hiding_to_tray_waits_far_less_than_quitting_does() {
        // Closing to the tray loses nothing if the handshake times out, so the
        // window must not appear to hang while it waits; a quit has to wait,
        // because whatever the renderer still holds is gone afterwards.
        assert!(TRAY_FLUSH_TIMEOUT < SHUTDOWN_FLUSH_TIMEOUT / 4);
        assert!(TRAY_FLUSH_TIMEOUT >= Duration::from_millis(200));
    }

    /// Winding down waits for the renderer to say it saved, then saves the
    /// window's size and place.
    #[tokio::test]
    async fn winding_down_waits_for_the_renderer_and_saves_the_window() {
        use tauri::Listener;
        let dir = std::env::temp_dir().join(format!("ftpeach-wind-down-{}", uuid::Uuid::new_v4()));
        let app = tauri::test::mock_app();
        let session = crate::local_fs::open_with::OpenWithSession {
            dir: dir.join("session"),
        };
        app.manage(ShutdownCoordinator::default());
        app.manage(ConnectingClients::default());
        app.manage(Sessions::default());
        app.manage(OpenWithWatchers::new(session.dir.clone()));
        app.manage(session);
        app.manage(Store::new_at(dir.join("store")));
        app.manage(Vault::new(dir.join("store")));
        let handle = app.handle().clone();
        app.listen_any("app:flush-state", move |event| {
            let request: serde_json::Value = serde_json::from_str(event.payload()).unwrap();
            let id = request["requestId"].as_str().unwrap();
            handle
                .state::<ShutdownCoordinator>()
                .state_flushed(id, true);
        });
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();

        assert!(wind_down(app.handle().clone(), window).await);
        let settings = app.state::<Store>().get_settings().await;
        assert!(settings.contains_key("windowMaximized"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn read_close_to_tray_reads_store_within_timeout() {
        let dir = std::env::temp_dir().join(format!("ftpeach-close-tray-{}", uuid::Uuid::new_v4()));
        let store = Store::new_at(dir.clone());
        assert!(!read_close_to_tray(&store, CLOSE_SETTINGS_TIMEOUT).await);
        store
            .set_settings(
                serde_json::json!({ "closeToTray": true })
                    .as_object()
                    .unwrap()
                    .clone(),
            )
            .await
            .unwrap();
        assert!(read_close_to_tray(&store, CLOSE_SETTINGS_TIMEOUT).await);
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
}
