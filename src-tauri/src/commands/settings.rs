use crate::domain::AppSettings;
use crate::ipc::{CommandError, CommandResult, ErrorCode};
use crate::local_fs::local_open::ApprovedLocalPaths;
use crate::runtime::log_emitter::LogEmitter;
use crate::runtime::tray::TrayState;
use crate::runtime::vault_auto_lock::apply_idle_timeout;
use crate::security::auto_lock::AutoLock;
use crate::security::security_policy;
use crate::security::vault::Vault;
use crate::store::{JsonMap, Store};
use serde_json::Value;
use tauri::{Manager, State};

#[tauri::command]
pub async fn settings_get(store: State<'_, Store>) -> CommandResult<AppSettings> {
    let mut settings = strip_proxy_secret(store.get_settings().await);
    crate::runtime::app_log::normalize_expired_in_snapshot(&mut settings);
    settings.insert(
        "storageWarnings".into(),
        serde_json::json!(store.storage_warnings()),
    );
    Ok(AppSettings(settings))
}

fn strip_proxy_secret(mut settings: JsonMap) -> JsonMap {
    // Remove both representations unconditionally. Using a short-circuiting
    // `||` here would leave the legacy plaintext field in the IPC response
    // whenever the encrypted field was also present.
    let has_encrypted_secret = settings
        .remove("proxyPasswordEnc")
        .is_some_and(|v| v.as_str().is_some_and(|s| !s.is_empty()));
    let has_plaintext_secret = settings
        .remove("proxyPasswordPlain")
        .is_some_and(|v| v.as_str().is_some_and(|s| !s.is_empty()));
    let has_vault_secret = settings
        .remove("hasProxyPassword")
        .is_some_and(|v| v.as_bool() == Some(true));
    let has_secret = has_encrypted_secret || has_plaintext_secret || has_vault_secret;
    settings.insert("proxyPasswordSet".into(), Value::Bool(has_secret));
    settings
}

#[tauri::command]
pub async fn settings_reveal_proxy_password(
    window: tauri::WebviewWindow,
    authorization: State<'_, crate::security::sensitive::AuthorizationState>,
    authorization_token: String,
    store: State<'_, Store>,
    vault: State<'_, Vault>,
) -> CommandResult<Option<String>> {
    crate::security::sensitive::consume(
        &window,
        &authorization,
        &authorization_token,
        crate::security::sensitive::SensitiveOperation::SettingsRevealProxyPassword,
        "proxy",
    )?;
    Ok(store.reveal_proxy_password(&vault).await?)
}

#[tauri::command]
pub async fn settings_set(
    app: tauri::AppHandle,
    store: State<'_, Store>,
    vault: State<'_, Vault>,
    log_emitter: State<'_, LogEmitter>,
    approved_paths: State<'_, ApprovedLocalPaths>,
    patch: AppSettings,
) -> CommandResult<AppSettings> {
    let tray = app.state::<TrayState>();
    let next = settings_set_inner(
        &store,
        &vault,
        &log_emitter,
        &approved_paths,
        tray.inner(),
        Some(&app),
        patch.0,
    )
    .await?;
    crate::runtime::tray::apply_menu_bar_setting(&app, &next);
    Ok(AppSettings(strip_proxy_secret(next)))
}

async fn settings_set_inner(
    store: &Store,
    vault: &Vault,
    log_emitter: &LogEmitter,
    approved_paths: &ApprovedLocalPaths,
    tray: &TrayState,
    app: Option<&tauri::AppHandle>,
    mut patch: JsonMap,
) -> CommandResult<JsonMap> {
    if security_policy::needs_confirmation_path(&store.get_settings().await, &patch) {
        return Err(CommandError::new(
            ErrorCode::PermissionDenied,
            "Relaxing protection or moving the proxy password needs settings_set_security",
        ));
    }
    if let Some(value) = patch.get("logFolder") {
        match value {
            Value::String(folder) => {
                security_policy::validated_log_folder(folder, store, approved_paths).await?;
            }
            Value::Null => {}
            _ => {
                return Err(CommandError::new(
                    ErrorCode::InvalidInput,
                    "Invalid log folder",
                ));
            }
        }
    }
    // A log folder inside a portable copy is kept relative, so it moves with the copy.
    if let Some(Value::String(folder)) = patch.get_mut("logFolder") {
        *folder = crate::local_fs::portable::stored_path(folder, crate::local_fs::portable::root());
    }
    let next = store.set_settings_with_vault(patch, vault).await?;
    crate::runtime::settings_apply::apply(&next, store, log_emitter, tray, app);
    Ok(next)
}

