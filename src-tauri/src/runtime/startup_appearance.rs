//! Applies the saved theme, color scheme, language, scale, and layout snapshot
//! to the main window before its first paint, so startup renders directly in
//! the user's chosen appearance and geometry without a flash or jump.

use crate::store::{COLOR_SCHEMES, JsonMap};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::LazyLock;
use tauri::Theme;
#[cfg(not(target_os = "linux"))]
use tauri::utils::config::Color;

const PALETTES_CSS: &str = include_str!("../../../src/styles/palettes.css");

const SUPPORTED_LANGUAGES: &[&str] = &[
    "id", "cs", "da", "de", "en", "es", "fr", "it", "hu", "nl", "pl", "pt-BR", "ro", "sv", "vi",
    "tr", "el", "ru", "uk", "he", "ar", "hi", "th", "ko", "ja", "zh-Hans", "zh-Hant",
];

const FILE_COLUMNS: &[&str] = &[
    "size",
    "modifiedAt",
    "addedAt",
    "createdAt",
    "type",
    "permissions",
    "owner",
    "group",
];

const FILE_WIDTH_COLUMNS: &[&str] = &[
    "name",
    "size",
    "modifiedAt",
    "addedAt",
    "createdAt",
    "type",
    "permissions",
    "owner",
    "group",
];

const TRANSFER_COLUMNS: &[&str] = &[
    "file",
    "route",
    "size",
    "transferred",
    "progress",
    "speed",
    "remaining",
    "status",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PaletteColors {
    pub(crate) background: [u8; 3],
    pub(crate) border: [u8; 3],
    pub(crate) panel: [u8; 3],
}

const FALLBACK_DARK: PaletteColors = PaletteColors {
    background: [20, 19, 18],
    border: [41, 38, 34],
    panel: [26, 25, 23],
};

const FALLBACK_LIGHT: PaletteColors = PaletteColors {
    background: [242, 240, 237],
    border: [201, 195, 188],
    panel: [250, 249, 247],
};

static PALETTE_TABLE: LazyLock<HashMap<(String, bool), PaletteColors>> =
    LazyLock::new(|| parse_palettes(PALETTES_CSS));

fn strip_css_comments(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("/*") {
        out.push_str(&rest[..start]);
        match rest[start + 2..].find("*/") {
            Some(end) => rest = &rest[start + 2 + end + 2..],
            None => return out,
        }
    }
    out.push_str(rest);
    out
}

fn parse_hex_rgb(value: &str) -> Option<[u8; 3]> {
    let hex = value.trim().strip_prefix('#')?;
    if hex.len() != 6 || !hex.is_ascii() {
        return None;
    }
    let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
    let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
    let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
    Some([r, g, b])
}

fn extract_scheme_name(selectors: &str) -> Option<&str> {
    if selectors.contains(":not(") || selectors.contains(":is(") {
        return None;
    }
    let marker = "[data-color-scheme='";
    let start = selectors.find(marker)? + marker.len();
    let end = selectors[start..].find("']")?;
    let name = &selectors[start..start + end];
    (!name.is_empty()).then_some(name)
}

fn parse_palettes(css: &str) -> HashMap<(String, bool), PaletteColors> {
    let clean = strip_css_comments(css);
    let mut map = HashMap::new();
    for block in clean.split('}') {
        let Some((selectors, body)) = block.split_once('{') else {
            continue;
        };
        let Some(scheme) = extract_scheme_name(selectors) else {
            continue;
        };
        let light = selectors.contains("[data-theme='light']");
        let mut bg_base = None;
        let mut bg_panel = None;
        let mut border = None;
        let mut border_soft = None;
        let mut window_border = None;
        for decl in body.split(';') {
            let Some((prop, value)) = decl.split_once(':') else {
                continue;
            };
            match prop.trim() {
                "--bg-base" => bg_base = parse_hex_rgb(value),
                "--bg-panel" => bg_panel = parse_hex_rgb(value),
                "--border" => border = parse_hex_rgb(value),
                "--border-soft" => border_soft = parse_hex_rgb(value),
                "--window-border" => window_border = parse_hex_rgb(value),
                _ => {}
            }
        }
        let resolved_border = window_border.or(if light { border } else { border_soft });
        if let (Some(background), Some(border), Some(panel)) = (bg_base, resolved_border, bg_panel)
        {
            map.insert(
                (scheme.to_owned(), light),
                PaletteColors {
                    background,
                    border,
                    panel,
                },
            );
        }
    }
    map
}

pub(crate) fn palette_colors(color_scheme: &str, light: bool) -> PaletteColors {
    PALETTE_TABLE
        .get(&(color_scheme.to_owned(), light))
        .copied()
        .unwrap_or(if light { FALLBACK_LIGHT } else { FALLBACK_DARK })
}

fn detect_system_light() -> Option<bool> {
    #[cfg(windows)]
    {
        windows_registry::CURRENT_USER
            .open(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
            .and_then(|key| key.get_u32("AppsUseLightTheme"))
            .ok()
            .map(|value| value != 0)
    }
    #[cfg(target_os = "linux")]
    {
        super::system_theme::read_startup()
            .ok()
            .flatten()
            .map(|theme| theme == "light")
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        None
    }
}

fn normalize_theme_pref(value: Option<&str>) -> &'static str {
    match value {
        Some("light") => "light",
        Some("dark") => "dark",
        _ => "system",
    }
}

fn normalize_color_scheme(value: Option<&str>) -> &'static str {
    value
        .and_then(|scheme| COLOR_SCHEMES.iter().copied().find(|&known| known == scheme))
        .unwrap_or("peach")
}

