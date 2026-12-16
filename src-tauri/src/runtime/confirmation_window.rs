//! Presentation of the sensitive-operation confirmation window.
use tauri::Manager;
use tauri::{WebviewUrl, WebviewWindowBuilder};

/// The native handle a Windows Hello prompt or a system dialog is shown over.
#[cfg(windows)]
pub(crate) fn window_handle<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
) -> anyhow::Result<isize> {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    match window.window_handle()?.as_raw() {
        RawWindowHandle::Win32(handle) => Ok(handle.hwnd.get()),
        _ => anyhow::bail!("system unlock requires a Windows application window"),
    }
}

#[cfg(not(windows))]
pub(crate) fn window_handle<R: tauri::Runtime>(
    _: &tauri::WebviewWindow<R>,
) -> anyhow::Result<isize> {
    Ok(0)
}

fn should_hide_for_hello() -> bool {
    cfg!(windows)
}

/// Windows Hello stands alone, over the main window: a confirmation already
/// on screen steps aside while it asks. Gives the handle to show Hello over,
/// and whether the confirmation was showing, so it comes back when Hello
/// does not confirm.
pub(crate) fn hello_owner(window: &tauri::WebviewWindow) -> anyhow::Result<(isize, bool)> {
    let main = window.app_handle().get_webview_window("main");
    let hwnd = window_handle(main.as_ref().unwrap_or(window))?;
    let shown = if should_hide_for_hello() {
        let visible = window.is_visible().unwrap_or(false);
        if visible {
            let _ = window.hide();
        }
        visible
    } else {
        false
    };
    Ok((hwnd, shown))
}

/// Back from Windows Hello, the main window is active but its keyboard
/// focus sits on the window frame, not in the page: typing goes nowhere, and
/// Alt+Tab leaves without a blur, so a revealed password stays on screen
/// until the second one. The page takes the focus back. Polled, since Hello's
/// window closes a moment after its answer; nothing is taken from another
/// application the user has switched to meanwhile.
#[cfg(windows)]
pub(crate) fn refocus_main(app: &tauri::AppHandle) {
    use windows::Win32::UI::{
        Input::KeyboardAndMouse::GetFocus, WindowsAndMessaging::GetForegroundWindow,
    };
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    let Ok(hwnd) = window_handle(&main) else {
        return;
    };
    let app = app.clone();
    std::thread::spawn(move || {
        // ponytail: polls for 2 s; a hook on the main window's activation if
        // Hello ever lingers longer.
        for _ in 0..40 {
            std::thread::sleep(std::time::Duration::from_millis(50));
            // SAFETY: a plain query of the window manager.
            if unsafe { GetForegroundWindow() }.0 as isize != hwnd {
                continue;
            }
            let main = main.clone();
            // The focus is read on the thread that owns the window.
            let _ = app.run_on_main_thread(move || {
                // SAFETY: a plain query of this thread's keyboard focus.
                let focus = unsafe { GetFocus() };
                if focus.is_invalid() || focus.0 as isize == hwnd {
                    let _ = main.as_ref().set_focus();
                }
            });
        }
    });
}

#[cfg(not(windows))]
pub(crate) fn refocus_main(_: &tauri::AppHandle) {}

/// What every confirmation window's label starts with; the request id follows.
pub(crate) const LABEL_PREFIX: &str = "security-confirmation-";

/// Closes one confirmation window if it is still open.
pub(crate) fn close<R: tauri::Runtime>(app: &tauri::AppHandle<R>, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.close();
    }
}

/// Closes every open confirmation, which refuses each request. A window gone
/// to the tray asks nothing: its question would stay on screen over nothing
/// and an answer would act for a window nobody is looking at.
pub(crate) fn close_all<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    for (label, window) in app.webview_windows() {
        if label.starts_with(LABEL_PREFIX) {
            let _ = window.close();
        }
    }
}

