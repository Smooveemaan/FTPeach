use crate::runtime::app_log;
use crate::store::{JsonMap, Store};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

const MIN_WIDTH: f64 = 480.0;
const MIN_HEIGHT: f64 = 520.0;
const DEBOUNCE_MS: u64 = 400;
/// Ceiling for waiting on the renderer's initial paint signal so a failed page
/// load still reveals the main window instead of leaving it invisible.
const STARTUP_REVEAL_FALLBACK: Duration = Duration::from_millis(1500);
/// Minimum logical strip of the window that must sit inside a monitor's work
/// area for a saved position to be trusted (enough to see and drag the frame).
const MIN_VISIBLE_WIDTH: f64 = 64.0;
const MIN_VISIBLE_HEIGHT: f64 = 32.0;
/// Logical height of the top drag strip checked for reachability.
const TITLE_STRIP_HEIGHT: f64 = 36.0;
const MIN_TITLE_VISIBLE_HEIGHT: f64 = 24.0;
/// Windows places minimized windows near (-32000, -32000). Guard against saving
/// or reusing those sentinel coordinates even if `is_minimized()` races.
pub(crate) const MINIMIZED_COORD_SENTINEL: i32 = -30_000;

#[derive(Default)]
struct StartupRevealInner {
    bounds_ready: bool,
    ui_ready: bool,
    maximize: bool,
    revealed: bool,
}

/// Coordinates showing the initially hidden main window once both saved native
/// bounds/scale and the renderer's first frame are ready (or a fallback fires).
#[derive(Default)]
pub struct StartupReveal {
    inner: Mutex<StartupRevealInner>,
    done: Arc<tokio::sync::Notify>,
}

impl StartupReveal {
    pub(crate) fn is_revealed(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .revealed
    }

    pub(crate) fn mark_revealed(&self) {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        state.revealed = true;
        self.done.notify_waiters();
    }

    pub(crate) async fn wait_revealed(&self) {
        loop {
            let notified = self.done.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.is_revealed() {
                return;
            }
            notified.await;
        }
    }

    fn mark_bounds_ready(&self, maximize: bool) -> Option<bool> {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if state.revealed {
            return None;
        }
        state.bounds_ready = true;
        state.maximize = maximize;
        if state.ui_ready {
            state.revealed = true;
            self.done.notify_waiters();
            Some(state.maximize)
        } else {
            None
        }
    }

    fn mark_ui_ready(&self) -> Option<bool> {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if state.revealed {
            return None;
        }
        state.ui_ready = true;
        if state.bounds_ready {
            state.revealed = true;
            self.done.notify_waiters();
            Some(state.maximize)
        } else {
            None
        }
    }

    fn claim_fallback(&self) -> Option<bool> {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if state.revealed || !state.bounds_ready {
            return None;
        }
        state.revealed = true;
        self.done.notify_waiters();
        Some(state.maximize)
    }

    fn done_notifier(&self) -> Arc<tokio::sync::Notify> {
        Arc::clone(&self.done)
    }
}

fn reveal_window(window: &WebviewWindow, maximize: bool, reason: &str) -> bool {
    if maximize {
        let _ = window.maximize();
    }
    let _ = window.show();
    let state = describe_window_state(window);
    log::debug!("window: revealed ({reason}); {state}");
    app_log::record_event("window", &format!("revealed ({reason}); {state}"));
    true
}

/// Called from `app_window_ready` once React (and fast local listing) mounted.
/// Returns `true` when this call revealed the window.
pub(crate) fn mark_ui_ready(app: &AppHandle, window: &WebviewWindow) -> bool {
    if let Some(maximize) = app.state::<StartupReveal>().mark_ui_ready() {
        return reveal_window(window, maximize, "ui-ready");
    }
    false
}

pub(crate) use crate::runtime::app_log::describe_window_state;

/// A monitor's usable work area in physical virtual-desktop pixels along with
/// its display scale factor.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MonitorWorkArea {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub scale_factor: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bounds {
    /// Logical inner width.
    pub width: f64,
    /// Logical inner height.
    pub height: f64,
    /// Physical virtual-desktop outer X coordinate.
    pub x: Option<f64>,
    /// Physical virtual-desktop outer Y coordinate.
    pub y: Option<f64>,
}

