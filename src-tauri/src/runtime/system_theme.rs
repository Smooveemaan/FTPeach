//! Linux desktop appearance comes from the portal, not the app's GTK preference.

#[cfg(target_os = "linux")]
use dbus::{arg::Variant, blocking::Connection, message::MatchRule};
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::Duration;
#[cfg(target_os = "linux")]
use tauri::Emitter;

/// Short startup bound so an unavailable or slow portal never stalls the first
/// window frame for seconds.
const STARTUP_PORTAL_TIMEOUT: Duration = Duration::from_millis(250);
#[cfg(any(target_os = "linux", test))]
const PORTAL_TIMEOUT: Duration = Duration::from_millis(1_000);

const CACHE_EMPTY: u8 = 0;
const CACHE_DARK: u8 = 1;
const CACHE_LIGHT: u8 = 2;

struct ThemeCache(AtomicU8);

impl ThemeCache {
    const fn new() -> Self {
        Self(AtomicU8::new(CACHE_EMPTY))
    }

    fn get(&self) -> Option<&'static str> {
        match self.0.load(Ordering::Relaxed) {
            CACHE_DARK => Some("dark"),
            CACHE_LIGHT => Some("light"),
            _ => None,
        }
    }

    /// Stores a concrete portal theme. Never caches `None`, so a transient
    /// startup timeout or unavailable portal does not stick for the session.
    fn record(&self, value: Option<&'static str>) {
        let encoded = match value {
            Some("dark") => CACHE_DARK,
            Some("light") => CACHE_LIGHT,
            _ => return,
        };
        self.0.store(encoded, Ordering::Relaxed);
    }

    fn get_or_read_with<E>(
        &self,
        read: impl FnOnce() -> Result<Option<&'static str>, E>,
    ) -> Result<Option<&'static str>, E> {
        if let Some(cached) = self.get() {
            return Ok(Some(cached));
        }
        let value = read()?;
        self.record(value);
        Ok(value)
    }

    fn apply_signal(&self, raw: u32) -> Option<&'static str> {
        let resolved = theme(raw)?;
        self.record(Some(resolved));
        Some(resolved)
    }
}

#[cfg(target_os = "linux")]
static CACHED_THEME: ThemeCache = ThemeCache::new();

fn theme(value: u32) -> Option<&'static str> {
    match value {
        1 => Some("dark"),
        0 | 2 => Some("light"),
        _ => None,
    }
}

#[cfg(target_os = "linux")]
fn read_portal(timeout: Duration) -> Result<Option<&'static str>, dbus::Error> {
    let connection = Connection::new_session()?;
    let proxy = connection.with_proxy(
        "org.freedesktop.portal.Desktop",
        "/org/freedesktop/portal/desktop",
        timeout,
    );
    let (value,): (Variant<Variant<u32>>,) = proxy.method_call(
        "org.freedesktop.portal.Settings",
        "Read",
        ("org.freedesktop.appearance", "color-scheme"),
    )?;
    Ok(theme(value.0.0))
}

/// Returns the last known portal theme without touching D-Bus.
#[cfg(target_os = "linux")]
pub(crate) fn cached() -> Option<&'static str> {
    CACHED_THEME.get()
}

/// Reads the desktop preference during startup with a short timeout and caches
/// any concrete result so `app_system_theme` does not open a second connection.
#[cfg(target_os = "linux")]
pub(crate) fn read_startup() -> Result<Option<&'static str>, dbus::Error> {
    CACHED_THEME.get_or_read_with(|| read_portal(STARTUP_PORTAL_TIMEOUT))
}

/// Returns the cached portal preference or reads it once from the portal.
#[cfg(target_os = "linux")]
pub(crate) fn current_or_read() -> Result<Option<&'static str>, dbus::Error> {
    CACHED_THEME.get_or_read_with(|| read_portal(PORTAL_TIMEOUT))
}

/// Forwards desktop changes independently of theme changes made by the renderer.
#[cfg(target_os = "linux")]
pub(crate) fn start(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        if let Err(error) = watch(app) {
            log::warn!("System appearance portal unavailable: {error}");
        }
    });
}

#[cfg(target_os = "linux")]
fn watch(app: tauri::AppHandle) -> Result<(), dbus::Error> {
    let connection = Connection::new_session()?;
    connection.add_match(
        MatchRule::new_signal("org.freedesktop.portal.Settings", "SettingChanged"),
        move |(namespace, key, value): (String, String, Variant<u32>), _, _| {
            if namespace == "org.freedesktop.appearance"
                && key == "color-scheme"
                && let Some(theme) = CACHED_THEME.apply_signal(value.0)
                && let Err(error) = app.emit("app:system-theme", theme)
            {
                log::warn!("Cannot forward system appearance: {error}");
            }
            true
        },
    )?;
    loop {
        connection.process(Duration::from_secs(5))?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interprets_portal_preferences_and_rejects_unknown_values() {
        assert_eq!(theme(0), Some("light"));
        assert_eq!(theme(1), Some("dark"));
        assert_eq!(theme(2), Some("light"));
        assert_eq!(theme(3), None);
        assert_eq!(theme(u32::MAX), None);
    }

    #[test]
    fn startup_portal_timeout_is_short_and_bounded() {
        assert!(STARTUP_PORTAL_TIMEOUT < Duration::from_secs(1));
        assert!(STARTUP_PORTAL_TIMEOUT <= PORTAL_TIMEOUT);
    }

    #[test]
    fn cache_skips_redundant_reads_and_never_sticks_none_on_error_or_timeout() {
        let cache = ThemeCache::new();
        let mut calls = 0usize;

        // Simulated portal timeout / D-Bus failure must not poison the cache.
        let err: Result<Option<&'static str>, &'static str> = cache.get_or_read_with(|| {
            calls += 1;
            Err("portal timed out")
        });
        assert!(err.is_err());
        assert_eq!(calls, 1);
        assert_eq!(cache.get(), None);

        // Unknown / empty response also stays uncached so later reads can succeed.
        let empty: Result<Option<&'static str>, &'static str> = cache.get_or_read_with(|| {
            calls += 1;
            Ok(None)
        });
        assert_eq!(empty, Ok(None));
        assert_eq!(calls, 2);
        assert_eq!(cache.get(), None);

        // Concrete theme is cached, so subsequent calls avoid opening D-Bus again.
        let dark: Result<Option<&'static str>, &'static str> = cache.get_or_read_with(|| {
            calls += 1;
            Ok(Some("dark"))
        });
        assert_eq!(dark, Ok(Some("dark")));
        assert_eq!(calls, 3);
        assert_eq!(cache.get(), Some("dark"));

        let cached: Result<Option<&'static str>, &'static str> = cache.get_or_read_with(|| {
            calls += 1;
            panic!("cached theme must not trigger another portal read")
        });
        assert_eq!(cached, Ok(Some("dark")));
        assert_eq!(calls, 3);
    }

    #[test]
    fn setting_changed_updates_cached_theme_and_ignores_unknown_values() {
        let cache = ThemeCache::new();
        assert_eq!(cache.apply_signal(1), Some("dark"));
        assert_eq!(cache.get(), Some("dark"));

        assert_eq!(cache.apply_signal(2), Some("light"));
        assert_eq!(cache.get(), Some("light"));

        assert_eq!(cache.apply_signal(0), Some("light"));
        assert_eq!(cache.get(), Some("light"));

        // Unknown values leave the last valid theme intact.
        assert_eq!(cache.apply_signal(99), None);
        assert_eq!(cache.get(), Some("light"));
    }
}
