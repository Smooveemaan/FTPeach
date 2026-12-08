//! Applies the saved theme and color scheme to the main window before its
//! first paint, so light and system modes open without a dark startup flash.

use crate::store::{COLOR_SCHEMES, JsonMap};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::LazyLock;
use tauri::Theme;
#[cfg(not(target_os = "linux"))]
use tauri::utils::config::Color;

const PALETTES_CSS: &str = include_str!("../../../src/styles/palettes.css");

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
        super::system_theme::read()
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct StartupAppearance {
    theme_pref: &'static str,
    color_scheme: &'static str,
    resolved_light: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InitPayload {
    theme: &'static str,
    color_scheme: &'static str,
    resolved_theme: Option<&'static str>,
}

impl StartupAppearance {
    pub(crate) fn from_settings(settings: &JsonMap) -> Self {
        Self::from_settings_with(settings, detect_system_light)
    }

    fn from_settings_with<F>(settings: &JsonMap, system_light: F) -> Self
    where
        F: FnOnce() -> Option<bool>,
    {
        let theme_pref = normalize_theme_pref(settings.get("theme").and_then(|v| v.as_str()));
        let color_scheme =
            normalize_color_scheme(settings.get("colorScheme").and_then(|v| v.as_str()));
        let resolved_light = match theme_pref {
            "light" => Some(true),
            "dark" => Some(false),
            _ => system_light(),
        };
        Self {
            theme_pref,
            color_scheme,
            resolved_light,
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
    /// render already see the saved theme and color scheme.
    pub(crate) fn init_script(&self) -> String {
        let payload = InitPayload {
            theme: self.theme_pref,
            color_scheme: self.color_scheme,
            resolved_theme: self
                .resolved_light
                .map(|light| if light { "light" } else { "dark" }),
        };
        // Only static enum names enter this JSON; no user text reaches executable code.
        let json = serde_json::to_string(&payload).expect("startup appearance is serializable");
        format!(
            "(function(){{var a={json};var t=a.resolvedTheme||(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');window.__FTPEACH_INITIAL_APPEARANCE__={{theme:a.theme,colorScheme:a.colorScheme}};function apply(r){{r.dataset.theme=t;r.dataset.colorScheme=a.colorScheme;}}if(document.documentElement){{apply(document.documentElement);}}else{{new MutationObserver(function(_,o){{if(document.documentElement){{apply(document.documentElement);o.disconnect();}}}}).observe(document,{{childList:true}});}}}})();"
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
    use serde_json::Value;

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
            script.contains(r#"{"theme":"system","colorScheme":"nord","resolvedTheme":"light"}"#),
            "unexpected script: {script}"
        );

        let deferred = StartupAppearance::from_settings_with(&settings, || None);
        let script = deferred.init_script();
        assert!(
            script.contains(r#"{"theme":"system","colorScheme":"nord","resolvedTheme":null}"#),
            "unexpected script: {script}"
        );
    }
}
