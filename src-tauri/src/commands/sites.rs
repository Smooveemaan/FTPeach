use crate::domain::{SavedSite, SiteLayoutEntry};
use crate::ipc::CommandResult;
use crate::runtime::startup_prefetch::StartupPrefetch;
use crate::security::vault::Vault;
use crate::store::{JsonMap, Store};
use serde::Serialize;
use tauri::{Manager, State};

/// A bookmark or folder that was saved. `secret_not_persisted` is the one
/// thing a successful save can still have to tell: the password it carried
/// could not be stored, so the user has to be told to enter it next time.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteSaved {
    id: String,
    secret_not_persisted: bool,
}

#[tauri::command]
pub async fn sites_list(
    store: State<'_, Store>,
    prefetch: State<'_, StartupPrefetch>,
) -> CommandResult<SiteList> {
    if let Some(sites) = prefetch.take_sites().await {
        return Ok(SiteList {
            sites: sites.into_iter().map(SavedSite).collect(),
            warnings: store.storage_warnings(),
        });
    }
    let sites = store
        .list_sites()
        .await?
        .into_iter()
        .map(SavedSite)
        .collect();
    Ok(SiteList {
        sites,
        warnings: store.storage_warnings(),
    })
}

#[derive(Serialize)]
pub struct SiteList {
    sites: Vec<SavedSite>,
    warnings: Vec<crate::store::StorageWarning>,
}

#[tauri::command]
pub async fn sites_has_legacy_secret(store: State<'_, Store>) -> CommandResult<bool> {
    Ok(store.has_undecryptable_secret().await)
}

#[tauri::command]
pub async fn sites_has_plaintext_secret(store: State<'_, Store>) -> CommandResult<bool> {
    Ok(store.has_plaintext_secret().await)
}

#[tauri::command]
pub async fn sites_reveal_secret(
    window: tauri::WebviewWindow,
    authorization: State<'_, crate::security::sensitive::AuthorizationState>,
    authorization_token: String,
    store: State<'_, Store>,
    vault: State<'_, Vault>,
    id: String,
    field: String,
) -> CommandResult<Option<String>> {
    crate::security::sensitive::consume(
        &window,
        &authorization,
        &authorization_token,
        crate::security::sensitive::SensitiveOperation::SitesRevealSecret,
        &format!("{id}:{field}"),
    )?;
    let result = if vault.is_configured() {
        vault.get_secret(&id, &field).await.map(|value| {
            value
                .and_then(|bytes| String::from_utf8(bytes.to_vec()).ok())
                .filter(|value| !value.is_empty())
        })
    } else {
        store.reveal_dpapi_secret(&id, &field).await
    };
    Ok(result?)
}

#[tauri::command]
/// Saving a bookmark goes through the `sensitive` plugin: a saved password
/// kept while the server, port, account or TLS policy changes is moved only
/// with a grant the user confirmed for exactly that move. The grant is
/// checked against the bookmark as sent here, where only a string is a new
/// password, not against the request's `password: true`.
pub async fn sites_save(
    window: tauri::WebviewWindow,
    authorization: State<'_, crate::security::sensitive::AuthorizationState>,
    authorization_token: String,
    store: State<'_, Store>,
    vault: State<'_, Vault>,
    site: SavedSite,
) -> CommandResult<SiteSaved> {
    let transfer = crate::security::sensitive::site_save_transfer_for(&store, &site.0).await;
    crate::security::sensitive::consume(
        &window,
        &authorization,
        &authorization_token,
        crate::security::sensitive::SensitiveOperation::SitesSave,
        &crate::security::credential_scope::site_save_target(&site.0, transfer.as_ref()),
    )?;
    let mut site = site.0;
    normalize_portable_site_paths(&mut site, crate::local_fs::portable::root());
    // The store checks the move again under its write lock, against the
    // bookmark and the password as they are when the save lands.
    if let Some(prefetch) = window.try_state::<StartupPrefetch>() {
        prefetch.invalidate_sites();
    }
    let saved = store
        .save_site_with_vault(site, transfer.as_ref(), &vault)
        .await?;
    Ok(SiteSaved {
        id: saved.id,
        secret_not_persisted: saved.secret_not_persisted,
    })
}

/// Normalizes manually typed `keyPath` and `caCertPath` into paths relative to
/// a portable copy so bookmarks travel when the portable folder moves.
fn normalize_portable_site_paths(site: &mut JsonMap, portable_root: Option<&std::path::Path>) {
    for key in ["keyPath", "caCertPath"] {
        if let Some(serde_json::Value::String(path)) = site.get_mut(key)
            && !path.is_empty()
        {
            *path = crate::local_fs::portable::stored_path(path, portable_root);
        }
    }
}

#[tauri::command]
pub async fn sites_delete(
    store: State<'_, Store>,
    prefetch: State<'_, StartupPrefetch>,
    vault: State<'_, Vault>,
    id: String,
) -> CommandResult<()> {
    prefetch.invalidate_sites();
    Ok(store.delete_site_with_vault(id, &vault).await?)
}

#[tauri::command]
pub async fn sites_save_folder(
    store: State<'_, Store>,
    prefetch: State<'_, StartupPrefetch>,
    folder: JsonMap,
) -> CommandResult<SiteSaved> {
    prefetch.invalidate_sites();
    Ok(SiteSaved {
        id: store.save_folder(folder).await?,
        secret_not_persisted: false,
    })
}

#[tauri::command]
pub async fn sites_delete_folder(
    store: State<'_, Store>,
    prefetch: State<'_, StartupPrefetch>,
    id: String,
) -> CommandResult<()> {
    prefetch.invalidate_sites();
    Ok(store.delete_folder(&id).await?)
}

#[tauri::command]
pub async fn sites_apply_layout(
    store: State<'_, Store>,
    prefetch: State<'_, StartupPrefetch>,
    layout: Vec<SiteLayoutEntry>,
    manager_scope: Option<String>,
) -> CommandResult<()> {
    prefetch.invalidate_sites();
    Ok(store.apply_layout(layout, manager_scope.as_deref()).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_result_reports_secret_persistence_in_camel_case() {
        let value = serde_json::to_value(SiteSaved {
            id: "site-1".into(),
            secret_not_persisted: true,
        })
        .unwrap();

        assert_eq!(value["secretNotPersisted"], true);
        assert!(value.get("secret_not_persisted").is_none());
    }

    #[test]
    fn normalize_portable_site_paths_makes_key_and_cert_relative() {
        let root = std::env::temp_dir().join(format!("ftpeach-site-port-{}", uuid::Uuid::new_v4()));
        let key = root.join("keys").join("id_ed25519");
        let cert = root.join("certificates").join("ca.pem");
        let mut site = JsonMap::new();
        site.insert(
            "keyPath".into(),
            serde_json::Value::String(key.to_string_lossy().into_owned()),
        );
        site.insert(
            "caCertPath".into(),
            serde_json::Value::String(cert.to_string_lossy().into_owned()),
        );

        normalize_portable_site_paths(&mut site, Some(&root));
        let expected_key = std::path::Path::new("keys").join("id_ed25519");
        let expected_cert = std::path::Path::new("certificates").join("ca.pem");
        assert_eq!(
            site.get("keyPath").and_then(serde_json::Value::as_str),
            Some(expected_key.to_string_lossy().as_ref())
        );
        assert_eq!(
            site.get("caCertPath").and_then(serde_json::Value::as_str),
            Some(expected_cert.to_string_lossy().as_ref())
        );
    }
}
