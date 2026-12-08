//! Direct WinRT `ToastNotification` delivery on Windows.
//!
//! Keeps the active `ToastNotification` alive in managed state so clicking the
//! toast from Action Center restores FTPeach reliably, replaces prior transfer
//! cards under a stable `Tag`/`Group`, skips delivery silently when Windows
//! notifications are disabled, and clears delivered cards when FTPeach regains
//! focus.

use super::{APP_USER_MODEL_ID, any_window_focused, handle_notification_action, packaged_aumid};
use std::sync::{Mutex, MutexGuard, PoisonError};
use tauri::{AppHandle, Manager};
use windows::{
    Data::Xml::Dom::XmlDocument,
    Foundation::TypedEventHandler,
    UI::Notifications::{
        NotificationSetting, ToastDismissalReason, ToastDismissedEventArgs, ToastFailedEventArgs,
        ToastNotification, ToastNotificationManager,
    },
    Win32::{
        Foundation::RPC_E_CHANGED_MODE,
        System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize},
    },
    core::{HSTRING, Ref},
};

const TOAST_TAG: &str = "transfers";
const TOAST_GROUP: &str = "transfers";

struct ComGuard(bool);

impl ComGuard {
    fn init_mta() -> Result<Self, String> {
        // SAFETY: standard per-thread COM apartment initialization.
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr.is_ok() {
            Ok(Self(true))
        } else if hr == RPC_E_CHANGED_MODE {
            // Already initialized on this thread in another apartment; WinRT
            // calls still work and we must not call CoUninitialize for it.
            Ok(Self(false))
        } else {
            Err(format!("CoInitializeEx failed: {hr}"))
        }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: balances the successful CoInitializeEx on this thread.
            unsafe { CoUninitialize() };
        }
    }
}

struct ActiveToast {
    generation: u64,
    toast: ToastNotification,
    activated_token: i64,
    dismissed_token: i64,
    failed_token: i64,
}

impl ActiveToast {
    fn detach(self) {
        let _ = self.toast.RemoveActivated(self.activated_token);
        let _ = self.toast.RemoveDismissed(self.dismissed_token);
        let _ = self.toast.RemoveFailed(self.failed_token);
    }
}

struct NotificationState {
    generation: u64,
    active: Option<ActiveToast>,
    /// Starts `true` so the first window focus clears any card left over from
    /// a previous session; set `true` when showing a toast and reset once
    /// `History.RemoveGroup*` succeeds for the latest generation.
    needs_clear: bool,
}

impl Default for NotificationState {
    fn default() -> Self {
        Self {
            generation: 0,
            active: None,
            needs_clear: true,
        }
    }
}

impl NotificationState {
    fn next_generation(&mut self) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.generation
    }

    fn begin_clear(&mut self) -> Option<(u64, Option<ActiveToast>)> {
        if !self.needs_clear && self.active.is_none() {
            return None;
        }
        let clear_gen = self.next_generation();
        let active = self.active.take();
        Some((clear_gen, active))
    }

    fn finish_clear(&mut self, clear_gen: u64) {
        if self.generation == clear_gen {
            self.needs_clear = false;
        }
    }
}

/// Managed Windows notification state.
///
/// Lock order is strictly `op_lock` -> `state`. WinRT event callbacks and the
/// synchronous `clear_delivered` entry point acquire only `state` (never
/// `op_lock`), and `ActiveToast::detach` is always called after releasing
/// `state`.
#[derive(Default)]
struct WindowsNotifications {
    op_lock: Mutex<()>,
    state: Mutex<NotificationState>,
}

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}

fn release_if_generation(app: &AppHandle, generation: u64) {
    let released = {
        let Some(notifications) = app.try_state::<WindowsNotifications>() else {
            return;
        };
        let mut inner = lock(&notifications.state);
        if inner
            .active
            .as_ref()
            .is_some_and(|toast| toast.generation == generation)
        {
            inner.active.take()
        } else {
            None
        }
    };
    if let Some(active) = released {
        active.detach();
    }
}

fn should_release_on_dismiss(reason: Option<ToastDismissalReason>) -> bool {
    // `TimedOut` means the banner left the screen and moved into Action Center;
    // keep the notification alive so clicking it there still triggers Activated.
    reason != Some(ToastDismissalReason::TimedOut)
}

fn is_disabled_setting(setting: NotificationSetting) -> bool {
    setting != NotificationSetting::Enabled
}

fn escape_xml(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            // Strip XML 1.0 invalid control characters while preserving tab/LF/CR.
            c if c.is_control() && !matches!(c, '\t' | '\n' | '\r') => {}
            c => escaped.push(c),
        }
    }
    escaped
}

