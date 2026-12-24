mod menu;
pub(crate) mod model;

use crate::runtime::app_log;
use menu::{LiveMenu, MenuCommand};
use model::{AppState, TrayAction, TrayModel};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use tauri::{
    AppHandle, Emitter, Manager, UserAttentionType, WebviewWindow,
    image::Image,
    include_image,
    menu::MenuEvent,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    window::{ProgressBarState, ProgressBarStatus},
};

const TRAY_ID: &str = "main";
const ACTION_EVENT: &str = "tray:action";
const MENU_CALLBACK_SETTLE: Duration = Duration::from_millis(100);
/// Pixel density of `icons/tray/macos.png` (34x36 px -> 17x18 pt in the menu bar).
#[cfg(target_os = "macos")]
const MACOS_ICON_SCALE_FACTOR: f64 = 2.0;

fn restores_on_click(button: MouseButton, state: MouseButtonState, is_linux: bool) -> bool {
    state == MouseButtonState::Up
        && (button == MouseButton::Left || (is_linux && button == MouseButton::Middle))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TaskbarProgressStatus {
    None,
    Normal,
    Indeterminate,
    Paused,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct TaskbarProgress {
    pub status: TaskbarProgressStatus,
    pub progress: Option<u64>,
}

impl TaskbarProgress {
    pub(crate) const NONE: Self = Self {
        status: TaskbarProgressStatus::None,
        progress: None,
    };

    fn to_tauri(self) -> ProgressBarState {
        let status = match self.status {
            TaskbarProgressStatus::None => ProgressBarStatus::None,
            TaskbarProgressStatus::Normal => ProgressBarStatus::Normal,
            TaskbarProgressStatus::Indeterminate => ProgressBarStatus::Indeterminate,
            TaskbarProgressStatus::Paused => ProgressBarStatus::Paused,
            TaskbarProgressStatus::Error => ProgressBarStatus::Error,
        };
        ProgressBarState {
            status: Some(status),
            progress: self.progress,
        }
    }
}

impl Default for TaskbarProgress {
    fn default() -> Self {
        Self::NONE
    }
}

pub(crate) fn taskbar_progress(
    app_state: AppState,
    progress_percent: Option<u8>,
) -> TaskbarProgress {
    match app_state {
        AppState::Idle => TaskbarProgress::NONE,
        AppState::Transferring => match progress_percent {
            Some(percent) => TaskbarProgress {
                status: TaskbarProgressStatus::Normal,
                progress: Some(u64::from(percent.min(100))),
            },
            None => TaskbarProgress {
                status: TaskbarProgressStatus::Indeterminate,
                progress: None,
            },
        },
        // On Windows, ITaskbarList3 renders an invisible bar for Paused/Error when
        // progress is 0 or unset, so fall back to a full bar until progress is known.
        AppState::Paused => TaskbarProgress {
            status: TaskbarProgressStatus::Paused,
            progress: Some(
                progress_percent
                    .filter(|&percent| percent > 0)
                    .map_or(100, |percent| u64::from(percent.min(100))),
            ),
        },
        AppState::Error => TaskbarProgress {
            status: TaskbarProgressStatus::Error,
            progress: Some(
                progress_percent
                    .filter(|&percent| percent > 0)
                    .map_or(100, |percent| u64::from(percent.min(100))),
            ),
        },
    }
}

pub(crate) fn should_request_attention(previous: AppState, next: AppState) -> bool {
    previous == AppState::Transferring && next == AppState::Idle
}

fn any_window_focused_from<'a>(windows: impl IntoIterator<Item = (&'a str, Option<bool>)>) -> bool {
    windows
        .into_iter()
        .any(|(label, focused)| focused.unwrap_or(label == "main"))
}

fn any_window_focused(app: &AppHandle) -> bool {
    let windows = app.webview_windows();
    any_window_focused_from(
        windows
            .iter()
            .map(|(label, window)| (label.as_str(), window.is_focused().ok())),
    )
}

/// Keeps the tray menu and icon state across window visibility changes.
#[derive(Default)]
pub struct TrayState {
    inner: Mutex<TrayInner>,
    close_to_tray: AtomicBool,
    minimize_to_tray: AtomicBool,
    shutting_down: AtomicBool,
}

