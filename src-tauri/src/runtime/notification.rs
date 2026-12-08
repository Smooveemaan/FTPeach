//! Delivers transfer notifications under the application's desktop identity.
//! Windows uses WinRT `ToastNotification` directly, macOS uses
//! `UNUserNotificationCenter` directly, and Linux tracks D-Bus actions and
//! activation tokens.
use tauri::AppHandle;

/// Must stay equal to `identifier` in `tauri.conf.json` — the installed app's
/// identity is derived from that field, and a toast sent under any other id is
/// one Windows cannot tie back to FTPeach. `notification_tests` holds the two
/// together.
#[allow(dead_code)]
pub const APP_USER_MODEL_ID: &str = "com.smooveemaan.ftpeach";

/// The icon Windows puts on the toast, as it is named among the bundle
/// resources in `tauri.conf.json`. It has to be a file on disk rather than the
/// icon compiled into the exe, because the registration below points at it by
/// path.
///
/// It is the multi-resolution `.ico` rather than one large `.png`, and that is
/// the difference between a crisp icon and a smeared one. Windows draws this
/// at roughly 16-24 px; handed a single 256 px bitmap it shrinks the image
/// itself, and that reduction breaks the peach's thin outline into speckles.
#[cfg_attr(not(windows), allow(dead_code))]
pub const ICON_RESOURCE: &str = "icons/app-icon.ico";

/// Returns `true` when any open FTPeach window currently holds focus.
#[cfg(any(windows, target_os = "macos"))]
pub(super) fn any_window_focused(app: &AppHandle) -> bool {
    use tauri::Manager;

    app.webview_windows()
        .values()
        .any(|window| window.is_focused().unwrap_or(false))
}

/// The package AUMID (`<PackageFamilyName>!FTPeach`) when running inside an
/// MSIX package, or `None` for unpackaged installs and portable copies.
/// Packaged apps get their notification name and icon from `AppxManifest.xml`
/// and must post toasts under that package AUMID rather than an HKCU key.
#[cfg(windows)]
pub(crate) fn packaged_aumid() -> Option<&'static str> {
    use ::windows::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS};
    use ::windows::Win32::Storage::Packaging::Appx::GetCurrentApplicationUserModelId;
    use ::windows::core::PWSTR;
    use std::sync::OnceLock;

    static AUMID: OnceLock<Option<String>> = OnceLock::new();
    AUMID
        .get_or_init(|| {
            let mut len = 0u32;
            // SAFETY: null buffer with length 0 is the documented size query.
            let first = unsafe { GetCurrentApplicationUserModelId(&mut len, None) };
            if first != ERROR_INSUFFICIENT_BUFFER || len == 0 {
                return None;
            }
            let mut buffer = vec![0u16; len as usize];
            // SAFETY: `buffer` has space for `len` UTF-16 code units including NUL.
            let second = unsafe {
                GetCurrentApplicationUserModelId(&mut len, Some(PWSTR(buffer.as_mut_ptr())))
            };
            if second != ERROR_SUCCESS {
                return None;
            }
            let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
            let aumid = String::from_utf16_lossy(&buffer[..end]);
            (!aumid.is_empty()).then_some(aumid)
        })
        .as_deref()
}