fn build_toast_xml(title: &str, body: &str) -> String {
    let title = escape_xml(title);
    let body = escape_xml(body);
    if body.is_empty() {
        format!(
            r#"<toast duration="short"><visual><binding template="ToastGeneric"><text id="1">{title}</text></binding></visual></toast>"#
        )
    } else {
        format!(
            r#"<toast duration="short"><visual><binding template="ToastGeneric"><text id="1">{title}</text><text id="2">{body}</text></binding></visual></toast>"#
        )
    }
}

/// Initializes managed Windows notification state synchronously and registers
/// the unpackaged HKCU AppUserModelID in the background so Windows shows
/// FTPeach's name and icon without blocking startup.
pub fn register_identity(app: &AppHandle) {
    app.manage(WindowsNotifications::default());
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        super::register_windows_registry_identity(&handle);
    });
}

/// Shows a Windows toast under FTPeach's AUMID and retains its COM instance
/// until clicked, explicitly dismissed, replaced, or cleared on focus.
pub fn show(app: &AppHandle, title: &str, body: &str) -> Result<(), String> {
    let Some(notifications) = app.try_state::<WindowsNotifications>() else {
        return Err("Windows notification state is not initialized".into());
    };
    let _op = lock(&notifications.op_lock);
    if any_window_focused(app) {
        return Ok(());
    }

    let _com = ComGuard::init_mta()?;

    let notifier = if packaged_aumid().is_some() {
        ToastNotificationManager::CreateToastNotifier()
    } else {
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_USER_MODEL_ID))
    }
    .map_err(|error| error.to_string())?;

    match notifier.Setting() {
        Ok(setting) if is_disabled_setting(setting) => {
            log::debug!("skipping Windows toast: notifications disabled ({setting:?})");
            return Ok(());
        }
        Ok(_) => {}
        Err(error) => {
            log::debug!("could not query Windows notification setting: {error}");
        }
    }

    let doc = XmlDocument::new().map_err(|error| error.to_string())?;
    doc.LoadXml(&HSTRING::from(build_toast_xml(title, body)))
        .map_err(|error| error.to_string())?;

    let toast =
        ToastNotification::CreateToastNotification(&doc).map_err(|error| error.to_string())?;
    toast
        .SetTag(&HSTRING::from(TOAST_TAG))
        .map_err(|error| error.to_string())?;
    toast
        .SetGroup(&HSTRING::from(TOAST_GROUP))
        .map_err(|error| error.to_string())?;

    let generation = lock(&notifications.state).next_generation();

    let app_for_activate = app.clone();
    let activated_token = toast
        .Activated(&TypedEventHandler::new(move |_, _| {
            release_if_generation(&app_for_activate, generation);
            handle_notification_action(&app_for_activate);
            Ok(())
        }))
        .map_err(|error| error.to_string())?;

    let app_for_dismiss = app.clone();
    let dismissed_token = match toast.Dismissed(&TypedEventHandler::new(
        move |_, args: Ref<'_, ToastDismissedEventArgs>| {
            let reason = args.as_ref().and_then(|event| event.Reason().ok());
            if should_release_on_dismiss(reason) {
                release_if_generation(&app_for_dismiss, generation);
            }
            Ok(())
        },
    )) {
        Ok(token) => token,
        Err(error) => {
            let _ = toast.RemoveActivated(activated_token);
            return Err(error.to_string());
        }
    };

    let app_for_fail = app.clone();
    let failed_token = match toast.Failed(&TypedEventHandler::new(
        move |_, args: Ref<'_, ToastFailedEventArgs>| {
            if let Some(code) = args.as_ref().and_then(|event| event.ErrorCode().ok()) {
                log::debug!("Windows toast failed asynchronously: {code}");
            }
            release_if_generation(&app_for_fail, generation);
            Ok(())
        },
    )) {
        Ok(token) => token,
        Err(error) => {
            let _ = toast.RemoveActivated(activated_token);
            let _ = toast.RemoveDismissed(dismissed_token);
            return Err(error.to_string());
        }
    };

    let active = ActiveToast {
        generation,
        toast: toast.clone(),
        activated_token,
        dismissed_token,
        failed_token,
    };

    if any_window_focused(app) {
        active.detach();
        return Ok(());
    }

    let previous = {
        let mut inner = lock(&notifications.state);
        if inner.generation != generation {
            // `clear_delivered` ran while handlers were being attached.
            drop(inner);
            active.detach();
            return Ok(());
        }
        inner.needs_clear = true;
        inner.active.replace(active)
    };
    if let Some(previous) = previous {
        previous.detach();
    }

    if let Err(error) = notifier.Show(&toast) {
        release_if_generation(app, generation);
        return Err(error.to_string());
    }
    Ok(())
}