/// Re-enables the main window when restoring from tray or single-instance
/// activation if no confirmation window is open. Recovers from any modal path
/// that left `WS_DISABLED` set after its child window disappeared.
#[cfg(not(target_os = "macos"))]
pub(crate) fn ensure_main_enabled_if_idle(app: &tauri::AppHandle) {
    let has_confirmation = app
        .webview_windows()
        .into_keys()
        .any(|label| label.starts_with(LABEL_PREFIX));
    if !has_confirmation
        && let Some(main) = app.get_webview_window("main")
        && !main.is_enabled().unwrap_or(true)
    {
        let msg = "window: main window was disabled with no confirmation open; re-enabling";
        log::warn!("{msg}");
        super::app_log::record_event("window", msg);
        if let Err(error) = main.set_enabled(true) {
            log::error!("Could not re-enable main window input: {error}");
        }
        #[cfg(target_os = "linux")]
        let _ = main.eval("document.body.classList.remove('native-confirmation-visible')");
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn ensure_main_enabled_if_idle(_: &tauri::AppHandle) {}

#[cfg(not(target_os = "macos"))]
fn restore_main_if_last(app: &tauri::AppHandle, closing_label: &str) {
    let others = app
        .webview_windows()
        .into_keys()
        .any(|label| label.starts_with(LABEL_PREFIX) && label != closing_label);
    if let (false, Some(main)) = (others, app.get_webview_window("main"))
        && let Err(error) = enable_main(&main, true)
    {
        log::error!("Could not restore main window input: {error}");
    }
}

pub(crate) fn show(window: &tauri::WebviewWindow) -> Result<(), &'static str> {
    let parent = window
        .app_handle()
        .get_webview_window("main")
        .ok_or("Parent window unavailable")?;
    center_over_parent(&parent, window);
    // Modal, as Windows Hello is: the main window ignores the pointer and the
    // keyboard until the question is answered.
    #[cfg(not(target_os = "macos"))]
    enable_main(&parent, false).map_err(|_| "Parent window could not be disabled")?;
    // Centred over a main window that sits off screen; it must not take the
    // focus from whoever works at the desktop either.
    #[cfg(feature = "smoke-test")]
    if super::e2e_browser::active() {
        #[cfg(target_os = "macos")]
        {
            let ready = window.clone();
            if window
                .run_on_main_thread(move || {
                    if let Ok(handle) = ready.ns_window() {
                        // SAFETY: the live NSWindow is accessed on AppKit's main thread.
                        unsafe { (&*handle.cast::<objc2_app_kit::NSWindow>()).setAlphaValue(1.0) };
                    }
                })
                .is_err()
            {
                let _ = window.close();
                return Err("Confirmation could not be displayed");
            }
        }
        super::e2e_browser::show_without_focus(window);
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    if set_sheet(window, true).is_err() {
        let _ = window.close();
        return Err("Confirmation could not be displayed");
    }
    #[cfg(not(target_os = "macos"))]
    if window.show().is_err() {
        restore_main_if_last(window.app_handle(), window.label());
        let _ = window.close();
        return Err("Confirmation could not be displayed");
    }
    // Windows may refuse SetForegroundWindow when another app owns the
    // foreground; the confirmation is already visible and interactive.
    if let Err(error) = window.set_focus() {
        log::warn!("Could not focus confirmation window: {error}");
    }
    Ok(())
}

#[cfg(target_os = "macos")]
/// Waits for WebKit to render the hidden confirmation before AppKit presents it.
pub(crate) async fn wait_until_rendered(window: &tauri::WebviewWindow) -> Result<(), &'static str> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .with_webview(move |webview| {
            let tx = std::cell::RefCell::new(Some(tx));
            let completed = block2::RcBlock::new(
                move |image: *mut objc2_app_kit::NSImage, error: *mut objc2_foundation::NSError| {
                    if let Some(tx) = tx.borrow_mut().take() {
                        let _ = tx.send(!image.is_null() && error.is_null());
                    }
                },
            );
            // SAFETY: Tauri supplies a live WKWebView on the main thread. WebKit
            // renders the hidden window before completing; the image is discarded.
            unsafe {
                let view = &*webview.inner().cast::<objc2_web_kit::WKWebView>();
                view.takeSnapshotWithConfiguration_completionHandler(None, &completed);
            }
        })
        .map_err(|_| "Confirmation rendering could not be started")?;
    match rx.await {
        Ok(true) => Ok(()),
        _ => Err("Confirmation could not be rendered"),
    }
}

pub(crate) fn interface_scale(window: &tauri::WebviewWindow) -> f64 {
    window.state::<super::window_scale::InterfaceScale>().get()
}

/// Gives the window the interface zoom, which it no longer takes from the
/// monitor alone once the interface scale is set.
pub(crate) async fn scale_to_interface(window: &tauri::WebviewWindow) {
    if let Err(error) = super::window_scale::apply(window).await {
        log::warn!("Confirmation shown without the interface scale: {error:?}");
    }
}