#[derive(Default)]
struct TrayInner {
    /// What the renderer last asked the icon to show; `None` until it has.
    model: Option<TrayModel>,
    /// Counts the models received, so a caller can tell whether the
    /// renderer has said anything since a given moment.
    generation: u64,
    /// The live icon's menu, `None` while there is no icon.
    live: Option<LiveMenu>,
    /// Whether the window is hidden to the tray. The icon is removed on a
    /// later turn of the event loop, and a hide landing in between keeps it.
    hidden: bool,
    /// On macOS, keeps the menu bar icon visible regardless of window state
    /// while the user has `showMenuBarIcon` enabled.
    persistent_icon: bool,
    last_menu_event: Option<Instant>,
    /// Taskbar progress last applied to the main window.
    applied_progress_bar: TaskbarProgress,
    /// Last `app_state` received from the renderer, for transition detection.
    last_app_state: AppState,
    /// Set when transfers finish while the window is visible, consumed on the main thread.
    pending_attention: bool,
    /// Whether user attention was requested on the main window and not yet cleared.
    attention_requested: bool,
}

impl TrayInner {
    fn model(&self) -> TrayModel {
        self.model.clone().unwrap_or_default()
    }
}

impl TrayState {
    fn lock(&self) -> MutexGuard<'_, TrayInner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Updates the in-memory close/minimize-to-tray flags from a settings snapshot.
    pub fn apply_settings(&self, settings: &crate::store::JsonMap) {
        let close = settings
            .get("closeToTray")
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
        let minimize = settings
            .get("minimizeToTray")
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
        self.close_to_tray.store(close, Ordering::Release);
        self.minimize_to_tray.store(minimize, Ordering::Release);
    }

    /// Whether closing the main window hides it to the tray.
    pub fn close_to_tray(&self) -> bool {
        self.close_to_tray.load(Ordering::Acquire)
    }

    /// Whether minimizing the main window hides it to the tray.
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    pub fn minimize_to_tray(&self) -> bool {
        self.minimize_to_tray.load(Ordering::Acquire)
    }

    pub fn mark_shutting_down(&self) {
        self.shutting_down.store(true, Ordering::Release);
    }

    pub fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::Acquire)
    }

    /// How many transfers the renderer last reported as running.
    pub fn active_transfers(&self) -> u32 {
        self.lock()
            .model
            .as_ref()
            .map_or(0, |model| model.transfers.active)
    }

    /// How many transfers the renderer last reported as paused.
    pub fn paused_transfers(&self) -> u32 {
        self.lock()
            .model
            .as_ref()
            .map_or(0, |model| model.transfers.paused)
    }

    #[cfg(test)]
    pub(crate) fn set_active_transfers_for_test(&self, active: u32) {
        let mut inner = self.lock();
        let mut model = inner.model.clone().unwrap_or_default();
        model.transfers.active = active;
        inner.model = Some(model);
    }

    #[cfg(test)]
    pub(crate) fn set_paused_transfers_for_test(&self, paused: u32) {
        let mut inner = self.lock();
        let mut model = inner.model.clone().unwrap_or_default();
        model.transfers.paused = paused;
        inner.model = Some(model);
    }
}

/// Whether the main window is currently marked hidden to the tray.
pub fn is_hidden(app: &AppHandle) -> bool {
    app.state::<TrayState>().lock().hidden
}

/// Clears any pending taskbar/dock user-attention request when the main window gains focus.
pub fn clear_user_attention(window: &WebviewWindow) {
    let should_clear = {
        let state = window.app_handle().state::<TrayState>();
        let mut inner = state.lock();
        inner.pending_attention = false;
        std::mem::take(&mut inner.attention_requested)
    };
    if should_clear && let Err(error) = window.request_user_attention(None) {
        log::warn!("could not clear user attention on main window: {error}");
    }
}

