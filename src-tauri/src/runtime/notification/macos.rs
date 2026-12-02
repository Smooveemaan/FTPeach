//! Direct `UNUserNotificationCenter` delivery on macOS.
//!
//! Guards against unbundled binaries (`cargo test`, CLI runs) so accessing
//! `UNUserNotificationCenter` never throws an Objective-C exception, strongly
//! retains a `UNUserNotificationCenterDelegate` to handle clicks and suppress
//! foreground banners when any FTPeach window is focused, requests notification
//! authorization lazily without blocking transfer completion, skips delivery
//! silently when denied, replaces prior transfer cards under a stable
//! identifier, and clears delivered cards when FTPeach regains focus.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const TRANSFER_NOTIFICATION_ID: &str = "transfers";

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AuthorizationAction {
    Deliver,
    RequestPermission,
    SkipDenied,
}

/// Returns `true` only when the process runs from a macOS `.app` bundle with a
/// non-empty bundle identifier. Calling `UNUserNotificationCenter` outside a
/// bundle throws `NSInternalInconsistencyException` and aborts the process.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_app_bundle(bundle_id: Option<&str>, bundle_path: &str) -> bool {
    let has_id = bundle_id.is_some_and(|id| !id.trim().is_empty());
    let path = bundle_path.trim_end_matches('/');
    has_id
        && Path::new(path)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
}

/// Maps `UNAuthorizationStatus` raw values (`NSInteger`) to our delivery action.
///
/// Raw values: `0 = NotDetermined`, `1 = Denied`, `2 = Authorized`,
/// `3 = Provisional`, `4 = Ephemeral`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn authorization_action(status: isize) -> AuthorizationAction {
    match status {
        0 => AuthorizationAction::RequestPermission,
        1 => AuthorizationAction::SkipDenied,
        _ => AuthorizationAction::Deliver,
    }
}

/// Lock-free generation tracker for whether delivered notifications may need to
/// be cleared on window focus.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
struct ClearTracker {
    /// Starts at 1 so the first window focus clears any card left over from a
    /// previous session.
    show_gen: AtomicU64,
    cleared_gen: AtomicU64,
}