fn is_position_reachable(
    monitors: &[MonitorWorkArea],
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> bool {
    if !(x.is_finite() && y.is_finite()) {
        return false;
    }
    if x <= f64::from(MINIMIZED_COORD_SENTINEL) && y <= f64::from(MINIMIZED_COORD_SENTINEL) {
        return false;
    }
    monitors.iter().any(|m| {
        let sf = m.scale_factor.max(0.5);
        let phys_w = width * sf;
        let phys_h = height * sf;
        let overlap_w = (x + phys_w).min(m.x + m.width) - x.max(m.x);
        let overlap_h = (y + phys_h).min(m.y + m.height) - y.max(m.y);
        let title_overlap_h = (y + TITLE_STRIP_HEIGHT * sf).min(m.y + m.height) - y.max(m.y);
        overlap_w >= MIN_VISIBLE_WIDTH * sf
            && overlap_h >= MIN_VISIBLE_HEIGHT * sf
            && title_overlap_h >= MIN_TITLE_VISIBLE_HEIGHT * sf
    })
}

pub fn sanitize_bounds(monitors: &[MonitorWorkArea], bounds: Option<Bounds>) -> Option<Bounds> {
    let bounds = bounds?;
    if !(bounds.width.is_finite() && bounds.height.is_finite()) {
        return None;
    }
    // Not rounded: at a scale such as 125% a whole logical size is not the
    // physical one that was saved.
    let width = bounds.width.max(MIN_WIDTH);
    let height = bounds.height.max(MIN_HEIGHT);
    let (Some(x), Some(y)) = (bounds.x, bounds.y) else {
        return Some(Bounds {
            width,
            height,
            x: None,
            y: None,
        });
    };
    let x = x.round();
    let y = y.round();
    if is_position_reachable(monitors, x, y, width, height) {
        Some(Bounds {
            width,
            height,
            x: Some(x),
            y: Some(y),
        })
    } else {
        Some(Bounds {
            width,
            height,
            x: None,
            y: None,
        })
    }
}

fn parse_bounds(value: Option<&Value>) -> Option<Bounds> {
    let obj = value?.as_object()?;
    let width = obj.get("width")?.as_f64()?;
    let height = obj.get("height")?.as_f64()?;
    let x = obj.get("x").and_then(Value::as_f64);
    let y = obj.get("y").and_then(Value::as_f64);
    Some(Bounds {
        width,
        height,
        x,
        y,
    })
}

/// Sets the page area to `width` by `height` logical pixels. Until the window
/// without decorations is first sized, Windows still counts a title bar in
/// its frame, and the first request leaves the page that much taller; the
/// second is measured against the frame the window really has.
fn restore_size(window: &WebviewWindow, width: f64, height: f64) {
    for _ in 0..2 {
        let _ = window.set_size(LogicalSize::new(width, height));
    }
}

/// Calculates the top-left position that centers a rectangle of `(width, height)`
/// symmetrically within the specified `work_area` `(x, y, width, height)` in the
/// same coordinate space (physical pixels). Clamps the result so the top-left
/// corner is not placed outside the work area.
pub fn calculate_center_position(
    work_area: (f64, f64, f64, f64),
    width: f64,
    height: f64,
) -> (f64, f64) {
    let (wa_x, wa_y, wa_w, wa_h) = work_area;
    let x = ((wa_w - width) / 2.0 + wa_x).round().max(wa_x.round());
    let y = ((wa_h - height) / 2.0 + wa_y).round().max(wa_y.round());
    (x, y)
}

/// Centers the window symmetrically within the work area of its current monitor
/// (falling back to the primary monitor, or Tauri's native center if undetectable),
/// using physical virtual-desktop coordinates so mixed-DPI setups place it accurately.
/// Unlike macOS Cocoa's `[NSWindow center]`, this avoids the vertical optical bias
/// where the top margin is half the bottom margin.
pub fn center_window(window: &WebviewWindow, width: f64, height: f64) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    if let Some(monitor) = monitor {
        let sf = monitor.scale_factor();
        let wa = monitor.work_area();
        let work_area = (
            wa.position.x as f64,
            wa.position.y as f64,
            wa.size.width as f64,
            wa.size.height as f64,
        );
        let (x, y) = calculate_center_position(work_area, width * sf, height * sf);
        let _ = window.set_position(PhysicalPosition::new(x as i32, y as i32));
    } else {
        let _ = window.center();
    }
}