pub(crate) fn sync_window_indicators(app: &AppHandle) {
    let handle = app.clone();
    let result = app.run_on_main_thread(move || {
        let Some(window) = handle.get_webview_window("main") else {
            return;
        };
        // On Windows/Linux, a hidden window has no taskbar button: applying progress
        // or attention before it is visible drops the bar while poisoning the cache.
        // macOS keeps its Dock icon even when the window is closed/hidden.
        if !cfg!(target_os = "macos") && !window.is_visible().unwrap_or(false) {
            return;
        }
        let (desired_progress, apply_progress, request_attention) = {
            let state = handle.state::<TrayState>();
            let mut inner = state.lock();
            let hidden = inner.hidden;
            let model = inner.model();
            let desired = taskbar_progress(model.app_state, model.progress_percent);
            let apply_progress = !hidden && inner.applied_progress_bar != desired;
            let request_attention = !hidden
                && model.app_state == AppState::Idle
                && std::mem::take(&mut inner.pending_attention);
            (desired, apply_progress, request_attention)
        };
        if apply_progress {
            match window.set_progress_bar(desired_progress.to_tauri()) {
                Ok(()) => {
                    let state = handle.state::<TrayState>();
                    let mut inner = state.lock();
                    if !inner.hidden {
                        inner.applied_progress_bar = desired_progress;
                    }
                }
                Err(error) => {
                    log::warn!("could not update taskbar progress bar: {error}");
                }
            }
        }
        if request_attention && !any_window_focused(&handle) {
            match window.request_user_attention(Some(UserAttentionType::Informational)) {
                Ok(()) => {
                    let state = handle.state::<TrayState>();
                    let mut inner = state.lock();
                    if !inner.hidden {
                        inner.attention_requested = true;
                    }
                }
                Err(error) => {
                    log::warn!("could not request user attention on main window: {error}");
                }
            }
        }
    });
    if let Err(error) = result {
        log::warn!("could not schedule taskbar indicator update: {error}");
    }
}

/// Stores the renderer's model for an icon created later and applies it to
/// the current icon and taskbar indicator.
pub fn set_model(app: &AppHandle, model: TrayModel) {
    let (has_icon, defer, sync_window, restore_for_prompt) = {
        let state = app.state::<TrayState>();
        let mut inner = state.lock();
        let desired_progress = taskbar_progress(model.app_state, model.progress_percent);
        if model.app_state != AppState::Idle {
            inner.pending_attention = false;
        } else if !inner.hidden && should_request_attention(inner.last_app_state, model.app_state) {
            inner.pending_attention = true;
        }
        inner.last_app_state = model.app_state;
        let was_prompt_open = inner.model.as_ref().is_some_and(|m| m.quit_prompt_open);
        let restore_for_prompt = inner.hidden && model.quit_prompt_open && !was_prompt_open;
        inner.model = Some(model);
        inner.generation += 1;
        let sync_window = !inner.hidden
            && (inner.applied_progress_bar != desired_progress || inner.pending_attention);
        (
            inner.live.is_some(),
            inner
                .last_menu_event
                .is_some_and(|at| at.elapsed() < MENU_CALLBACK_SETTLE),
            sync_window,
            restore_for_prompt,
        )
    };
    if restore_for_prompt {
        restore(app);
    } else if sync_window {
        sync_window_indicators(app);
    }
    if !has_icon {
        return;
    }
    let app = app.clone();
    let update = move || {
        // On the main thread, like every other change to the icon: the item
        // setters wait for it, and it may be holding this lock right now.
        let handle = app.clone();
        let result = app.run_on_main_thread(move || {
            let state = handle.state::<TrayState>();
            let mut inner = state.lock();
            let model = inner.model();
            let (Some(live), Some(tray)) = (inner.live.as_mut(), handle.tray_by_id(TRAY_ID)) else {
                return;
            };
            if let Err(error) = live.apply(&handle, &tray, &model) {
                log::warn!("could not update the tray menu: {error}");
            }
        });
        if let Err(error) = result {
            log::warn!("could not update the tray menu: {error}");
        }
    };
    if defer {
        // Replacing the menu inside its native invocation can leave it open.
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(MENU_CALLBACK_SETTLE).await;
            update();
        });
    } else {
        update();
    }
}

/// How many transfers the renderer last reported as running. None before it
/// has reported anything, so a renderer that never started cannot hold up
/// quitting.
pub fn active_transfers(app: &AppHandle) -> u32 {
    app.state::<TrayState>().active_transfers()
}

/// How many transfers the renderer last reported as paused.
pub fn paused_transfers(app: &AppHandle) -> u32 {
    app.state::<TrayState>().paused_transfers()
}

/// Changes whenever the renderer sends a model.
pub fn model_generation(app: &AppHandle) -> u64 {
    app.state::<TrayState>().lock().generation
}

/// Whether the window is already asking whether to quit.
pub fn quit_prompt_open(app: &AppHandle) -> bool {
    let state = app.state::<TrayState>();
    let inner = state.lock();
    inner
        .model
        .as_ref()
        .is_some_and(|model| model.quit_prompt_open)
}

/// Asks the window what to do about quitting while transfers run.
pub fn ask_to_quit(app: &AppHandle, unsynced_edits: usize) {
    send_action(app, &TrayAction::QuitRequested { unsynced_edits });
}