/// Removes FTPeach's transfer toast card from Action Center once the user
/// focuses or activates the window.
pub fn clear_delivered(app: &AppHandle) {
    let Some((clear_gen, active)) = app
        .try_state::<WindowsNotifications>()
        .and_then(|notifications| lock(&notifications.state).begin_clear())
    else {
        return;
    };
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(notifications) = handle.try_state::<WindowsNotifications>() else {
            return;
        };
        let _op = lock(&notifications.op_lock);
        let _com = match ComGuard::init_mta() {
            Ok(guard) => guard,
            Err(error) => {
                log::debug!("could not initialize COM to clear Windows toasts: {error}");
                return;
            }
        };
        if let Some(active) = active {
            active.detach();
        }
        if lock(&notifications.state).generation != clear_gen {
            // Superseded by a newer `show` or `clear_delivered`; leave it intact.
            return;
        }
        let result = (|| -> windows::core::Result<()> {
            let history = ToastNotificationManager::History()?;
            let group = HSTRING::from(TOAST_GROUP);
            if packaged_aumid().is_some() {
                history.RemoveGroup(&group)
            } else {
                history.RemoveGroupWithId(&group, &HSTRING::from(APP_USER_MODEL_ID))
            }
        })();
        match result {
            Ok(()) => {
                lock(&notifications.state).finish_clear(clear_gen);
            }
            Err(error) => {
                log::debug!("could not clear delivered Windows notifications: {error}");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toast_xml_escapes_special_characters_and_strips_invalid_control_chars() {
        let xml = build_toast_xml("A & <B> \"C\"", "it's\x00\x07\tok\nline2");
        assert_eq!(
            xml,
            r#"<toast duration="short"><visual><binding template="ToastGeneric"><text id="1">A &amp; &lt;B&gt; &quot;C&quot;</text><text id="2">it&apos;s	ok
line2</text></binding></visual></toast>"#
        );

        let _com = ComGuard::init_mta().unwrap();
        let doc = XmlDocument::new().unwrap();
        doc.LoadXml(&HSTRING::from(xml)).unwrap();
    }

    #[test]
    fn toast_xml_matches_expected_inner_text_and_handles_empty_body() {
        let xml = build_toast_xml("Transfer Complete", "3 files transferred");
        let _com = ComGuard::init_mta().unwrap();
        let doc = XmlDocument::new().unwrap();
        doc.LoadXml(&HSTRING::from(xml)).unwrap();
        assert_eq!(
            doc.InnerText().unwrap().to_string(),
            "Transfer Complete3 files transferred"
        );

        let title_only = build_toast_xml("Transfer Complete", "");
        assert!(!title_only.contains(r#"id="2""#));
        let doc2 = XmlDocument::new().unwrap();
        doc2.LoadXml(&HSTRING::from(title_only)).unwrap();
        assert_eq!(doc2.InnerText().unwrap().to_string(), "Transfer Complete");
    }

    #[test]
    fn dismissal_keeps_toast_alive_on_timeout_and_releases_on_explicit_dismiss() {
        assert!(!should_release_on_dismiss(Some(
            ToastDismissalReason::TimedOut
        )));
        assert!(should_release_on_dismiss(Some(
            ToastDismissalReason::UserCanceled
        )));
        assert!(should_release_on_dismiss(Some(
            ToastDismissalReason::ApplicationHidden
        )));
        assert!(should_release_on_dismiss(None));
    }

    #[test]
    fn disabled_notification_settings_are_detected_for_silent_skip() {
        assert!(!is_disabled_setting(NotificationSetting::Enabled));
        assert!(is_disabled_setting(
            NotificationSetting::DisabledForApplication
        ));
        assert!(is_disabled_setting(NotificationSetting::DisabledForUser));
        assert!(is_disabled_setting(
            NotificationSetting::DisabledByGroupPolicy
        ));
        assert!(is_disabled_setting(NotificationSetting::DisabledByManifest));
    }

    #[test]
    fn clear_state_retries_until_succeeded_and_respects_newer_generations() {
        let mut state = NotificationState::default();
        assert!(state.needs_clear);

        // Failed clear leaves needs_clear = true so the next focus retries.
        let (first_gen, active) = state.begin_clear().unwrap();
        assert!(active.is_none());
        assert!(state.needs_clear);

        // Successful clear for the current generation resets needs_clear.
        let (second_gen, _) = state.begin_clear().unwrap();
        assert_ne!(first_gen, second_gen);
        // Stale completion from first_gen must not clear needs_clear.
        state.finish_clear(first_gen);
        assert!(state.needs_clear);
        state.finish_clear(second_gen);
        assert!(!state.needs_clear);
        assert!(state.begin_clear().is_none());

        // A newer show advances generation so an older clear cannot reset it.
        state.needs_clear = true;
        let (clear_gen, _) = state.begin_clear().unwrap();
        let show_gen = state.next_generation();
        assert_ne!(clear_gen, show_gen);
        state.finish_clear(clear_gen);
        assert!(state.needs_clear);
    }
}