/// Restores saved window bounds, applies the saved interface scale on the
/// target monitor, arms the renderer-driven reveal (keeping `maximize()` and
/// `show()` deferred until the initial UI mounts or the fallback expires), and
/// returns the detected monitor count so startup logging does not enumerate
/// monitors a second time.
pub async fn apply_saved_and_arm_reveal(
    app: &AppHandle,
    window: WebviewWindow,
    settings: &JsonMap,
    on_reveal: impl Fn(&AppHandle) + Send + Sync + 'static,
) -> usize {
    let saved = parse_bounds(settings.get("windowBounds"));
    let maximized = settings
        .get("windowMaximized")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let monitors: Vec<MonitorWorkArea> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let wa = m.work_area();
            MonitorWorkArea {
                x: wa.position.x as f64,
                y: wa.position.y as f64,
                width: wa.size.width as f64,
                height: wa.size.height as f64,
                scale_factor: m.scale_factor(),
            }
        })
        .collect();
    let monitor_count = monitors.len();

    let saved = sanitize_bounds(&monitors, saved);
    if let Some(b) = saved {
        restore_size(&window, b.width, b.height);
    }
    // Test runs keep the saved size; their helper decides whether to show on the native desktop.
    #[cfg(feature = "smoke-test")]
    if super::e2e_browser::active() {
        if let Err(error) = super::window_scale::apply(&window).await {
            log::warn!("Could not refresh interface scale: {error:?}");
        }
        app.state::<StartupReveal>().mark_revealed();
        super::e2e_browser::show_in_background(&window);
        on_reveal(app);
        let state = describe_window_state(&window);
        log::debug!("window: applied saved bounds (smoke); {state}");
        app_log::record_event("window", &format!("applied saved bounds; {state}"));
        return monitor_count;
    }
    match saved {
        Some(Bounds {
            x: Some(x),
            y: Some(y),
            ..
        }) => {
            let _ = window.set_position(PhysicalPosition::new(x as i32, y as i32));
        }
        Some(Bounds { width, height, .. }) if !maximized => {
            center_window(&window, width, height);
        }
        _ => {}
    }
    if let Err(error) = super::window_scale::apply(&window).await {
        log::warn!("Could not refresh interface scale: {error:?}");
    }
    let state = describe_window_state(&window);
    log::debug!("window: applied saved bounds; {state}");
    app_log::record_event("window", &format!("applied saved bounds; {state}"));

    let reveal = app.state::<StartupReveal>();
    if let Some(maximize) = reveal.mark_bounds_ready(maximized) {
        if reveal_window(&window, maximize, "ui-ready") {
            on_reveal(app);
        }
    } else {
        let done = reveal.done_notifier();
        let app_for_fallback = app.clone();
        let window_for_fallback = window;
        tauri::async_runtime::spawn(async move {
            tokio::select! {
                _ = done.notified() => {}
                _ = tokio::time::sleep(STARTUP_REVEAL_FALLBACK) => {
                    if let Some(maximize) = app_for_fallback.state::<StartupReveal>().claim_fallback()
                        && reveal_window(&window_for_fallback, maximize, "fallback-timeout")
                    {
                        on_reveal(&app_for_fallback);
                    }
                }
            }
        });
    }
    monitor_count
}

fn build_persist_patch(
    minimized: bool,
    maximized: bool,
    geometry: Option<(PhysicalPosition<i32>, PhysicalSize<u32>, f64)>,
) -> Option<JsonMap> {
    // Minimizing on Windows moves the window off-screen (-32000, -32000) with
    // a tiny taskbar placeholder size; keep the pre-minimize state untouched.
    if minimized {
        return None;
    }
    if let Some((pos, _, _)) = geometry
        && pos.x <= MINIMIZED_COORD_SENTINEL
        && pos.y <= MINIMIZED_COORD_SENTINEL
    {
        return None;
    }
    let mut patch = JsonMap::new();
    patch.insert("windowMaximized".into(), Value::Bool(maximized));
    // The outer size counts the frame around the page, which set_size
    // does not: saved, it would grow the window by it at every start.
    // `x`/`y` stay in physical virtual-desktop pixels so mixed-DPI monitors
    // round-trip without dividing a cross-monitor origin by the local scale.
    if !maximized
        && let Some((pos, size, sf)) = geometry
        && size.width > 0
        && size.height > 0
    {
        let bounds = serde_json::json!({
            "width": size.width as f64 / sf,
            "height": size.height as f64 / sf,
            "x": pos.x as f64,
            "y": pos.y as f64,
        });
        patch.insert("windowBounds".into(), bounds);
    }
    Some(patch)
}

/// Geometry and window flags captured before hiding or tearing down the window.
pub(crate) struct WindowSnapshot {
    minimized: bool,
    maximized: bool,
    geometry: Option<(PhysicalPosition<i32>, PhysicalSize<u32>, f64)>,
    state_description: String,
}