/// Asks the window to install a downloaded update (confirming first if busy).
pub fn ask_to_install_update(app: &AppHandle, unsynced_edits: usize) {
    send_action(app, &TrayAction::InstallUpdate { unsynced_edits });
}

#[cfg(windows)]
fn set_webview_memory_usage_low(window: &WebviewWindow, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        ICoreWebView2_19,
    };
    use windows::core::Interface;

    let level = if low {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
    } else {
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
    };
    let _ = window.with_webview(move |webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else {
            return;
        };
        let Ok(core19) = core.cast::<ICoreWebView2_19>() else {
            return;
        };
        if let Err(error) = core19.SetMemoryUsageTargetLevel(level) {
            log::debug!("could not set WebView2 memory usage target level (low={low}): {error}");
        }
    });
}

fn show_and_focus(app: &AppHandle) {
    log::debug!("window: restore started");
    crate::runtime::confirmation_window::ensure_main_enabled_if_idle(app);
    if let Some(window) = app.get_webview_window("main") {
        #[cfg(windows)]
        set_webview_memory_usage_low(&window, false);
        let mut api_failed = false;
        if let Err(error) = window.unminimize() {
            api_failed = true;
            log::warn!("could not unminimize main window: {error}");
        }
        #[cfg(feature = "smoke-test")]
        if crate::runtime::e2e_browser::active() {
            return crate::runtime::e2e_browser::show_without_focus(&window);
        }
        if let Err(error) = window.show() {
            api_failed = true;
            log::warn!("could not show main window: {error}");
        }
        if let Err(error) = window.set_focus() {
            api_failed = true;
            log::warn!("could not focus main window: {error}");
        }
        let still_hidden = !window.is_visible().unwrap_or(true);
        let still_minimized = window.is_minimized().unwrap_or(false);
        let still_disabled = !window.is_enabled().unwrap_or(true);
        if api_failed || still_hidden || still_minimized || still_disabled {
            let state = app_log::describe_window_state(&window);
            let msg = format!("window: restore anomaly; api_failed={api_failed}; {state}");
            log::warn!("{msg}");
            app_log::record_event("window", &msg);
            app_log::dump_flight_recorder("window-restore-failed");
        } else {
            log::debug!("window: restore commands completed");
        }
    } else {
        log::warn!("could not restore main window: window unavailable");
        app_log::record_event("window", "restore failed: main window unavailable");
        app_log::dump_flight_recorder("window-restore-unavailable");
    }
}

/// Installs tray menu callbacks; [`TrayState`] must be registered before plugins start.
pub fn install(app: &AppHandle, quit: fn(&AppHandle), install_update: fn(&AppHandle)) {
    // Once, here: a menu handler given to the tray builder is added to a
    // global list on every build, so each re-created icon would stack another.
    app.on_menu_event(move |app, event: MenuEvent| {
        let id = event.id().as_ref();
        if !id.starts_with("tray-") {
            return;
        }
        // The command is read from the model the menu was drawn from, not
        // from the item's text.
        let command = {
            let state = app.state::<TrayState>();
            let mut inner = state.lock();
            inner.last_menu_event = Some(Instant::now());
            // Menu events arrive on the main thread, where the setters this
            // calls take effect at once.
            if let Some(live) = &inner.live
                && let Err(error) = live.resync_checks()
            {
                log::warn!("could not reset the tray menu's check marks: {error}");
            }
            menu::command_for(&inner.model(), id)
        };
        match command {
            Some(MenuCommand::Show) => restore(app),
            Some(MenuCommand::Quit) => quit(app),
            Some(MenuCommand::InstallUpdate) => install_update(app),
            Some(MenuCommand::Action(action)) => {
                // Connecting needs the window: it may ask before replacing a
                // connection, and it is where the result shows.
                if matches!(action, TrayAction::Connect { .. }) {
                    restore(app);
                }
                #[cfg(target_os = "macos")]
                if matches!(action, TrayAction::HideMenuBarIcon) {
                    set_macos_menu_bar_icon(app, false);
                }
                send_action(app, &action);
            }
            None => {}
        }
    });
}

fn send_action(app: &AppHandle, action: &TrayAction) {
    if let Err(error) = app.emit_to("main", ACTION_EVENT, action) {
        log::warn!("could not send a tray action to the window: {error}");
    }
}