/// The child is sized in logical pixels. Its physical size is taken from that
/// at the parent's scale: when it has just crossed to the parent's monitor,
/// Windows may not have resized it for that monitor's scale yet.
pub(crate) fn center_over_parent(parent: &tauri::WebviewWindow, child: &tauri::WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        let parent = parent.clone();
        let centered = child.clone();
        if let Err(error) = child.run_on_main_thread(move || {
            use gtk::prelude::*;
            if let (Ok(parent), Ok(child)) = (parent.gtk_window(), centered.gtk_window()) {
                // Wayland positions modal transients; absolute toplevel coordinates are ignored.
                child.set_transient_for(Some(&parent));
                child.set_type_hint(gtk::gdk::WindowTypeHint::Dialog);
                child.set_modal(true);
                child.set_position(gtk::WindowPosition::CenterOnParent);
            }
        }) {
            log::warn!("Could not center confirmation over its parent: {error}");
        }
    }
    #[cfg(not(target_os = "linux"))]
    center_using_coordinates(parent, child);
}

#[cfg(not(target_os = "linux"))]
fn center_using_coordinates(parent: &tauri::WebviewWindow, child: &tauri::WebviewWindow) {
    let Ok(child_size) = child.outer_size() else {
        return;
    };
    let Ok(child_scale) = child.scale_factor() else {
        return;
    };
    let child_logical = child_size.to_logical::<f64>(child_scale);
    let parent_unavailable =
        parent.is_minimized().unwrap_or(false) || !parent.is_visible().unwrap_or(true);
    let (Ok(parent_position), Ok(parent_size), Ok(parent_scale)) = (
        parent.outer_position(),
        parent.outer_size(),
        parent.scale_factor(),
    ) else {
        super::window_bounds::center_window(child, child_logical.width, child_logical.height);
        return;
    };
    let parent_at_sentinel = parent_position.x <= super::window_bounds::MINIMIZED_COORD_SENTINEL
        && parent_position.y <= super::window_bounds::MINIMIZED_COORD_SENTINEL;
    if parent_unavailable || parent_at_sentinel {
        super::window_bounds::center_window(child, child_logical.width, child_logical.height);
        return;
    }
    let child_physical = child_logical.to_physical::<u32>(parent_scale);
    let x = i64::from(parent_position.x)
        + (i64::from(parent_size.width) - i64::from(child_physical.width)) / 2;
    let y = i64::from(parent_position.y)
        + (i64::from(parent_size.height) - i64::from(child_physical.height)) / 2;
    let position = tauri::PhysicalPosition::new(
        x.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
        y.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
    );
    let _ = child.set_position(position);
}

/// Turns the main window's input on or off; a disabled window drops clicks
/// and keys until the last confirmation closes.
#[cfg(not(target_os = "macos"))]
fn enable_main(main: &tauri::WebviewWindow, enabled: bool) -> tauri::Result<()> {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let window = main.clone();
    main.run_on_main_thread(move || {
        // Check and change together so concurrent prompts cannot leave input disabled.
        let result = window.is_enabled().and_then(|current| {
            if current != enabled {
                window.set_enabled(enabled)?;
            }
            #[cfg(target_os = "linux")]
            window.eval(if enabled {
                "document.body.classList.remove('native-confirmation-visible')"
            } else {
                "document.body.classList.add('native-confirmation-visible')"
            })?;
            Ok(())
        });
        let _ = tx.send(result);
    })?;
    rx.recv()
        .map_err(|_| tauri::Error::FailedToReceiveMessage)?
}

#[cfg(target_os = "macos")]
fn set_sheet(window: &tauri::WebviewWindow, shown: bool) -> tauri::Result<()> {
    let parent = shown
        .then(|| {
            window
                .app_handle()
                .get_webview_window("main")
                .ok_or(tauri::Error::WindowNotFound)
        })
        .transpose()?;
    let child = window.clone();
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    window.run_on_main_thread(move || {
        let result = (|| {
            let child = child.ns_window()?.cast::<objc2_app_kit::NSWindow>();
            // SAFETY: live NSWindow handles used on AppKit's main thread.
            unsafe {
                let child = &*child;
                let sheet_parent = child.sheetParent();
                if let Some(parent) = parent {
                    if sheet_parent.is_none() {
                        let parent = &*parent.ns_window()?.cast::<objc2_app_kit::NSWindow>();
                        // Tauri's set_enabled(false) installs an empty blocking sheet;
                        // the confirmation itself must be the sheet to receive input.
                        parent.beginSheet_completionHandler(child, None);
                        child.setAlphaValue(1.0);
                    }
                } else if let Some(parent) = sheet_parent {
                    parent.endSheet(child);
                }
            }
            Ok(())
        })();
        let _ = tx.send(result);
    })?;
    rx.recv()
        .map_err(|_| tauri::Error::FailedToReceiveMessage)?
}