#[cfg(target_os = "linux")]
fn linux_content_size<R: tauri::Runtime>(
    window: &WebviewWindow<R>,
    sf: f64,
) -> Option<PhysicalSize<u32>> {
    use gtk::prelude::{BinExt, WidgetExt};
    // Tauri's MockRuntime panics with `unimplemented!()` on `gtk_window()`;
    // only query GTK when running under the real Wry runtime.
    if std::any::TypeId::of::<R>() != std::any::TypeId::of::<tauri::Wry>() || !gtk::is_initialized()
    {
        return None;
    }
    // On GTK3 with client-side decorations (linux_window_frame.rs),
    // window.inner_size() includes the CSD shadow margins, causing the saved
    // window to grow by the shadow size on every restart. The GTK window's
    // direct child allocation is the true content size matching set_size().
    let read = move |handle: &WebviewWindow<R>| -> Option<PhysicalSize<u32>> {
        let gtk_win = handle.gtk_window().ok()?;
        let child = gtk_win.child()?;
        let width = child.allocated_width();
        let height = child.allocated_height();
        (width > 1 && height > 1).then_some(PhysicalSize::new(
            (f64::from(width) * sf).round() as u32,
            (f64::from(height) * sf).round() as u32,
        ))
    };
    if gtk::is_initialized_main_thread() {
        return read(window);
    }
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let handle = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(read(&handle));
        })
        .ok()?;
    rx.recv_timeout(Duration::from_millis(200)).ok().flatten()
}

pub(crate) fn capture_window_snapshot<R: tauri::Runtime>(
    window: &WebviewWindow<R>,
) -> WindowSnapshot {
    let minimized = window.is_minimized().unwrap_or(false);
    let maximized = !minimized && window.is_maximized().unwrap_or(false);
    let geometry = if minimized || maximized {
        None
    } else {
        let sf = window.scale_factor().unwrap_or(1.0);
        #[cfg(target_os = "linux")]
        let size = linux_content_size(window, sf).or_else(|| window.inner_size().ok());
        #[cfg(not(target_os = "linux"))]
        let size = window.inner_size().ok();
        match (window.outer_position(), size) {
            (Ok(pos), Some(size)) => Some((pos, size, sf)),
            _ => None,
        }
    };
    let state_description = describe_window_state(window);
    WindowSnapshot {
        minimized,
        maximized,
        geometry,
        state_description,
    }
}

#[derive(Clone)]
pub struct BoundsPersister {
    store: Store,
    generation: Arc<AtomicU64>,
    disarmed: Arc<AtomicBool>,
    write_lock: Arc<tokio::sync::Mutex<()>>,
    debounce: Duration,
}

