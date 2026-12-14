pub(crate) mod app_log;
pub(crate) mod app_menu;
#[cfg(windows)]
pub(crate) mod browser_keys;
pub(crate) mod dock;
#[cfg(target_os = "linux")]
pub(crate) mod linux_window_frame;
pub(crate) mod log_emitter;
pub(crate) mod log_messages;
pub(crate) mod notification;
pub(crate) mod sensitive_plugin;
pub(crate) mod session_lock;
pub(crate) mod settings_apply;
pub(crate) mod shutdown;
pub(crate) mod sleep_guard;
pub(crate) mod tray;
pub(crate) mod update_staging;
pub(crate) mod updater;
pub(crate) mod vault_auto_lock;
pub(crate) mod window_bounds;
#[cfg(windows)]
pub(crate) mod window_resize;
pub(crate) mod window_scale;
pub(crate) mod window_zoom;

pub(crate) mod confirmation_window;
#[cfg(feature = "smoke-test")]
pub(crate) mod e2e_browser;
#[cfg(feature = "smoke-test")]
pub(crate) mod e2e_control;
pub(crate) mod file_dialog;
pub(crate) mod startup;
pub(crate) mod startup_appearance;
pub(crate) mod startup_prefetch;
#[cfg(any(target_os = "linux", test))]
pub(crate) mod system_theme;