/// Teaches Windows who [`APP_USER_MODEL_ID`] is, so the toast carries
/// FTPeach's name and icon instead of an anonymous or borrowed identity.
///
/// Best-effort by design: a machine that refuses the write still gets its
/// notifications, just plainer ones, which is no reason to fail startup.
#[cfg(windows)]
fn register_windows_registry_identity(app: &AppHandle) {
    if packaged_aumid().is_some() {
        return;
    }
    let _guard = IDENTITY_REGISTRY_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if IDENTITY_UNREGISTERED.load(std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    use tauri::Manager;
    use tauri::path::BaseDirectory;

    let key = match windows_registry::CURRENT_USER.create(identity_key(APP_USER_MODEL_ID)) {
        Ok(key) => key,
        Err(error) => {
            log::warn!("could not register the notification identity: {error}");
            return;
        }
    };
    if let Err(error) = key.set_string("DisplayName", "FTPeach") {
        log::warn!("could not name FTPeach on its notifications: {error}");
    }
    // Without this the app is missing from Settings > Notifications, which is
    // where a user who wants FTPeach quiet at the OS level goes looking.
    if let Err(error) = key.set_u32("ShowInSettings", 1) {
        log::warn!("could not list FTPeach in the notification settings: {error}");
    }
    match app.path().resolve(ICON_RESOURCE, BaseDirectory::Resource) {
        Ok(icon) => {
            if let Err(error) = key.set_string("IconUri", icon_uri(&icon)) {
                log::warn!("could not set the notification icon: {error}");
            }
        }
        Err(error) => log::warn!("could not locate the notification icon: {error}"),
    }
}

#[cfg(windows)]
fn identity_key(id: &str) -> String {
    format!("Software\\Classes\\AppUserModelId\\{id}")
}

/// Where the installer records an installed FTPeach for this Windows user.
#[cfg(windows)]
const INSTALLED_COPY_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\FTPeach";

/// Serializes background AUMID registration with exit-time cleanup so a fast
/// portable exit cannot leave the registry key recreated after `unregister_identity`.
#[cfg(windows)]
static IDENTITY_REGISTRY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(windows)]
static IDENTITY_UNREGISTERED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Set once a portable update has started the new version: that process
/// registers the identity for itself, and this one must not take it away
/// while exiting.
#[cfg(windows)]
static IDENTITY_HANDED_OVER: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Leaves the portable notification identity registered for its new process.
#[cfg(windows)]
pub fn hand_identity_over() {
    IDENTITY_HANDED_OVER.store(true, std::sync::atomic::Ordering::SeqCst);
}

/// Takes the registration back out when a portable copy exits, so it leaves
/// nothing on the computer. Windows has no file-based way to name an
/// unpackaged program on its toasts, so the key exists while FTPeach runs. An
/// installed copy uses the same id; with one present the key stays.
#[cfg(windows)]
pub fn unregister_identity() {
    if packaged_aumid().is_some() {
        return;
    }
    IDENTITY_UNREGISTERED.store(true, std::sync::atomic::Ordering::SeqCst);
    let _guard = IDENTITY_REGISTRY_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if !IDENTITY_HANDED_OVER.load(std::sync::atomic::Ordering::SeqCst) {
        remove_identity_unless_installed(APP_USER_MODEL_ID, INSTALLED_COPY_KEY);
    }
}

#[cfg(windows)]
fn remove_identity_unless_installed(id: &str, installed_copy_key: &str) {
    use windows_registry::CURRENT_USER;
    if CURRENT_USER.open(installed_copy_key).is_err() {
        // Already gone is the state this is after, so the result is not checked.
        let _ = CURRENT_USER.remove_tree(identity_key(id));
    }
}

#[cfg(not(windows))]
pub fn unregister_identity() {}

/// Tauri resolves resources to a canonicalized path, which on Windows carries
/// the `\\?\` verbatim prefix. The shell reads `IconUri` with its ordinary
/// path handling and draws no icon at all for a prefixed one, so it comes off
/// here.
#[cfg(windows)]
fn icon_uri(path: &std::path::Path) -> String {
    let text = path.to_string_lossy();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_string()
}

/// What action clicking a notification triggers.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum NotificationClickAction {
    /// Restore the window from hidden/tray state and bring it to the foreground.
    RestoreWindow,
}

/// Determines what action to take when a notification is clicked.
pub fn notification_click_action() -> NotificationClickAction {
    NotificationClickAction::RestoreWindow
}

#[cfg(windows)]
mod windows;

#[cfg(windows)]
pub use windows::{clear_delivered, register_identity, show};

#[cfg(any(target_os = "macos", test))]
mod macos;

#[cfg(target_os = "macos")]
pub use macos::{clear_delivered, register_identity, show};

#[cfg(target_os = "linux")]
mod linux;

#[cfg(target_os = "linux")]
pub use linux::{clear_delivered, register_identity, show};

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub fn register_identity(_app: &AppHandle) {}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub fn show(_app: &AppHandle, _title: &str, _body: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub fn clear_delivered(_app: &AppHandle) {}

/// Brings the main window back and focuses it when a notification is clicked or activated.
pub fn handle_notification_action(app: &AppHandle) {
    match notification_click_action() {
        NotificationClickAction::RestoreWindow => {
            crate::runtime::tray::restore(app);
            clear_delivered(app);
        }
    }
}

#[cfg(test)]
#[path = "notification_tests.rs"]
mod tests;