fn normalize_language(value: Option<&str>) -> Option<&'static str> {
    let raw = value?;
    SUPPORTED_LANGUAGES
        .iter()
        .copied()
        .find(|&known| known.eq_ignore_ascii_case(raw))
}

fn normalize_percent(value: Option<&Value>, min: f64, max: f64, default: u16) -> u16 {
    value
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .map(|n| n.clamp(min, max).round() as u16)
        .unwrap_or(default)
}

fn normalize_bounded_f64(value: Option<&Value>, min: f64, max: f64, default: f64) -> f64 {
    value
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && (min..=max).contains(n))
        .unwrap_or(default)
}

fn normalize_pane_orientation(value: Option<&str>) -> &'static str {
    match value {
        Some("vertical") => "vertical",
        _ => "horizontal",
    }
}

fn normalize_static_list(value: &Value, allowed: &[&'static str]) -> Option<Vec<&'static str>> {
    let items = value.as_array()?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let name = item.as_str()?;
        if let Some(&known) = allowed.iter().find(|&&candidate| candidate == name)
            && !out.contains(&known)
        {
            out.push(known);
        }
    }
    Some(out)
}

fn normalize_width_map(
    value: &Value,
    allowed: &[&'static str],
) -> Option<BTreeMap<&'static str, f64>> {
    let obj = value.as_object()?;
    let mut out = BTreeMap::new();
    for (key, raw_width) in obj {
        let Some(&known) = allowed.iter().find(|&&candidate| candidate == key) else {
            continue;
        };
        if let Some(width) = raw_width
            .as_f64()
            .filter(|n| n.is_finite() && (0.0..=100_000.0).contains(n))
        {
            out.insert(known, width);
        }
    }
    Some(out)
}

#[derive(Clone, Debug, PartialEq, Serialize)]
struct PaneColumnsPayload {
    a: Vec<&'static str>,
    b: Vec<&'static str>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
struct PaneColumnWidthsPayload {
    a: BTreeMap<&'static str, f64>,
    b: BTreeMap<&'static str, f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
struct FrameColorsPayload {
    background: [u8; 3],
    border: [u8; 3],
    panel: [u8; 3],
}

fn normalize_pane_columns(value: Option<&Value>) -> Option<PaneColumnsPayload> {
    let value = value?;
    if let Some(shared) = normalize_static_list(value, FILE_COLUMNS) {
        return Some(PaneColumnsPayload {
            a: shared.clone(),
            b: shared,
        });
    }
    let obj = value.as_object()?;
    let a = normalize_static_list(obj.get("a")?, FILE_COLUMNS)?;
    let b = normalize_static_list(obj.get("b")?, FILE_COLUMNS)?;
    Some(PaneColumnsPayload { a, b })
}

fn normalize_pane_column_widths(value: Option<&Value>) -> Option<PaneColumnWidthsPayload> {
    let obj = value?.as_object()?;
    if let (Some(a_val), Some(b_val)) = (obj.get("a"), obj.get("b"))
        && a_val.is_object()
        && b_val.is_object()
    {
        return Some(PaneColumnWidthsPayload {
            a: normalize_width_map(a_val, FILE_WIDTH_COLUMNS)?,
            b: normalize_width_map(b_val, FILE_WIDTH_COLUMNS)?,
        });
    }
    let shared = normalize_width_map(value?, FILE_WIDTH_COLUMNS)?;
    Some(PaneColumnWidthsPayload {
        a: shared.clone(),
        b: shared,
    })
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct StartupLayoutPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<&'static str>,
    interface_scale: u16,
    file_list_scale: u16,
    show_local_pane: bool,
    show_remote_pane: bool,
    show_transfer_queue: bool,
    log_enabled: bool,
    colored_tabs: bool,
    save_session_on_exit: bool,
    pane_orientation: &'static str,
    split_ratio: f64,
    transfer_queue_height: f64,
    log_panel_height: f64,
    transfer_log_split_ratio: f64,
    terminal_split_ratio: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_columns: Option<PaneColumnsPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    remote_columns: Option<PaneColumnsPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_column_widths: Option<PaneColumnWidthsPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    remote_column_widths: Option<PaneColumnWidthsPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    transfer_column_widths: Option<BTreeMap<&'static str, f64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    transfer_hidden_columns: Option<Vec<&'static str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    transfer_column_order: Option<Vec<&'static str>>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct StartupAppearance {
    theme_pref: &'static str,
    color_scheme: &'static str,
    resolved_light: Option<bool>,
    layout: StartupLayoutPayload,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InitPayload<'a> {
    theme: &'static str,
    color_scheme: &'static str,
    resolved_theme: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    frame_colors: Option<FrameColorsPayload>,
    #[serde(flatten)]
    layout: &'a StartupLayoutPayload,
}

impl StartupAppearance {
    pub(crate) fn from_settings(settings: &JsonMap) -> Self {
        Self::from_settings_with(settings, detect_system_light)
    }

    fn from_settings_with<F>(settings: &JsonMap, system_light: F) -> Self
    where
        F: FnOnce() -> Option<bool>,
    {
        let theme_pref = normalize_theme_pref(settings.get("theme").and_then(Value::as_str));
        let color_scheme =
            normalize_color_scheme(settings.get("colorScheme").and_then(Value::as_str));
        let resolved_light = match theme_pref {
            "light" => Some(true),
            "dark" => Some(false),
            _ => system_light(),
        };
        let language = normalize_language(settings.get("language").and_then(Value::as_str));
        let interface_scale = normalize_percent(settings.get("interfaceScale"), 80.0, 150.0, 100);
        let file_list_scale = normalize_percent(settings.get("fileListScale"), 80.0, 160.0, 100);
        let show_local_pane = settings.get("showLocalPane").and_then(Value::as_bool) != Some(false);
        let show_remote_pane =
            settings.get("showRemotePane").and_then(Value::as_bool) != Some(false);
        let show_transfer_queue =
            settings.get("showTransferQueue").and_then(Value::as_bool) != Some(false);
        let log_enabled = settings.get("logEnabled").and_then(Value::as_bool) == Some(true);
        let colored_tabs = settings.get("coloredTabs").and_then(Value::as_bool) != Some(false);
        let save_session_on_exit =
            settings.get("saveSessionOnExit").and_then(Value::as_bool) != Some(false);
        let pane_orientation =
            normalize_pane_orientation(settings.get("paneOrientation").and_then(Value::as_str));
        let split_ratio = normalize_bounded_f64(settings.get("splitRatio"), 0.0, 1.0, 0.5);
        let transfer_queue_height =
            normalize_bounded_f64(settings.get("transferQueueHeight"), 0.0, 100_000.0, 118.0);
        let log_panel_height =
            normalize_bounded_f64(settings.get("logPanelHeight"), 0.0, 100_000.0, 118.0);
        let transfer_log_split_ratio =
            normalize_bounded_f64(settings.get("transferLogSplitRatio"), 0.0, 1.0, 0.5);
        let terminal_split_ratio =
            normalize_bounded_f64(settings.get("terminalSplitRatio"), 0.0, 1.0, 0.5)
                .clamp(0.01, 0.99);
        let local_columns = normalize_pane_columns(settings.get("localColumns"));
        let remote_columns = normalize_pane_columns(settings.get("remoteColumns"));
        let local_column_widths = normalize_pane_column_widths(settings.get("localColumnWidths"));
        let remote_column_widths = normalize_pane_column_widths(settings.get("remoteColumnWidths"));
        let transfer_column_widths = settings
            .get("transferColumnWidths")
            .and_then(|v| normalize_width_map(v, TRANSFER_COLUMNS));
        let transfer_hidden_columns = settings
            .get("transferHiddenColumns")
            .and_then(|v| normalize_static_list(v, TRANSFER_COLUMNS));
        let transfer_column_order = settings
            .get("transferColumnOrder")
            .and_then(|v| normalize_static_list(v, TRANSFER_COLUMNS));
        Self {
            theme_pref,
            color_scheme,
            resolved_light,
            layout: StartupLayoutPayload {
                language,
                interface_scale,
                file_list_scale,
                show_local_pane,
                show_remote_pane,
                show_transfer_queue,
                log_enabled,
                colored_tabs,
                save_session_on_exit,
                pane_orientation,
                split_ratio,
                transfer_queue_height,
                log_panel_height,
                transfer_log_split_ratio,
                terminal_split_ratio,
                local_columns,
                remote_columns,
                local_column_widths,
                remote_column_widths,
                transfer_column_widths,
                transfer_hidden_columns,
                transfer_column_order,
            },
        }
    }

    /// Native window theme passed to `WebviewWindowBuilder::theme`.
    /// On Windows and macOS, `None` keeps `"system"` following OS switches;
    /// on Linux, `None` forces light GTK decorations, so we pass the resolved theme.
    pub(crate) fn native_theme(&self) -> Option<Theme> {
        match self.theme_pref {
            "light" => Some(Theme::Light),
            "dark" => Some(Theme::Dark),
            _ => {
                #[cfg(target_os = "linux")]
                {
                    self.resolved_light
                        .map(|light| if light { Theme::Light } else { Theme::Dark })
                }
                #[cfg(not(target_os = "linux"))]
                {
                    None
                }
            }
        }
    }

    #[cfg(not(target_os = "linux"))]
    pub(crate) fn background_color(&self) -> Option<Color> {
        let light = self.resolved_light?;
        let [r, g, b] = palette_colors(self.color_scheme, light).background;
        Some(Color(r, g, b, 255))
    }

    /// Runs before `index.html` parses so the first style calculation and React
    /// render already see the saved theme, color scheme, language, scale, and layout.
    pub(crate) fn init_script(&self) -> String {
        let frame_colors = self.resolved_light.map(|light| {
            let colors = palette_colors(self.color_scheme, light);
            FrameColorsPayload {
                background: colors.background,
                border: colors.border,
                panel: colors.panel,
            }
        });
        let payload = InitPayload {
            theme: self.theme_pref,
            color_scheme: self.color_scheme,
            resolved_theme: self
                .resolved_light
                .map(|light| if light { "light" } else { "dark" }),
            frame_colors,
            layout: &self.layout,
        };
        // Only static allowlisted enum names, booleans, and bounded numbers enter
        // this JSON; no arbitrary user text ever reaches executable code.
        let json = serde_json::to_string(&payload).expect("startup appearance is serializable");
        format!(
            "(function(){{var a={json};var t=a.resolvedTheme||(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');window.__FTPEACH_INITIAL_APPEARANCE__=a;function apply(r){{r.dataset.theme=t;r.dataset.colorScheme=a.colorScheme;r.dataset.interfaceScale=String(a.interfaceScale);r.style.setProperty('--interface-scale','1');r.style.setProperty('--file-list-scale',String(a.fileListScale/100));}}if(document.documentElement){{apply(document.documentElement);}}else{{new MutationObserver(function(_,o){{if(document.documentElement){{apply(document.documentElement);o.disconnect();}}}}).observe(document,{{childList:true}});}}}})();"
        )
    }

    /// Finishes native frame styling on the hidden window before `show()`.
    pub(crate) fn apply_before_show(&self, app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
        let light = self
            .resolved_light
            .unwrap_or_else(|| matches!(window.theme(), Ok(Theme::Light)));
        let colors = palette_colors(self.color_scheme, light);
        #[cfg(not(target_os = "linux"))]
        if self.resolved_light.is_none() {
            let [r, g, b] = colors.background;
            let _ = window.set_background_color(Some(Color(r, g, b, 255)));
        }
        apply_window_border_color(window, colors.border);
        if let Ok(appearance) = serde_json::from_value(serde_json::json!({
            "light": light,
            "colorScheme": self.color_scheme,
            "background": colors.panel,
        })) {
            let _ = super::confirmation_window::update_appearance(app, appearance);
        }
    }
}

/// Applies the 1px DWM border color Windows 11 draws around a frameless window.
pub(crate) fn apply_window_border_color(
    window: &tauri::WebviewWindow,
    [red, green, blue]: [u8; 3],
) {
    #[cfg(windows)]
    {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        use windows::Win32::{
            Foundation::HWND,
            Graphics::Dwm::{DWMWA_BORDER_COLOR, DwmSetWindowAttribute},
        };

        let Ok(handle) = window.window_handle() else {
            return;
        };
        let RawWindowHandle::Win32(handle) = handle.as_raw() else {
            return;
        };
        // COLORREF is 0x00BBGGRR, the reverse of the RGB order it arrives in.
        let color = u32::from(red) | (u32::from(green) << 8) | (u32::from(blue) << 16);
        let hwnd = HWND(handle.hwnd.get() as *mut std::ffi::c_void);
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR,
                std::ptr::from_ref(&color).cast(),
                std::mem::size_of_val(&color) as u32,
            );
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (window, red, green, blue);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_every_known_color_scheme_in_both_themes() {
        for &scheme in COLOR_SCHEMES {
            for light in [false, true] {
                assert!(
                    PALETTE_TABLE.contains_key(&(scheme.to_owned(), light)),
                    "missing palette entry for {scheme} (light={light})"
                );
            }
        }
        assert_eq!(palette_colors("peach", false), FALLBACK_DARK);
        assert_eq!(palette_colors("peach", true), FALLBACK_LIGHT);
        assert_eq!(
            palette_colors("ocean", true),
            PaletteColors {
                background: [237, 243, 248],
                border: [173, 189, 206],
                panel: [248, 251, 255],
            }
        );
        assert_eq!(
            palette_colors("nord", false),
            PaletteColors {
                background: [36, 41, 51],
                border: [67, 76, 94],
                panel: [46, 52, 64],
            }
        );
    }

    #[test]
    fn supported_languages_match_locale_files_on_disk() {
        let locales_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("src")
            .join("i18n")
            .join("locales");
        let mut disk_locales: Vec<String> = std::fs::read_dir(&locales_dir)
            .expect("locales directory must exist")
            .filter_map(|entry| {
                let path = entry.ok()?.path();
                if path.extension().and_then(|e| e.to_str()) == Some("json") {
                    path.file_stem()?.to_str().map(str::to_owned)
                } else {
                    None
                }
            })
            .collect();
        disk_locales.sort();
        let mut allowed: Vec<String> = SUPPORTED_LANGUAGES
            .iter()
            .map(|s| (*s).to_owned())
            .collect();
        allowed.sort();
        assert_eq!(allowed, disk_locales);
    }

    #[test]
    fn resolves_saved_theme_and_system_preference_without_reading_os_in_explicit_modes() {
        let mut settings = JsonMap::new();
        settings.insert("theme".into(), Value::String("light".into()));
        settings.insert("colorScheme".into(), Value::String("ocean".into()));
        let appearance = StartupAppearance::from_settings_with(&settings, || {
            panic!("explicit light theme must not query OS theme")
        });
        assert_eq!(appearance.theme_pref, "light");
        assert_eq!(appearance.color_scheme, "ocean");
        assert_eq!(appearance.resolved_light, Some(true));
        assert_eq!(appearance.native_theme(), Some(Theme::Light));

        let mut dark_settings = JsonMap::new();
        dark_settings.insert("theme".into(), Value::String("dark".into()));
        let appearance = StartupAppearance::from_settings_with(&dark_settings, || {
            panic!("explicit dark theme must not query OS theme")
        });
        assert_eq!(appearance.theme_pref, "dark");
        assert_eq!(appearance.resolved_light, Some(false));
        assert_eq!(appearance.native_theme(), Some(Theme::Dark));

        let mut default_settings = JsonMap::new();
        default_settings.insert("colorScheme".into(), Value::String("unknown-scheme".into()));
        let appearance = StartupAppearance::from_settings_with(&default_settings, || Some(true));
        assert_eq!(appearance.theme_pref, "system");
        assert_eq!(appearance.color_scheme, "peach");
        assert_eq!(appearance.resolved_light, Some(true));
        #[cfg(not(target_os = "linux"))]
        assert_eq!(appearance.native_theme(), None);
        #[cfg(target_os = "linux")]
        assert_eq!(appearance.native_theme(), Some(Theme::Light));
    }

    #[test]
    fn init_script_embeds_sanitized_appearance_and_handles_missing_resolved_theme() {
        let mut settings = JsonMap::new();
        settings.insert("theme".into(), Value::String("system".into()));
        settings.insert("colorScheme".into(), Value::String("nord".into()));

        let resolved = StartupAppearance::from_settings_with(&settings, || Some(true));
        let script = resolved.init_script();
        assert!(
            script.contains(r#"{"theme":"system","colorScheme":"nord","resolvedTheme":"light""#),
            "unexpected script: {script}"
        );
        assert!(
            script.contains(r#""frameColors":{"background":"#),
            "expected resolved frame colors in script: {script}"
        );

        let deferred = StartupAppearance::from_settings_with(&settings, || None);
        let script = deferred.init_script();
        assert!(
            script.contains(r#"{"theme":"system","colorScheme":"nord","resolvedTheme":null"#),
            "unexpected script: {script}"
        );
        assert!(
            !script.contains(r#""frameColors""#),
            "unresolved theme must not emit frameColors: {script}"
        );
    }

    #[test]
    fn init_script_embeds_validated_language_scale_layout_and_drops_untrusted_text() {
        let settings: JsonMap = serde_json::from_value(serde_json::json!({
            "theme": "light",
            "colorScheme": "ocean",
            "language": "zh-hans",
            "interfaceScale": 125,
            "fileListScale": 115,
            "showLocalPane": true,
            "showRemotePane": false,
            "showTransferQueue": false,
            "logEnabled": true,
            "coloredTabs": false,
            "saveSessionOnExit": false,
            "paneOrientation": "vertical",
            "splitRatio": 0.65,
            "transferQueueHeight": 210,
            "logPanelHeight": 160,
            "transferLogSplitRatio": 0.4,
            "terminalSplitRatio": 0.35,
            "localColumns": { "a": ["size", "</script>", "addedAt", "type"], "b": ["modifiedAt"] },
            "localColumnWidths": { "a": { "name": 280, "addedAt": 160, "evil\"key": 999 }, "b": { "size": 96 } },
            "transferColumnWidths": { "file": 240, "injected": 123 },
            "transferHiddenColumns": ["transferred", "unknown"],
            "transferColumnOrder": ["file", "status", "bad"]
        }))
        .unwrap();

        let appearance = StartupAppearance::from_settings_with(&settings, || None);
        assert_eq!(appearance.layout.language, Some("zh-Hans"));
        assert_eq!(appearance.layout.interface_scale, 125);
        assert_eq!(appearance.layout.file_list_scale, 115);
        assert!(!appearance.layout.show_remote_pane);
        assert!(!appearance.layout.show_transfer_queue);
        assert!(appearance.layout.log_enabled);
        assert!(!appearance.layout.colored_tabs);
        assert!(!appearance.layout.save_session_on_exit);
        assert_eq!(appearance.layout.pane_orientation, "vertical");
        assert_eq!(appearance.layout.split_ratio, 0.65);

        let script = appearance.init_script();
        assert!(script.contains(r#""language":"zh-Hans""#));
        assert!(script.contains(r#""interfaceScale":125"#));
        assert!(script.contains(r#""fileListScale":115"#));
        assert!(script.contains(r#""saveSessionOnExit":false"#));
        assert!(script.contains(r#""paneOrientation":"vertical""#));
        assert!(
            script.contains(r#""localColumns":{"a":["size","addedAt","type"],"b":["modifiedAt"]}"#)
        );
        assert!(script.contains(r#""addedAt":160.0"#));
        assert!(script.contains(r#""name":280.0"#));
        assert!(script.contains(r#""b":{"size":96.0}"#));
        assert!(script.contains(r#""transferColumnWidths":{"file":240.0}"#));
        assert!(script.contains(r#""transferHiddenColumns":["transferred"]"#));
        assert!(script.contains(r#""transferColumnOrder":["file","status"]"#));
        assert!(!script.contains("</script>"));
        assert!(!script.contains("evil"));
        assert!(!script.contains("injected"));

        let untrusted_lang: JsonMap = serde_json::from_value(serde_json::json!({
            "language": "en';alert(1)//",
            "interfaceScale": 999,
            "splitRatio": 5.0
        }))
        .unwrap();
        let sanitized = StartupAppearance::from_settings_with(&untrusted_lang, || Some(false));
        assert_eq!(sanitized.layout.language, None);
        assert_eq!(sanitized.layout.interface_scale, 150);
        assert_eq!(sanitized.layout.split_ratio, 0.5);
        assert!(!sanitized.init_script().contains("alert"));
    }
}
