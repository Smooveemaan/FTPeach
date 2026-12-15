//! Build-time and package environment configuration shared across zones.

pub const DEFAULT_FLATPAK_ID: &str = "com.ftpeach.FTPeach";

/// Returns the Flatpak application ID when running inside a Flatpak sandbox
/// or built with the `flatpak` feature.
pub(crate) fn flatpak_app_id() -> Option<String> {
    let env_id = std::env::var("FLATPAK_ID").ok();
    resolve_flatpak_app_id(env_id.as_deref(), cfg!(feature = "flatpak"))
}

/// Whether this process is running as a Flatpak package.
pub(crate) fn is_flatpak() -> bool {
    flatpak_app_id().is_some()
}

fn resolve_flatpak_app_id(env_id: Option<&str>, feature_enabled: bool) -> Option<String> {
    if let Some(id) = env_id.map(str::trim).filter(|id| !id.is_empty()) {
        return Some(id.to_owned());
    }
    feature_enabled.then(|| DEFAULT_FLATPAK_ID.to_owned())
}

/// The CLI exposes its `--config` merge patch to rustc as `TAURI_CONFIG`.
/// Read the same override as `generate_context!` without embedding a second Context.
#[cfg(not(windows))]
pub(crate) fn identifier() -> String {
    identifier_from_merge(option_env!("TAURI_CONFIG"))
}

#[cfg(any(not(windows), test))]
fn identifier_from_merge(merge: Option<&str>) -> String {
    let base: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
        .expect("the base Tauri configuration is valid JSON");
    let merge = merge.map(|text| {
        serde_json::from_str::<serde_json::Value>(text)
            .expect("the Tauri configuration merge is valid JSON")
    });
    merge
        .as_ref()
        .and_then(|config| config["identifier"].as_str())
        .or_else(|| base["identifier"].as_str())
        .expect("the Tauri configuration names an identifier")
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_and_platform_overrides_keep_the_existing_secret_namespace() {
        for config in [None, Some(r#"{"bundle":{"targets":["app","dmg"]}}"#)] {
            assert_eq!(identifier_from_merge(config), "com.smooveemaan.ftpeach");
        }
    }

    #[test]
    fn development_config_changes_the_data_folder_identifier() {
        assert_eq!(
            identifier_from_merge(Some(include_str!("../tauri.dev.conf.json"))),
            "com.smooveemaan.ftpeach.dev"
        );
    }

    #[test]
    fn flatpak_config_changes_the_data_folder_identifier() {
        assert_eq!(
            identifier_from_merge(Some(include_str!("../tauri.flatpak.conf.json"))),
            DEFAULT_FLATPAK_ID
        );
    }

    #[test]
    fn flatpak_app_id_prefers_non_empty_env_and_falls_back_to_feature() {
        assert_eq!(
            resolve_flatpak_app_id(Some("com.ftpeach.FTPeach"), false).as_deref(),
            Some("com.ftpeach.FTPeach")
        );
        assert_eq!(
            resolve_flatpak_app_id(Some(" org.example.Custom "), true).as_deref(),
            Some("org.example.Custom")
        );
        assert_eq!(
            resolve_flatpak_app_id(None, true).as_deref(),
            Some(DEFAULT_FLATPAK_ID)
        );
        assert_eq!(
            resolve_flatpak_app_id(Some("   "), true).as_deref(),
            Some(DEFAULT_FLATPAK_ID)
        );
        assert_eq!(resolve_flatpak_app_id(None, false), None);
        assert_eq!(resolve_flatpak_app_id(Some(""), false), None);
    }
}