/// Applies the protected settings: security confirmations, the vault idle
/// lock, and the proxy's address with its password. Relaxing protection or
/// keeping the saved proxy password for a new proxy is confirmed by the
/// backend when the grant is requested; every grant issued earlier is
/// withdrawn once something changes.
#[tauri::command]
// Managed Tauri state accounts for five of these parameters.
#[allow(clippy::too_many_arguments)]
pub async fn settings_set_security(
    window: tauri::WebviewWindow,
    authorization: State<'_, crate::security::sensitive::AuthorizationState>,
    authorization_token: String,
    extra_authorization_tokens: Option<Vec<String>>,
    store: State<'_, Store>,
    vault: State<'_, Vault>,
    auto_lock: State<'_, AutoLock>,
    patch: AppSettings,
) -> CommandResult<AppSettings> {
    let patch = crate::security::sensitive::security_patch_from_request(
        &serde_json::to_string(&patch.0).unwrap_or_default(),
    )?;
    let current = store.get_settings().await;
    let extra = extra_authorization_tokens.unwrap_or_default();
    if extra.is_empty() {
        crate::security::sensitive::consume(
            &window,
            &authorization,
            &authorization_token,
            crate::security::sensitive::SensitiveOperation::SettingsSetSecurity,
            &security_policy::grant_target(&current, &patch),
        )?;
    } else {
        // Multi-token saves apply independent pre-confirmed toggles atomically
        // before revoking grants; proxy fields must still be judged together.
        if 1 + extra.len() != patch.len()
            || !patch.keys().all(|key| {
                matches!(
                    key.as_str(),
                    security_policy::CONFIRMATIONS
                        | security_policy::STRICT_HOST_KEY
                        | security_policy::AUTO_LOCK
                )
            })
        {
            return Err(CommandError::new(
                ErrorCode::PermissionDenied,
                "PermissionDenied",
            ));
        }
        let mut tokens = Vec::with_capacity(1 + extra.len());
        tokens.push(authorization_token);
        tokens.extend(extra);
        let targets: Vec<String> = patch
            .iter()
            .map(|(key, value)| {
                let mut single = JsonMap::new();
                single.insert(key.clone(), value.clone());
                security_policy::grant_target(&current, &single)
            })
            .collect();
        crate::security::sensitive::consume_all(
            &window,
            &authorization,
            &tokens,
            crate::security::sensitive::SensitiveOperation::SettingsSetSecurity,
            &targets,
        )?;
    }
    let changed = patch
        .iter()
        .any(|(key, value)| current.get(key) != Some(value));
    let next = store.set_settings_with_vault(patch, &vault).await?;
    apply_idle_timeout(&next, &auto_lock);
    if changed {
        authorization.revoke_all();
    }
    Ok(AppSettings(strip_proxy_secret(next)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_settings_ipc_exposes_only_proxy_password_presence() {
        let settings = serde_json::from_value::<JsonMap>(serde_json::json!({
            "proxyEnabled": true,
            "proxyPasswordEnc": "encrypted-secret",
            "proxyPasswordPlain": "legacy-secret",
            "hasProxyPassword": true
        }))
        .unwrap();

        let clean = strip_proxy_secret(settings);
        let serialized = serde_json::to_string(&clean).unwrap();

        assert_eq!(clean.get("proxyPasswordSet"), Some(&Value::Bool(true)));
        assert!(!serialized.contains("encrypted-secret"));
        assert!(!serialized.contains("legacy-secret"));
        assert!(!serialized.contains("proxyPasswordEnc"));
        assert!(!serialized.contains("proxyPasswordPlain"));
        assert!(!serialized.contains("hasProxyPassword"));
    }

    #[tokio::test]
    async fn settings_set_immediately_updates_in_memory_tray_flags() {
        let root = std::env::temp_dir().join(format!(
            "ftpeach-settings-tray-flags-{}",
            uuid::Uuid::new_v4()
        ));
        let store = Store::new_at(root.clone());
        let vault = Vault::new(root.clone());
        let emitter = LogEmitter::start(root.join("logs"), |_| {});
        let approved = ApprovedLocalPaths::default();
        let tray = TrayState::default();

        assert!(!tray.close_to_tray());
        assert!(!tray.minimize_to_tray());

        let enable = serde_json::from_value::<JsonMap>(serde_json::json!({
            "closeToTray": true,
            "minimizeToTray": true
        }))
        .unwrap();
        settings_set_inner(&store, &vault, &emitter, &approved, &tray, None, enable)
            .await
            .unwrap();
        assert!(tray.close_to_tray());
        assert!(tray.minimize_to_tray());

        // Partial update keeps the unchanged flag true and flips the updated one immediately.
        let disable_close = serde_json::from_value::<JsonMap>(serde_json::json!({
            "closeToTray": false
        }))
        .unwrap();
        settings_set_inner(
            &store,
            &vault,
            &emitter,
            &approved,
            &tray,
            None,
            disable_close,
        )
        .await
        .unwrap();
        assert!(!tray.close_to_tray());
        assert!(tray.minimize_to_tray());

        let _ = std::fs::remove_dir_all(root);
    }
}