impl BoundsPersister {
    pub fn new(store: Store) -> Self {
        Self {
            store,
            generation: Arc::new(AtomicU64::new(0)),
            disarmed: Arc::new(AtomicBool::new(false)),
            write_lock: Arc::new(tokio::sync::Mutex::new(())),
            debounce: Duration::from_millis(DEBOUNCE_MS),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_debounce(store: Store, debounce: Duration) -> Self {
        Self {
            store,
            generation: Arc::new(AtomicU64::new(0)),
            disarmed: Arc::new(AtomicBool::new(false)),
            write_lock: Arc::new(tokio::sync::Mutex::new(())),
            debounce,
        }
    }

    pub fn schedule<R: tauri::Runtime>(
        &self,
        window: WebviewWindow<R>,
    ) -> tauri::async_runtime::JoinHandle<()> {
        if self.disarmed.load(Ordering::Acquire) {
            return tauri::async_runtime::spawn(async {});
        }
        let r#gen = self.next_generation();
        tauri::async_runtime::spawn(self.clone().run_scheduled(r#gen, window))
    }

    /// Permanently disarms debounced writes and invalidates any pending task so
    /// resize/move events around closing or hiding cannot overwrite the shutdown snapshot.
    pub fn cancel(&self) {
        self.disarmed.store(true, Ordering::Release);
        self.next_generation();
    }

    fn next_generation(&self) -> u64 {
        self.generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    async fn run_scheduled<R: tauri::Runtime>(self, r#gen: u64, window: WebviewWindow<R>) {
        tokio::time::sleep(self.debounce).await;
        if self.disarmed.load(Ordering::Acquire) || self.generation.load(Ordering::SeqCst) != r#gen
        {
            return; // superseded by a later move/resize or cancelled for shutdown
        }
        let snapshot = capture_window_snapshot(&window);
        let _guard = self.write_lock.lock().await;
        if self.disarmed.load(Ordering::Acquire) || self.generation.load(Ordering::SeqCst) != r#gen
        {
            return;
        }
        self.write_snapshot(snapshot).await;
    }

    pub async fn persist_now<R: tauri::Runtime>(&self, window: &WebviewWindow<R>) {
        let snapshot = capture_window_snapshot(window);
        self.persist_snapshot(snapshot).await;
    }

    pub(crate) async fn persist_snapshot(&self, snapshot: WindowSnapshot) {
        let _guard = self.write_lock.lock().await;
        self.write_snapshot(snapshot).await;
    }

    async fn write_snapshot(&self, snapshot: WindowSnapshot) {
        log::debug!("window: bounds settled; {}", snapshot.state_description);
        app_log::record_event(
            "window",
            &format!("bounds settled; {}", snapshot.state_description),
        );
        if let Some(patch) =
            build_persist_patch(snapshot.minimized, snapshot.maximized, snapshot.geometry)
        {
            let _ = self.store.set_settings(patch).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bounds(width: f64, height: f64, x: Option<f64>, y: Option<f64>) -> Bounds {
        Bounds {
            width,
            height,
            x,
            y,
        }
    }

    fn monitor(x: f64, y: f64, width: f64, height: f64, scale_factor: f64) -> MonitorWorkArea {
        MonitorWorkArea {
            x,
            y,
            width,
            height,
            scale_factor,
        }
    }

    #[test]
    fn startup_reveal_waits_for_both_barriers_and_fires_once() {
        let reveal = StartupReveal::default();
        assert!(!reveal.is_revealed());
        assert_eq!(reveal.mark_bounds_ready(true), None);
        assert!(!reveal.is_revealed());
        assert_eq!(reveal.mark_ui_ready(), Some(true));
        assert!(reveal.is_revealed());
        assert_eq!(reveal.mark_ui_ready(), None);
        assert_eq!(reveal.claim_fallback(), None);

        let ui_first = StartupReveal::default();
        assert_eq!(ui_first.mark_ui_ready(), None);
        assert!(!ui_first.is_revealed());
        assert_eq!(ui_first.mark_bounds_ready(false), Some(false));
        assert!(ui_first.is_revealed());
        assert_eq!(ui_first.mark_ui_ready(), None);
        assert_eq!(ui_first.claim_fallback(), None);

        let fallback = StartupReveal::default();
        assert_eq!(fallback.claim_fallback(), None);
        assert_eq!(fallback.mark_bounds_ready(true), None);
        assert_eq!(fallback.claim_fallback(), Some(true));
        assert!(fallback.is_revealed());
        assert_eq!(fallback.mark_ui_ready(), None);
    }

    #[test]
    fn none_in_none_out() {
        assert_eq!(sanitize_bounds(&[], None), None);
    }

    #[test]
    fn enforces_minimum_size() {
        let got = sanitize_bounds(
            &[monitor(0.0, 0.0, 1920.0, 1080.0, 1.0)],
            Some(bounds(100.0, 100.0, Some(0.0), Some(0.0))),
        );
        assert_eq!(
            got,
            Some(bounds(MIN_WIDTH, MIN_HEIGHT, Some(0.0), Some(0.0)))
        );
    }

    #[test]
    fn missing_position_keeps_only_size() {
        let got = sanitize_bounds(
            &[monitor(0.0, 0.0, 1920.0, 1080.0, 1.0)],
            Some(bounds(800.0, 600.0, None, None)),
        );
        assert_eq!(got, Some(bounds(800.0, 600.0, None, None)));
    }

    #[test]
    fn on_screen_position_is_kept() {
        let monitors = [monitor(0.0, 0.0, 1920.0, 1080.0, 1.0)];
        let got = sanitize_bounds(
            &monitors,
            Some(bounds(800.0, 600.0, Some(100.0), Some(100.0))),
        );
        assert_eq!(got, Some(bounds(800.0, 600.0, Some(100.0), Some(100.0))));
    }

    #[test]
    fn off_screen_position_is_dropped_but_size_kept() {
        // A monitor that used to be at x=1920 (a second display to the
        // right) is gone — the saved window would open entirely off-screen.
        let monitors = [monitor(0.0, 0.0, 1920.0, 1080.0, 1.0)];
        let got = sanitize_bounds(
            &monitors,
            Some(bounds(800.0, 600.0, Some(2000.0), Some(100.0))),
        );
        assert_eq!(got, Some(bounds(800.0, 600.0, None, None)));
    }

    #[test]
    fn barely_overlapping_or_unreachable_titlebar_position_is_dropped() {
        let monitors = [monitor(0.0, 0.0, 1920.0, 1080.0, 1.0)];
        // 1px sliver on the right edge is not grabbable.
        assert_eq!(
            sanitize_bounds(
                &monitors,
                Some(bounds(800.0, 600.0, Some(1919.0), Some(100.0)))
            ),
            Some(bounds(800.0, 600.0, None, None))
        );
        // 1px sliver at the bottom edge is not grabbable.
        assert_eq!(
            sanitize_bounds(
                &monitors,
                Some(bounds(800.0, 600.0, Some(100.0), Some(1079.0)))
            ),
            Some(bounds(800.0, 600.0, None, None))
        );
        // Titlebar pushed above the top edge cannot be dragged.
        assert_eq!(
            sanitize_bounds(
                &monitors,
                Some(bounds(800.0, 600.0, Some(100.0), Some(-30.0)))
            ),
            Some(bounds(800.0, 600.0, None, None))
        );
        // Windows snap border (-7px) still leaves the titlebar reachable.
        assert_eq!(
            sanitize_bounds(
                &monitors,
                Some(bounds(800.0, 600.0, Some(-7.0), Some(-7.0)))
            ),
            Some(bounds(800.0, 600.0, Some(-7.0), Some(-7.0)))
        );
        // Minimized Windows sentinel (-32000, -32000) is always rejected.
        assert_eq!(
            sanitize_bounds(
                &monitors,
                Some(bounds(800.0, 600.0, Some(-32000.0), Some(-32000.0)))
            ),
            Some(bounds(800.0, 600.0, None, None))
        );
    }

    #[test]
    fn mixed_dpi_physical_coordinates_round_trip_without_drift() {
        // Primary 1080p @ 100% on the left, secondary 4K @ 150% on the right.
        let monitors = [
            monitor(0.0, 0.0, 1920.0, 1040.0, 1.0),
            monitor(1920.0, 0.0, 3840.0, 2100.0, 1.5),
        ];
        // Window sitting on the secondary 150% monitor at physical (2100, 120).
        let got = sanitize_bounds(
            &monitors,
            Some(bounds(1180.0, 740.0, Some(2100.0), Some(120.0))),
        );
        assert_eq!(got, Some(bounds(1180.0, 740.0, Some(2100.0), Some(120.0))));

        // Secondary 200% monitor positioned to the left of primary (negative physical X).
        let left_monitors = [
            monitor(-2560.0, 0.0, 2560.0, 1400.0, 2.0),
            monitor(0.0, 0.0, 1920.0, 1040.0, 1.0),
        ];
        let left = sanitize_bounds(
            &left_monitors,
            Some(bounds(1000.0, 700.0, Some(-2400.0), Some(100.0))),
        );
        assert_eq!(
            left,
            Some(bounds(1000.0, 700.0, Some(-2400.0), Some(100.0)))
        );
    }

    #[test]
    fn position_overlapping_any_monitor_counts_as_on_screen() {
        let monitors = [
            monitor(0.0, 0.0, 1920.0, 1080.0, 1.0),
            monitor(1920.0, 0.0, 1920.0, 1080.0, 1.0),
        ];
        let got = sanitize_bounds(
            &monitors,
            Some(bounds(800.0, 600.0, Some(1800.0), Some(100.0))),
        );
        assert_eq!(got, Some(bounds(800.0, 600.0, Some(1800.0), Some(100.0))));
    }

    #[test]
    fn a_fractional_size_is_kept_as_saved() {
        let got = sanitize_bounds(&[], Some(bounds(708.8, 513.6, None, None)));
        assert_eq!(got, Some(bounds(708.8, 520.0, None, None)));
    }

    #[test]
    fn non_finite_dimensions_are_rejected() {
        let got = sanitize_bounds(
            &[monitor(0.0, 0.0, 1920.0, 1080.0, 1.0)],
            Some(bounds(f64::NAN, 600.0, None, None)),
        );
        assert_eq!(got, None);
    }

    #[test]
    fn centers_symmetrically_within_work_area() {
        let (x, y) = calculate_center_position((0.0, 0.0, 1920.0, 1080.0), 1180.0, 740.0);
        assert_eq!((x, y), (370.0, 170.0));
    }

    #[test]
    fn centers_symmetrically_with_menu_bar_and_dock_offsets() {
        // e.g. macOS work area: menu bar at top (y=25), dock at bottom (height reduced)
        let (x, y) = calculate_center_position((0.0, 25.0, 1920.0, 980.0), 1180.0, 740.0);
        assert_eq!((x, y), (370.0, 145.0));
    }

    #[test]
    fn centers_symmetrically_on_secondary_monitor() {
        let (x, y) = calculate_center_position((1920.0, 0.0, 2560.0, 1440.0), 1180.0, 740.0);
        assert_eq!((x, y), (2610.0, 350.0));
    }

    #[test]
    fn clamps_to_work_area_when_window_exceeds_monitor() {
        let (x, y) = calculate_center_position((100.0, 50.0, 1000.0, 600.0), 1180.0, 740.0);
        assert_eq!((x, y), (100.0, 50.0));
    }

    #[test]
    fn persist_patch_skips_minimized_sentinel_and_zero_sized_geometry() {
        let normal = Some((
            PhysicalPosition::new(200, 100),
            PhysicalSize::new(1500, 1000),
            1.25,
        ));
        assert_eq!(build_persist_patch(true, false, normal), None);
        assert_eq!(build_persist_patch(true, true, None), None);
        assert_eq!(
            build_persist_patch(
                false,
                false,
                Some((
                    PhysicalPosition::new(-32000, -32000),
                    PhysicalSize::new(160, 28),
                    1.0,
                ))
            ),
            None
        );

        let max_patch = build_persist_patch(false, true, normal).unwrap();
        assert_eq!(max_patch.get("windowMaximized"), Some(&Value::Bool(true)));
        assert!(!max_patch.contains_key("windowBounds"));

        let zero_patch = build_persist_patch(
            false,
            false,
            Some((PhysicalPosition::new(0, 0), PhysicalSize::new(0, 600), 1.0)),
        )
        .unwrap();
        assert_eq!(zero_patch.get("windowMaximized"), Some(&Value::Bool(false)));
        assert!(!zero_patch.contains_key("windowBounds"));

        let normal_patch = build_persist_patch(false, false, normal).unwrap();
        assert_eq!(
            normal_patch.get("windowMaximized"),
            Some(&Value::Bool(false))
        );
        assert_eq!(
            normal_patch.get("windowBounds"),
            Some(&serde_json::json!({
                "width": 1200.0,
                "height": 800.0,
                "x": 200.0,
                "y": 100.0,
            }))
        );
    }

    #[test]
    fn parse_bounds_handles_valid_partial_and_malformed_values() {
        let cases: Vec<(Option<Value>, Option<Bounds>)> = vec![
            (None, None),
            (Some(Value::Null), None),
            (Some(serde_json::json!([800, 600])), None),
            (Some(serde_json::json!({ "width": 800 })), None),
            (Some(serde_json::json!({ "height": 600 })), None),
            (
                Some(serde_json::json!({ "width": "800", "height": 600 })),
                None,
            ),
            (
                Some(serde_json::json!({ "width": 900.5, "height": 650.0 })),
                Some(bounds(900.5, 650.0, None, None)),
            ),
            (
                Some(serde_json::json!({ "width": 900, "height": 650, "x": 120, "y": -10 })),
                Some(bounds(900.0, 650.0, Some(120.0), Some(-10.0))),
            ),
            (
                Some(serde_json::json!({ "width": 900, "height": 650, "x": "bad", "y": 50 })),
                Some(bounds(900.0, 650.0, None, Some(50.0))),
            ),
        ];
        for (input, expected) in cases {
            assert_eq!(parse_bounds(input.as_ref()), expected, "input={input:?}");
        }
    }

    #[tokio::test]
    async fn bounds_persister_debounces_schedule_and_keeps_bounds_when_maximized() {
        let dir = std::env::temp_dir().join(format!("ftpeach-bounds-{}", uuid::Uuid::new_v4()));
        let store = Store::new_at(dir.clone());
        let default_persister = BoundsPersister::new(store.clone());
        assert_eq!(
            default_persister.debounce,
            Duration::from_millis(DEBOUNCE_MS)
        );
        let persister = BoundsPersister::with_debounce(store.clone(), Duration::ZERO);
        let app = tauri::test::mock_app();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();

        // Pre-seed windowMaximized=true so the unmaximized mock window flipping it to false
        // is observable only when a non-superseded generation persists.
        store
            .set_settings(JsonMap::from_iter([(
                "windowMaximized".into(),
                Value::Bool(true),
            )]))
            .await
            .unwrap();

        // A superseded generation exits after debounce without writing to the store.
        let superseded = persister.next_generation();
        let _newer = persister.next_generation();
        persister
            .clone()
            .run_scheduled(superseded, window.clone())
            .await;
        assert_eq!(
            store.get_settings().await.get("windowMaximized"),
            Some(&Value::Bool(true)),
            "superseded schedule must not persist"
        );

        // The latest schedule() persists once its debounce elapses, awaited via JoinHandle
        // so the test never depends on wall-clock sleeps under slow instrumented runs.
        persister.schedule(window.clone()).await.unwrap();
        let after_debounce = store.get_settings().await;
        assert_eq!(
            after_debounce.get("windowMaximized"),
            Some(&Value::Bool(false))
        );

        // Pre-saved normal bounds survive when a maximized window persists.
        let saved_bounds = serde_json::json!({
            "width": 1100.0,
            "height": 720.0,
            "x": 150.0,
            "y": 80.0,
        });
        store
            .set_settings(JsonMap::from_iter([
                ("windowBounds".into(), saved_bounds.clone()),
                ("windowMaximized".into(), Value::Bool(false)),
            ]))
            .await
            .unwrap();
        persister
            .persist_snapshot(WindowSnapshot {
                minimized: false,
                maximized: true,
                geometry: Some((
                    PhysicalPosition::new(0, 0),
                    PhysicalSize::new(1920, 1040),
                    1.0,
                )),
                state_description: "maximized".into(),
            })
            .await;
        let after_max = store.get_settings().await;
        assert_eq!(after_max.get("windowMaximized"), Some(&Value::Bool(true)));
        assert_eq!(after_max.get("windowBounds"), Some(&saved_bounds));

        // Minimized snapshots leave both windowMaximized and windowBounds untouched.
        persister
            .persist_snapshot(WindowSnapshot {
                minimized: true,
                maximized: false,
                geometry: None,
                state_description: "minimized".into(),
            })
            .await;
        let after_min = store.get_settings().await;
        assert_eq!(after_min.get("windowMaximized"), Some(&Value::Bool(true)));
        assert_eq!(after_min.get("windowBounds"), Some(&saved_bounds));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn cancel_suppresses_a_pending_debounced_bounds_write() {
        let dir =
            std::env::temp_dir().join(format!("ftpeach-bounds-cancel-{}", uuid::Uuid::new_v4()));
        let store = Store::new_at(dir.clone());
        let persister = BoundsPersister::with_debounce(store.clone(), Duration::from_millis(40));
        let app = tauri::test::mock_app();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();

        store
            .set_settings(JsonMap::from_iter([(
                "windowMaximized".into(),
                Value::Bool(true),
            )]))
            .await
            .unwrap();

        let handle = persister.schedule(window.clone());
        persister.cancel();
        handle.await.unwrap();
        persister.schedule(window).await.unwrap();

        assert_eq!(
            store.get_settings().await.get("windowMaximized"),
            Some(&Value::Bool(true)),
            "cancelled debounced write and post-cancel schedules must not overwrite saved bounds"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn startup_reveal_mark_revealed_wakes_done_notifier_and_blocks_later_reveals() {
        let reveal = StartupReveal::default();
        assert!(!reveal.is_revealed());
        let done = reveal.done_notifier();
        let notified = done.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        reveal.mark_revealed();
        assert!(reveal.is_revealed());
        tokio::time::timeout(Duration::from_millis(100), notified)
            .await
            .expect("mark_revealed must notify done_notifier");

        // Once revealed, neither bounds, UI readiness, nor fallback may reveal again.
        assert_eq!(reveal.mark_bounds_ready(true), None);
        assert_eq!(reveal.mark_ui_ready(), None);
        assert_eq!(reveal.claim_fallback(), None);
    }

    #[tokio::test]
    async fn startup_reveal_wait_revealed_wakes_all_waiters_on_ui_ready_and_fallback() {
        // Path 1: bounds_ready + ui_ready wakes multiple concurrent waiters (fallback + deferred startup work).
        let reveal = Arc::new(StartupReveal::default());
        let w1 = {
            let reveal = Arc::clone(&reveal);
            tokio::spawn(async move { reveal.wait_revealed().await })
        };
        let w2 = {
            let reveal = Arc::clone(&reveal);
            tokio::spawn(async move { reveal.wait_revealed().await })
        };
        tokio::task::yield_now().await;
        assert_eq!(reveal.mark_bounds_ready(false), None);
        assert_eq!(reveal.mark_ui_ready(), Some(false));
        tokio::time::timeout(Duration::from_millis(100), async {
            w1.await.unwrap();
            w2.await.unwrap();
        })
        .await
        .expect("both waiters must wake on ui_ready");
        // Calling wait_revealed after reveal returns immediately.
        tokio::time::timeout(Duration::from_millis(100), reveal.wait_revealed())
            .await
            .expect("wait_revealed after reveal must return immediately");

        // Path 2: fallback timeout wakes waiters even when UI never signals readiness.
        let fallback_reveal = Arc::new(StartupReveal::default());
        let fw1 = {
            let reveal = Arc::clone(&fallback_reveal);
            tokio::spawn(async move { reveal.wait_revealed().await })
        };
        let fw2 = {
            let reveal = Arc::clone(&fallback_reveal);
            tokio::spawn(async move { reveal.wait_revealed().await })
        };
        tokio::task::yield_now().await;
        assert_eq!(fallback_reveal.mark_bounds_ready(true), None);
        assert_eq!(fallback_reveal.claim_fallback(), Some(true));
        tokio::time::timeout(Duration::from_millis(100), async {
            fw1.await.unwrap();
            fw2.await.unwrap();
        })
        .await
        .expect("both waiters must wake on fallback");
    }
}