#[cfg(windows)]
fn configure_native_window(window: &tauri::WebviewWindow) {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use windows::Win32::{
        Foundation::HWND,
        Graphics::Dwm::{DWMWA_WINDOW_CORNER_PREFERENCE, DwmSetWindowAttribute},
    };
    let Ok(handle) = window.window_handle() else {
        return;
    };
    let RawWindowHandle::Win32(handle) = handle.as_raw() else {
        return;
    };
    let preference: u32 = 2; // DWMWCP_ROUND on Windows 11; ignored by older Windows.
    let hwnd = HWND(handle.hwnd.get() as *mut std::ffi::c_void);
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            std::ptr::from_ref(&preference).cast(),
            std::mem::size_of_val(&preference) as u32,
        );
    }
}

#[cfg(target_os = "macos")]
fn configure_native_window(window: &tauri::WebviewWindow) {
    let hidden = window.clone();
    let _ = window.run_on_main_thread(move || {
        if let Ok(handle) = hidden.ns_window() {
            // Keep AppKit activation from exposing the initial React template.
            unsafe { (&*handle.cast::<objc2_app_kit::NSWindow>()).setAlphaValue(0.0) };
        }
    });
}

#[cfg(not(any(windows, target_os = "macos")))]
fn configure_native_window(_: &tauri::WebviewWindow) {}

const WIDTH: f64 = 460.0;
const HEIGHT: f64 = 170.0;

/// Only named palettes cross the main-window appearance boundary.
#[derive(Clone, Copy, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ColorScheme {
    #[default]
    Peach,
    Graphite,
    Ocean,
    Forest,
    Emerald,
    Dracula,
    Catppuccin,
    Nord,
    Storm,
    Solarized,
    Black,
    Gray,
    Sand,
    Rose,
    Leaves,
    Midnight,
    Plum,
    Amber,
    Linen,
    Ruby,
}

/// CSS-resolved colors, including an unsaved preview, for isolated windows.
#[derive(Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Appearance {
    light: bool,
    color_scheme: ColorScheme,
    background: [u8; 3],
}

impl Default for Appearance {
    fn default() -> Self {
        Self {
            light: false,
            color_scheme: ColorScheme::Peach,
            background: [26, 25, 23],
        }
    }
}

impl Appearance {
    fn script(&self) -> String {
        // Enum names and byte channels only; no user text enters executable code.
        format!(
            "window.__FTPEACH_APPEARANCE__ = {}; window.dispatchEvent(new Event('ftpeach-appearance'));",
            serde_json::to_string(self).expect("appearance is serializable")
        )
    }

    fn theme(&self) -> tauri::Theme {
        if self.light {
            tauri::Theme::Light
        } else {
            tauri::Theme::Dark
        }
    }

    fn background(&self) -> tauri::utils::config::Color {
        let [red, green, blue] = self.background;
        // Linux has no native rounded frame to clip the opaque window corners.
        let alpha = if cfg!(target_os = "linux") { 0 } else { 255 };
        tauri::utils::config::Color(red, green, blue, alpha)
    }

    fn apply(&self, window: &tauri::WebviewWindow) -> tauri::Result<()> {
        window.set_theme(Some(self.theme()))?;
        window.set_background_color(Some(self.background()))?;
        window.eval(self.script())
    }
}

#[derive(Default)]
pub(crate) struct AppearanceState(std::sync::Mutex<Appearance>);

/// Keeps new and already open confirmations on the main window's current palette.
pub(crate) fn update_appearance(
    app: &tauri::AppHandle,
    appearance: Appearance,
) -> tauri::Result<()> {
    let state = app.state::<AppearanceState>();
    *state.0.lock().unwrap_or_else(|error| error.into_inner()) = appearance.clone();
    let mut result = Ok(());
    for (label, window) in app.webview_windows() {
        if label.starts_with(LABEL_PREFIX)
            && let Err(error) = appearance.apply(&window)
        {
            result = Err(error);
        }
    }
    result
}