/// Puts the icon in the tray, then hides the window. Runs on the main thread,
/// which owns the icon's hidden window.
pub fn hide_to_tray(window: WebviewWindow) {
    let app = window.app_handle().clone();
    if app.state::<TrayState>().is_shutting_down() {
        log::debug!("window: hide to tray ignored while shutdown is in progress");
        return;
    }
    log::debug!("window: hide to tray requested");
    let handle = app.clone();
    let result = app.run_on_main_thread(move || {
        let state = handle.state::<TrayState>();
        if state.is_shutting_down() {
            return;
        }
        let mut inner = state.lock();
        if inner.live.is_none() {
            match create(&handle, &inner.model()) {
                Ok(live) => inner.live = Some(live),
                Err(error) => {
                    log::warn!("could not create the tray icon: {error}");
                    // Hidden with no icon, the window would have no way back.
                    let _ = window.minimize();
                    return;
                }
            }
        }
        if let Some(tray) = handle.tray_by_id(TRAY_ID)
            && let Err(error) = tray.set_visible(true)
        {
            log::warn!("could not show the tray icon: {error}");
            let _ = window.minimize();
            return;
        }
        inner.pending_attention = false;
        if std::mem::take(&mut inner.attention_requested)
            && let Err(error) = window.request_user_attention(None)
        {
            log::warn!("could not clear user attention before hiding to tray: {error}");
        }
        if let Err(error) = window.hide() {
            log::warn!("could not hide main window: {error}");
        } else {
            inner.hidden = true;
            // Hiding removes the Windows taskbar button; reset the cache so restoring re-applies progress.
            inner.applied_progress_bar = TaskbarProgress::NONE;
            #[cfg(windows)]
            set_webview_memory_usage_low(&window, true);
            log::info!("window: hidden to tray");
            app_log::record_event("tray", "window: hidden to tray");
        }
        crate::runtime::confirmation_window::close_all(&handle);
        crate::runtime::vault_auto_lock::enforce_now(&handle);
    });
    if let Err(error) = result {
        log::warn!("could not hide the window to the tray: {error}");
    }
}

/// Applies the macOS `showMenuBarIcon` preference from a settings map.
/// No-op on Windows and Linux, where the icon follows minimize/close to tray.
pub fn apply_menu_bar_setting(
    app: &AppHandle,
    settings: &serde_json::Map<String, serde_json::Value>,
) {
    #[cfg(target_os = "macos")]
    {
        let visible = settings
            .get("showMenuBarIcon")
            .and_then(|value| value.as_bool())
            .unwrap_or(true);
        set_macos_menu_bar_icon(app, visible);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, settings);
    }
}

/// Shows or hides the persistent macOS menu bar icon.
#[cfg(target_os = "macos")]
pub fn set_macos_menu_bar_icon(app: &AppHandle, visible: bool) {
    let defer = {
        let state = app.state::<TrayState>();
        let mut inner = state.lock();
        inner.persistent_icon = visible;
        !visible
            && inner
                .last_menu_event
                .is_some_and(|at| at.elapsed() < MENU_CALLBACK_SETTLE)
    };
    let handle = app.clone();
    let apply = move || {
        let app = handle.clone();
        let result = app.run_on_main_thread(move || {
            let state = handle.state::<TrayState>();
            let mut inner = state.lock();
            if inner.persistent_icon {
                if inner.live.is_none() {
                    match create(&handle, &inner.model()) {
                        Ok(live) => inner.live = Some(live),
                        Err(error) => {
                            log::warn!("could not create the menu bar icon: {error}");
                            return;
                        }
                    }
                }
                if let Some(tray) = handle.tray_by_id(TRAY_ID)
                    && let Err(error) = tray.set_visible(true)
                {
                    log::warn!("could not show the menu bar icon: {error}");
                }
            } else if !inner.hidden && inner.live.is_some() {
                drop(inner.live.take());
                drop(handle.remove_tray_by_id(TRAY_ID));
            }
        });
        if let Err(error) = result {
            log::warn!("could not update the menu bar icon: {error}");
        }
    };
    if defer {
        // Destroying the icon inside its native menu callback can strand the menu.
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(MENU_CALLBACK_SETTLE).await;
            apply();
        });
    } else {
        apply();
    }
}