impl Default for ClearTracker {
    fn default() -> Self {
        Self {
            show_gen: AtomicU64::new(1),
            cleared_gen: AtomicU64::new(0),
        }
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl ClearTracker {
    fn mark_shown(&self) {
        self.show_gen.fetch_add(1, Ordering::AcqRel);
    }

    fn take_clear_needed(&self) -> bool {
        let current = self.show_gen.load(Ordering::Acquire);
        let previous = self.cleared_gen.fetch_max(current, Ordering::AcqRel);
        previous < current
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
struct PendingNotification {
    generation: u64,
    title: String,
    body: String,
}

/// Coordinates a single in-flight `requestAuthorizationWithOptions` prompt with
/// the latest transfer summary waiting for the user's answer.
///
/// A monotonic `generation` ensures that if a newer delivery or window focus
/// occurs before the post-authorization task runs, the stale pre-authorization
/// summary is discarded instead of overwriting newer state.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Default)]
struct AuthPromptState {
    generation: u64,
    in_flight: bool,
    pending: Option<PendingNotification>,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl AuthPromptState {
    fn bump_generation(&mut self) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.generation
    }

    /// Stores the latest notification to deliver if authorization succeeds and
    /// returns `true` when the caller should start the OS authorization prompt.
    fn queue_for_authorization(&mut self, title: String, body: String) -> bool {
        let generation = self.bump_generation();
        self.pending = Some(PendingNotification {
            generation,
            title,
            body,
        });
        if self.in_flight {
            false
        } else {
            self.in_flight = true;
            true
        }
    }

    fn finish_authorization(&mut self) -> Option<PendingNotification> {
        self.in_flight = false;
        self.pending.take()
    }

    /// Discards any pending pre-authorization notification and advances the
    /// generation so an already-dispatched post-authorization task will skip.
    fn invalidate_pending(&mut self) {
        self.bump_generation();
        self.pending = None;
    }

    fn is_current(&self, generation: u64) -> bool {
        self.generation == generation
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::super::{any_window_focused, handle_notification_action};
    use super::{
        AuthPromptState, AuthorizationAction, ClearTracker, TRANSFER_NOTIFICATION_ID,
        authorization_action, is_app_bundle,
    };
    use block2::{DynBlock, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{AnyThread, DefinedClass, define_class, msg_send};
    use objc2_foundation::{NSArray, NSBundle, NSError, NSString, ns_string};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent,
        UNNotification, UNNotificationDismissActionIdentifier, UNNotificationPresentationOptions,
        UNNotificationRequest, UNNotificationResponse, UNNotificationSettings, UNNotificationSound,
        UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use std::ptr::NonNull;
    use std::sync::{Mutex, MutexGuard, PoisonError, mpsc};
    use std::time::Duration;
    use tauri::{AppHandle, Manager};

    const CALLBACK_TIMEOUT: Duration = Duration::from_secs(10);

    fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
        value.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn has_app_bundle() -> bool {
        let bundle = NSBundle::mainBundle();
        let bundle_id = bundle.bundleIdentifier().map(|id| id.to_string());
        let bundle_path = bundle.bundlePath().to_string();
        is_app_bundle(bundle_id.as_deref(), &bundle_path)
    }

    fn error_description(error: *mut NSError) -> Option<String> {
        // SAFETY: UserNotifications passes either null or a valid NSError
        // pointer for the duration of the completion handler.
        unsafe { error.as_ref() }.map(|err| err.localizedDescription().to_string())
    }

    define_class!(
        // SAFETY:
        // - `NSObject` has no subclassing requirements.
        // - `NotificationDelegate` does not implement `Drop`.
        #[unsafe(super(NSObject))]
        #[ivars = AppHandle]
        struct NotificationDelegate;

        unsafe impl NSObjectProtocol for NotificationDelegate {}

        unsafe impl UNUserNotificationCenterDelegate for NotificationDelegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present_notification(
                &self,
                _center: &UNUserNotificationCenter,
                _notification: &UNNotification,
                completion_handler: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                let options = if any_window_focused(self.ivars()) {
                    UNNotificationPresentationOptions::empty()
                } else {
                    UNNotificationPresentationOptions::Banner
                        | UNNotificationPresentationOptions::List
                        | UNNotificationPresentationOptions::Sound
                };
                completion_handler.call((options,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive_notification_response(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                completion_handler: &DynBlock<dyn Fn()>,
            ) {
                let action = response.actionIdentifier();
                // SAFETY: Constant exported by UserNotifications.framework.
                let dismissed =
                    action.isEqualToString(unsafe { UNNotificationDismissActionIdentifier });
                if !dismissed {
                    handle_notification_action(self.ivars());
                }
                completion_handler.call(());
            }
        }
    );

    impl NotificationDelegate {
        fn new(app: AppHandle) -> Retained<Self> {
            let this = Self::alloc().set_ivars(app);
            // SAFETY: `NSObject`'s `init` is the designated initializer and `ivars` is set.
            unsafe { msg_send![super(this), init] }
        }
    }

    /// Managed macOS notification state.
    ///
    /// `op_lock` serializes `show()` and post-authorization deliveries only;
    /// `clear_delivered()` and UserNotifications delegate/completion callbacks
    /// never acquire `op_lock`, avoiding any deadlock with UserNotifications
    /// dispatch queues or the main thread.
    struct MacosNotifications {
        op_lock: Mutex<()>,
        auth_prompt: Mutex<AuthPromptState>,
        clear_tracker: ClearTracker,
        // `UNUserNotificationCenter.delegate` is weak, so keep our delegate alive here.
        delegate: Option<Retained<NotificationDelegate>>,
    }

    impl MacosNotifications {
        fn new(delegate: Option<Retained<NotificationDelegate>>) -> Self {
            Self {
                op_lock: Mutex::new(()),
                auth_prompt: Mutex::new(AuthPromptState::default()),
                clear_tracker: ClearTracker::default(),
                delegate,
            }
        }
    }

    fn build_request(title: &str, body: &str) -> Retained<UNNotificationRequest> {
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(title));
        content.setBody(&NSString::from_str(body));
        content.setSound(Some(&UNNotificationSound::defaultSound()));
        UNNotificationRequest::requestWithIdentifier_content_trigger(
            ns_string!(TRANSFER_NOTIFICATION_ID),
            &content,
            None,
        )
    }

    fn authorization_status(
        center: &UNUserNotificationCenter,
    ) -> Result<UNAuthorizationStatus, String> {
        let (tx, rx) = mpsc::sync_channel::<UNAuthorizationStatus>(1);
        let tx = Mutex::new(Some(tx));
        let block = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
            // SAFETY: UserNotifications passes a valid `UNNotificationSettings`
            // pointer for the duration of the completion handler.
            let status = unsafe { settings.as_ref().authorizationStatus() };
            if let Some(tx) = lock(&tx).take() {
                let _ = tx.send(status);
            }
        });
        center.getNotificationSettingsWithCompletionHandler(&block);
        rx.recv_timeout(CALLBACK_TIMEOUT)
            .map_err(|_| "timed out querying macOS notification settings".into())
    }

    fn deliver_sync(
        app: &AppHandle,
        center: &UNUserNotificationCenter,
        notifications: &MacosNotifications,
        title: &str,
        body: &str,
    ) -> Result<(), String> {
        let request = build_request(title, body);
        let (tx, rx) = mpsc::sync_channel::<Result<(), String>>(1);
        let callback_state = Mutex::new(Some((tx, app.clone())));
        let block = RcBlock::new(move |error: *mut NSError| {
            let result = match error_description(error) {
                Some(message) => Err(message),
                None => Ok(()),
            };
            if let Some((tx, app)) = lock(&callback_state).take() {
                if result.is_ok() {
                    if let Some(notifications) = app.try_state::<MacosNotifications>() {
                        notifications.clear_tracker.mark_shown();
                    }
                    if any_window_focused(&app) {
                        clear_delivered(&app);
                    }
                }
                let _ = tx.send(result);
            }
        });
        center.addNotificationRequest_withCompletionHandler(&request, Some(&block));
        match rx.recv_timeout(CALLBACK_TIMEOUT) {
            Ok(result) => result,
            Err(_) => {
                // Delivery outcome is unknown after timeout; ensure next focus clears.
                notifications.clear_tracker.mark_shown();
                Err("timed out waiting for macOS notification delivery".into())
            }
        }
    }

    fn request_authorization(app: &AppHandle, center: &UNUserNotificationCenter) {
        let handle = Mutex::new(Some(app.clone()));
        let block = RcBlock::new(move |granted: Bool, error: *mut NSError| {
            let Some(app) = lock(&handle).take() else {
                return;
            };
            let Some(notifications) = app.try_state::<MacosNotifications>() else {
                return;
            };
            let pending = lock(&notifications.auth_prompt).finish_authorization();
            if let Some(message) = error_description(error) {
                log::warn!("macOS notification authorization failed: {message}");
                return;
            }
            if !granted.as_bool() {
                log::debug!("macOS notification authorization denied");
                return;
            }
            if let Some(pending) = pending {
                // Dispatch off UserNotifications' callback queue so acquiring
                // `op_lock` and waiting on `addNotificationRequest` cannot deadlock.
                tauri::async_runtime::spawn_blocking(move || {
                    let Some(notifications) = app.try_state::<MacosNotifications>() else {
                        return;
                    };
                    let _op = lock(&notifications.op_lock);
                    if !lock(&notifications.auth_prompt).is_current(pending.generation)
                        || any_window_focused(&app)
                    {
                        return;
                    }
                    let center = UNUserNotificationCenter::currentNotificationCenter();
                    if let Err(error) =
                        deliver_sync(&app, &center, &notifications, &pending.title, &pending.body)
                    {
                        log::warn!(
                            "could not deliver macOS notification after authorization: {error}"
                        );
                    }
                });
            }
        });
        center.requestAuthorizationWithOptions_completionHandler(
            UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
            &block,
        );
    }

    /// Initializes managed macOS notification state and registers FTPeach's
    /// `UNUserNotificationCenterDelegate` when running from a `.app` bundle.
    pub fn register_identity(app: &AppHandle) {
        if app.try_state::<MacosNotifications>().is_some() {
            return;
        }
        let delegate = if has_app_bundle() {
            Some(NotificationDelegate::new(app.clone()))
        } else {
            log::debug!(
                "skipping macOS notification delegate registration: process is not a .app bundle"
            );
            None
        };
        if !app.manage(MacosNotifications::new(delegate)) {
            return;
        }
        if let Some(notifications) = app.try_state::<MacosNotifications>()
            && let Some(delegate) = notifications.delegate.as_deref()
        {
            let center = UNUserNotificationCenter::currentNotificationCenter();
            let proto: &ProtocolObject<dyn UNUserNotificationCenterDelegate> =
                ProtocolObject::from_ref(delegate);
            center.setDelegate(Some(proto));
        }
    }

    /// Delivers a macOS notification via `UNUserNotificationCenter`, replacing
    /// any previous transfer card under [`TRANSFER_NOTIFICATION_ID`].
    pub fn show(app: &AppHandle, title: &str, body: &str) -> Result<(), String> {
        if !has_app_bundle() {
            log::debug!("skipping macOS notification: process is not a .app bundle");
            return Ok(());
        }
        let Some(notifications) = app.try_state::<MacosNotifications>() else {
            return Err("macOS notification state is not initialized".into());
        };
        let _op = lock(&notifications.op_lock);
        if any_window_focused(app) {
            return Ok(());
        }

        let center = UNUserNotificationCenter::currentNotificationCenter();
        let status = authorization_status(&center)?;
        match authorization_action(status.0) {
            AuthorizationAction::SkipDenied => {
                lock(&notifications.auth_prompt).invalidate_pending();
                log::debug!("skipping macOS notification: authorization denied");
                Ok(())
            }
            AuthorizationAction::RequestPermission => {
                let should_request = lock(&notifications.auth_prompt)
                    .queue_for_authorization(title.to_string(), body.to_string());
                if should_request {
                    request_authorization(app, &center);
                }
                Ok(())
            }
            AuthorizationAction::Deliver => {
                lock(&notifications.auth_prompt).invalidate_pending();
                if any_window_focused(app) {
                    return Ok(());
                }
                deliver_sync(app, &center, &notifications, title, body)
            }
        }
    }

    /// Removes FTPeach's delivered transfer notification from Notification
    /// Center when the user returns to or focuses an FTPeach window.
    pub fn clear_delivered(app: &AppHandle) {
        if !has_app_bundle() {
            return;
        }
        let Some(notifications) = app.try_state::<MacosNotifications>() else {
            return;
        };
        lock(&notifications.auth_prompt).invalidate_pending();
        if !notifications.clear_tracker.take_clear_needed() {
            return;
        }
        let center = UNUserNotificationCenter::currentNotificationCenter();
        let ids = NSArray::from_slice(&[ns_string!(TRANSFER_NOTIFICATION_ID)]);
        center.removeDeliveredNotificationsWithIdentifiers(&ids);
    }
}

#[cfg(target_os = "macos")]
pub use imp::{clear_delivered, register_identity, show};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_bundle_guard_requires_identifier_and_dot_app_bundle_path() {
        assert!(is_app_bundle(
            Some("com.smooveemaan.ftpeach"),
            "/Applications/FTPeach.app"
        ));
        assert!(is_app_bundle(
            Some("com.smooveemaan.ftpeach"),
            "/Applications/Caf\u{00e9}/FTPeach.app/"
        ));
        assert!(is_app_bundle(
            Some("com.smooveemaan.ftpeach"),
            "/Applications/FTPeach.APP"
        ));

        // Unbundled binaries (`cargo test`, CLI, dev binary) must never touch UNUserNotificationCenter.
        assert!(!is_app_bundle(None, "/Applications/FTPeach.app"));
        assert!(!is_app_bundle(Some(""), "/Applications/FTPeach.app"));
        assert!(!is_app_bundle(Some("   "), "/Applications/FTPeach.app"));
        assert!(!is_app_bundle(
            Some("com.smooveemaan.ftpeach"),
            "/Users/dev/ftpeach/target/debug/deps"
        ));
        assert!(!is_app_bundle(Some("com.smooveemaan.ftpeach"), ".app"));
    }

    #[test]
    fn authorization_status_maps_to_expected_delivery_action() {
        assert_eq!(
            authorization_action(0),
            AuthorizationAction::RequestPermission
        );
        assert_eq!(authorization_action(1), AuthorizationAction::SkipDenied);
        assert_eq!(authorization_action(2), AuthorizationAction::Deliver);
        assert_eq!(authorization_action(3), AuthorizationAction::Deliver);
        assert_eq!(authorization_action(4), AuthorizationAction::Deliver);
    }

    #[test]
    fn clear_tracker_clears_startup_leftovers_and_tracks_new_deliveries() {
        let tracker = ClearTracker::default();
        assert!(tracker.take_clear_needed());
        assert!(!tracker.take_clear_needed());

        tracker.mark_shown();
        assert!(tracker.take_clear_needed());
        assert!(!tracker.take_clear_needed());

        tracker.mark_shown();
        tracker.mark_shown();
        assert!(tracker.take_clear_needed());
        assert!(!tracker.take_clear_needed());
    }

    #[test]
    fn auth_prompt_coalesces_requests_and_invalidates_stale_deliveries() {
        let mut state = AuthPromptState::default();
        assert!(state.queue_for_authorization("First".into(), "1 file".into()));
        assert!(!state.queue_for_authorization("Second".into(), "2 files".into()));
        let finished = state.finish_authorization().unwrap();
        assert_eq!(finished.title, "Second");
        assert_eq!(finished.body, "2 files");
        assert!(state.is_current(finished.generation));

        // Invalidating after finish (e.g. concurrent show or focus) marks the
        // dispatched post-authorization delivery as stale.
        state.invalidate_pending();
        assert!(!state.is_current(finished.generation));

        // Invalidating before finish drops the pending notification outright.
        assert!(state.queue_for_authorization("Third".into(), "3 files".into()));
        state.invalidate_pending();
        assert_eq!(state.finish_authorization(), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn unbundled_cargo_test_binary_skips_user_notification_center() {
        assert!(!imp::has_app_bundle());
    }
}