pub(crate) fn create(
    app: &tauri::AppHandle,
    label: &str,
    request_id: &str,
) -> tauri::Result<tauri::WebviewWindow> {
    let main = app
        .get_webview_window("main")
        .ok_or(tauri::Error::WindowNotFound)?;
    let state = app.state::<AppearanceState>();
    let appearance = state
        .0
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone();
    let mut builder = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::App(format!("confirmation.html?security-confirmation={request_id}").into()),
    )
    .title("FTPeach")
    .inner_size(WIDTH, HEIGHT)
    .min_inner_size(400.0, 160.0)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .decorations(false)
    .shadow(false)
    .accept_first_mouse(true)
    .initialization_script(appearance.script())
    .theme(Some(appearance.theme()))
    .background_color(appearance.background())
    .focused(false)
    .visible(false);
    #[cfg(target_os = "linux")]
    {
        builder = builder.transparent(true);
    }
    // The same WebView2 profile as the main window, which a portable copy
    // keeps beside the program.
    if let Some(root) = crate::local_fs::portable::root() {
        builder = builder.data_directory(crate::local_fs::portable::webview_dir(root));
    }
    #[cfg(feature = "smoke-test")]
    if let Some(args) = super::e2e_browser::args() {
        builder = builder.additional_browser_args(&args);
    }
    // AppKit attaches the confirmation as a sheet when it is ready to show.
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.parent(&main)?;
    }
    let window = builder.build()?;
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::ApplicationWindowExt;
        // GTK can paint an empty native menubar above our confirmation content.
        window.gtk_window()?.set_show_menubar(false);
    }
    configure_native_window(&window);
    // F5 or Ctrl+R would reload the question away, Ctrl+P print it. Left on
    // under the smoke test, as in the main window.
    #[cfg(windows)]
    if std::env::var_os("FTPEACH_SMOKE_TEST").is_none() {
        super::browser_keys::disable(&window);
    }
    // Moved over the main window before its page loads, so it has taken that
    // monitor's scale by the time it sizes itself to its content.
    center_over_parent(&main, &window);
    // Its zoom no longer follows the monitor by itself once the interface
    // scale is applied.
    let rescaled = window.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::ScaleFactorChanged { .. } => {
            super::window_scale::refresh(&rescaled);
        }
        // The main window takes input again once no confirmation is left --
        // before this one goes, or Windows finds the owner disabled and hands
        // the activation to another program.
        #[cfg(target_os = "macos")]
        tauri::WindowEvent::CloseRequested { .. } => {
            // Destroyed fires after tao drops the native handle, so the sheet
            // can only be dismissed here while its NSWindow is still live.
            if let Err(error) = set_sheet(&rescaled, false) {
                log::error!("Could not dismiss confirmation sheet: {error}");
            }
        }
        #[cfg(not(target_os = "macos"))]
        tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed => {
            restore_main_if_last(rescaled.app_handle(), rescaled.label());
        }
        _ => {}
    });
    Ok(window)
}

#[cfg(test)]
mod appearance_tests {
    use super::*;

    #[test]
    fn confirmation_background_preserves_the_palette_with_transparent_linux_corners() {
        let appearance = Appearance::default();
        let tauri::utils::config::Color(red, green, blue, alpha) = appearance.background();
        assert_eq!([red, green, blue], appearance.background);
        #[cfg(target_os = "linux")]
        assert_eq!(alpha, 0);
        #[cfg(not(target_os = "linux"))]
        assert_eq!(alpha, 255);
    }

    #[test]
    fn appearance_accepts_only_named_schemes_and_byte_colors() {
        for scheme in [
            "peach",
            "graphite",
            "ocean",
            "forest",
            "emerald",
            "dracula",
            "catppuccin",
            "nord",
            "storm",
            "solarized",
            "black",
            "gray",
            "sand",
            "rose",
            "leaves",
            "midnight",
            "plum",
            "amber",
            "linen",
            "ruby",
        ] {
            let appearance: Appearance = serde_json::from_value(serde_json::json!({
                "light": true, "colorScheme": scheme, "background": [248, 251, 255]
            }))
            .unwrap();
            assert!(appearance.script().contains(scheme));
            assert_eq!(appearance.theme(), tauri::Theme::Light);
        }
        for value in [
            serde_json::json!({"light": true, "colorScheme": "unknown", "background": [0,0,0]}),
            serde_json::json!({"light": true, "colorScheme": "ember", "background": [0,0,0]}),
            serde_json::json!({"light": true, "colorScheme": "clay", "background": [0,0,0]}),
            serde_json::json!({"light": true, "colorScheme": "cocoa", "background": [0,0,0]}),
            serde_json::json!({"light": true, "colorScheme": "burgundy", "background": [0,0,0]}),
            serde_json::json!({"light": true, "colorScheme": "peach", "background": [256,0,0]}),
            serde_json::json!({"light": "light", "colorScheme": "peach", "background": [0,0,0]}),
        ] {
            assert!(serde_json::from_value::<Appearance>(value).is_err());
        }
    }

    #[test]
    fn hello_owner_hides_confirmation_window_only_on_windows() {
        assert_eq!(should_hide_for_hello(), cfg!(windows));
    }
}