/// Restores the window and hides its tray icon unless it is pinned on macOS.
pub fn restore(app: &AppHandle) {
    if app
        .try_state::<TrayState>()
        .is_some_and(|tray| tray.is_shutting_down())
    {
        log::debug!("window: restore ignored while shutdown is in progress");
        return;
    }
    show_and_focus(app);
    let persistent = {
        let state = app.state::<TrayState>();
        let mut inner = state.lock();
        inner.hidden = false;
        inner.persistent_icon
    };
    sync_window_indicators(app);
    log::info!("window: restored from tray");
    app_log::record_event("tray", "window: restored from tray");
    if persistent {
        return;
    }
    let keep_registered =
        tray_icon_config(cfg!(target_os = "macos"), cfg!(target_os = "linux")).keep_registered;
    let handle = app.clone();
    let update = move || {
        let app = handle.clone();
        let result = app.run_on_main_thread(move || {
            let state = handle.state::<TrayState>();
            let mut inner = state.lock();
            if !inner.hidden && !inner.persistent_icon && inner.live.is_some() {
                if keep_registered {
                    if let Some(tray) = handle.tray_by_id(TRAY_ID)
                        && let Err(error) = tray.set_visible(false)
                    {
                        log::warn!("could not hide the tray icon: {error}");
                    }
                } else {
                    drop(inner.live.take());
                    drop(handle.remove_tray_by_id(TRAY_ID));
                }
            }
        });
        if let Err(error) = result {
            log::warn!("could not remove the tray icon: {error}");
        }
    };
    if keep_registered {
        update();
    } else {
        // Destroying the icon inside its native menu callback can strand the menu.
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(MENU_CALLBACK_SETTLE).await;
            update();
        });
    }
}

/// Configuration for the tray/menu-bar icon behavior per platform.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub struct TrayIconConfig {
    /// Reuses the Linux status notifier across window visibility changes.
    pub keep_registered: bool,
    /// On macOS, status bar extra icons must be configured as template images
    /// so the system automatically adjusts contrast for light/dark menu bar modes.
    pub is_template: bool,
    /// On macOS, clicking the menu bar icon always displays its menu.
    /// On Windows, right-click displays the menu while left-click restores the window.
    pub show_menu_on_left_click: bool,
    /// Whether left-click on the tray icon restores the window.
    pub restore_on_left_click: bool,
}

pub fn tray_icon_config(is_macos: bool, is_linux: bool) -> TrayIconConfig {
    TrayIconConfig {
        keep_registered: is_linux,
        is_template: is_macos,
        show_menu_on_left_click: is_macos,
        restore_on_left_click: !is_macos,
    }
}

#[cfg(target_os = "macos")]
fn macos_scaled_icon(icon: &Image<'_>) -> tauri::Result<tray_icon::Icon> {
    tray_icon::Icon::from_rgba_with_scale(
        icon.rgba().to_vec(),
        icon.width(),
        icon.height(),
        MACOS_ICON_SCALE_FACTOR,
    )
    .map_err(|error| tauri::Error::Anyhow(error.into()))
}

fn create(app: &AppHandle, model: &TrayModel) -> tauri::Result<LiveMenu> {
    let live = LiveMenu::build(app, model)?;
    let scale = app
        .primary_monitor()
        .ok()
        .flatten()
        .map_or(1.0, |monitor| monitor.scale_factor());
    let config = tray_icon_config(cfg!(target_os = "macos"), cfg!(target_os = "linux"));
    let icon = icon_for_scale(scale);
    #[cfg(target_os = "macos")]
    let scaled_icon = macos_scaled_icon(&icon)?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(live.menu())
        .tooltip(live.tooltip())
        .show_menu_on_left_click(config.show_menu_on_left_click);
    #[cfg(not(target_os = "macos"))]
    {
        builder = if config.is_template {
            builder.icon_templated(icon)
        } else {
            builder.icon(icon)
        };
    }

    if config.restore_on_left_click {
        // GNOME's indicator extension reserves a single left click for its menu;
        // its middle click sends SecondaryActivate without opening that menu.
        builder = builder.on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button,
                button_state,
                ..
            } = event
                && restores_on_click(button, button_state, cfg!(target_os = "linux"))
            {
                restore(tray.app_handle());
            }
        });
    }

    let tray = builder.build(app)?;
    // Tauri's `Image` conversion passes scale 1.0 to `tray-icon`, which caps
    // the 34x36 Retina bitmap at the 22pt menu-bar thickness instead of 18pt.
    #[cfg(target_os = "macos")]
    {
        let is_template = config.is_template;
        let set_icon = tray
            .with_inner_tray_icon(move |inner| {
                if is_template {
                    inner.set_icon_templated(Some(scaled_icon))
                } else {
                    inner.set_icon(Some(scaled_icon))
                }
            })
            .and_then(|result| result.map_err(|error| tauri::Error::Anyhow(error.into())));
        if let Err(error) = set_icon {
            drop(app.remove_tray_by_id(TRAY_ID));
            return Err(error);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = tray;
    Ok(live)
}

/// The peach on its own; the app icon's square plate stays out of the tray.
/// On macOS, the 36 px template matches the 18 pt status item at Retina scale.
/// Linux panels choose their own icon size, so they get the largest bitmap.
/// On Windows, a tray icon is 16 px at 100% display scale, and each file is the vector
/// logo drawn at exactly the size its scale asks for, because an icon of
/// another size is resized by Windows into a blur. The notification area sits
/// on the primary monitor, so that monitor's scale decides.
fn icon_for_scale(scale: f64) -> Image<'static> {
    if cfg!(target_os = "macos") {
        return include_image!("./icons/tray/macos.png");
    }
    if cfg!(target_os = "linux") {
        return include_image!("./icons/tray/48.png");
    }
    if scale <= 1.0 {
        include_image!("./icons/tray/16.png")
    } else if scale <= 1.25 {
        include_image!("./icons/tray/20.png")
    } else if scale <= 1.5 {
        include_image!("./icons/tray/24.png")
    } else if scale <= 1.75 {
        include_image!("./icons/tray/28.png")
    } else if scale <= 2.0 {
        include_image!("./icons/tray/32.png")
    } else if scale <= 2.5 {
        include_image!("./icons/tray/40.png")
    } else {
        include_image!("./icons/tray/48.png")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taskbar_progress_maps_every_app_state_and_progress_value() {
        assert_eq!(
            taskbar_progress(AppState::Idle, None),
            TaskbarProgress::NONE
        );
        assert_eq!(
            taskbar_progress(AppState::Idle, Some(50)),
            TaskbarProgress::NONE
        );
        assert_eq!(
            taskbar_progress(AppState::Transferring, Some(0)),
            TaskbarProgress {
                status: TaskbarProgressStatus::Normal,
                progress: Some(0),
            }
        );
        assert_eq!(
            taskbar_progress(AppState::Transferring, Some(42)),
            TaskbarProgress {
                status: TaskbarProgressStatus::Normal,
                progress: Some(42),
            }
        );
        assert_eq!(
            taskbar_progress(AppState::Transferring, Some(150)),
            TaskbarProgress {
                status: TaskbarProgressStatus::Normal,
                progress: Some(100),
            }
        );
        assert_eq!(
            taskbar_progress(AppState::Transferring, None),
            TaskbarProgress {
                status: TaskbarProgressStatus::Indeterminate,
                progress: None,
            }
        );
        assert_eq!(
            taskbar_progress(AppState::Paused, Some(42)),
            TaskbarProgress {
                status: TaskbarProgressStatus::Paused,
                progress: Some(42),
            }
        );
        assert_eq!(
            taskbar_progress(AppState::Paused, Some(0)),
            TaskbarProgress {
                status: TaskbarProgressStatus::Paused,
                progress: Some(100),
            }
        );
        assert_eq!(
            taskbar_progress(AppState::Paused, None),
            TaskbarProgress {
                status: TaskbarProgressStatus::Paused,
                progress: Some(100),
            }
        );
        assert_eq!(
            taskbar_progress(AppState::Error, Some(42)),
            TaskbarProgress {
                status: TaskbarProgressStatus::Error,
                progress: Some(42),
            }
        );
        assert_eq!(
            taskbar_progress(AppState::Error, Some(0)),
            TaskbarProgress {
                status: TaskbarProgressStatus::Error,
                progress: Some(100),
            }
        );
        assert_eq!(
            taskbar_progress(AppState::Error, None),
            TaskbarProgress {
                status: TaskbarProgressStatus::Error,
                progress: Some(100),
            }
        );
    }

    #[test]
    fn user_attention_triggers_only_on_transferring_to_idle() {
        let states = [
            AppState::Idle,
            AppState::Transferring,
            AppState::Paused,
            AppState::Error,
        ];
        for previous in states {
            for next in states {
                let expected = previous == AppState::Transferring && next == AppState::Idle;
                assert_eq!(
                    should_request_attention(previous, next),
                    expected,
                    "{previous:?} -> {next:?}"
                );
            }
        }
    }

    #[test]
    fn taskbar_attention_checks_focus_across_main_and_child_windows() {
        assert!(any_window_focused_from([
            ("main", Some(false)),
            ("confirmation", Some(true)),
        ]));
        assert!(any_window_focused_from([("main", Some(true))]));
        assert!(any_window_focused_from([("main", None)]));
        assert!(!any_window_focused_from([
            ("main", Some(false)),
            ("confirmation", Some(false)),
        ]));
        assert!(!any_window_focused_from([
            ("main", Some(false)),
            ("confirmation", None),
        ]));
    }

    #[test]
    fn linux_secondary_activation_restores_without_changing_other_mouse_actions() {
        for (linux, button, state, expected) in [
            (true, MouseButton::Middle, MouseButtonState::Up, true),
            (false, MouseButton::Middle, MouseButtonState::Up, false),
            (true, MouseButton::Left, MouseButtonState::Up, true),
            (false, MouseButton::Left, MouseButtonState::Up, true),
            (true, MouseButton::Right, MouseButtonState::Up, false),
            (false, MouseButton::Right, MouseButtonState::Up, false),
            (true, MouseButton::Middle, MouseButtonState::Down, false),
            (true, MouseButton::Left, MouseButtonState::Down, false),
        ] {
            assert_eq!(restores_on_click(button, state, linux), expected);
        }
    }

    #[test]
    fn tray_icon_dimensions_match_platform_conventions() {
        for (scale, size) in [
            (1.0, 16),
            (1.25, 20),
            (1.5, 24),
            (1.75, 28),
            (2.0, 32),
            (2.5, 40),
            (3.0, 48),
            (4.0, 48),
        ] {
            let icon = icon_for_scale(scale);
            let expected_dimensions = if cfg!(target_os = "macos") {
                (34, 36)
            } else if cfg!(target_os = "linux") {
                (48, 48)
            } else {
                (size, size)
            };
            assert_eq!(
                (icon.width(), icon.height()),
                expected_dimensions,
                "at scale {scale}"
            );
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_tray_icon_scales_to_18pt_menu_bar_height() {
        let icon = icon_for_scale(2.0);
        assert_eq!(
            (
                f64::from(icon.width()) / MACOS_ICON_SCALE_FACTOR,
                f64::from(icon.height()) / MACOS_ICON_SCALE_FACTOR,
            ),
            (17.0, 18.0)
        );
        macos_scaled_icon(&icon).expect("macOS Retina tray icon should build with 2x scale");
    }

    #[test]
    fn tray_icon_configuration_matches_platform_conventions() {
        let macos = tray_icon_config(true, false);
        assert!(!macos.keep_registered);
        assert!(
            macos.is_template,
            "macOS menu bar extra must be a template icon"
        );
        assert!(
            macos.show_menu_on_left_click,
            "macOS left click must open menu"
        );
        assert!(
            !macos.restore_on_left_click,
            "macOS left click should not restore window directly"
        );

        let windows = tray_icon_config(false, false);
        assert!(!windows.keep_registered);
        assert!(!windows.is_template, "Windows tray icon is not a template");
        assert!(
            !windows.show_menu_on_left_click,
            "Windows left click does not show menu (right click does)"
        );
        assert!(
            windows.restore_on_left_click,
            "Windows left click restores window"
        );

        let linux = tray_icon_config(false, true);
        assert!(
            linux.keep_registered,
            "Linux reuses its status notifier after Show FTPeach"
        );
        assert!(
            !linux.show_menu_on_left_click,
            "Linux right click opens the menu"
        );
        assert!(
            linux.restore_on_left_click,
            "Linux left click restores the window"
        );
    }

    #[test]
    fn tray_state_atomic_flags_follow_settings_snapshots() {
        let state = TrayState::default();
        assert!(!state.close_to_tray());
        assert!(!state.minimize_to_tray());

        let enabled: crate::store::JsonMap = serde_json::from_value(serde_json::json!({
            "closeToTray": true,
            "minimizeToTray": true
        }))
        .unwrap();
        state.apply_settings(&enabled);
        assert!(state.close_to_tray());
        assert!(state.minimize_to_tray());

        // Missing or non-boolean keys default back to false.
        let mixed: crate::store::JsonMap = serde_json::from_value(serde_json::json!({
            "closeToTray": "yes",
            "minimizeToTray": false
        }))
        .unwrap();
        state.apply_settings(&mixed);
        assert!(!state.close_to_tray());
        assert!(!state.minimize_to_tray());
    }
}
