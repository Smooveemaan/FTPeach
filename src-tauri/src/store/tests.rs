use super::storage::{decode_versioned_store, encode_versioned_store};
use super::*;
use crate::domain::SiteLayoutEntry;
use crate::domain::{Credentials, ServerSettings, WindowConnectionSettings};
use crate::security::vault::Vault;
use serde_json::{Value, json};

/// A saved site as a connect reads it, under system protection.
async fn read_saved(store: &Store, id: &str) -> (ServerSettings, Credentials) {
    let vault = Vault::new(store.data_dir().join("no-vault"));
    store.saved_server(id, &vault).await.unwrap()
}

/// A store in a fresh folder whose `sites.json` holds `sites`.
async fn store_with_sites(sites: &str) -> (PathBuf, Store) {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&dir).await.unwrap();
    tokio::fs::write(dir.join("sites.json"), sites)
        .await
        .unwrap();
    (dir.clone(), Store::new_at(dir))
}

/// A store in a fresh folder named after `prefix`, with a vault set up.
async fn store_with_vault(prefix: &str) -> (PathBuf, Store, Vault) {
    let root = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
    let vault = Vault::new(root.clone());
    vault.setup("correct horse battery staple").await.unwrap();
    (root.clone(), Store::new_at(root), vault)
}

/// How many temporary files a write left in `dir`.
fn tmp_leftovers(dir: &Path) -> usize {
    std::fs::read_dir(dir)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
        .count()
}

fn window(timeout_ms: u64, active_mode: bool) -> WindowConnectionSettings {
    WindowConnectionSettings {
        timeout_ms,
        active_mode,
    }
}

#[tokio::test]
async fn connection_limit_survives_site_storage_and_can_be_cleared() {
    let root =
        std::env::temp_dir().join(format!("ftpeach-connection-limit-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(root.clone());
    let mut input = json!({"id":"limited", "name":"FTP", "protocol":"ftp", "host":"example.test", "maxConnections":5}).as_object().unwrap().clone();
    store.save_site(input.clone()).await.unwrap();
    assert_eq!(store.list_sites().await.unwrap()[0]["maxConnections"], 5);
    assert_eq!(
        read_saved(&store, "limited").await.0.max_connections,
        Some(5)
    );
    input.remove("maxConnections");
    store.save_site(input.clone()).await.unwrap();
    assert_eq!(
        read_saved(&store, "limited").await.0.max_connections,
        Some(5)
    );
    for invalid in [json!(1), json!(129), json!(-1), json!(2.5), json!("bad")] {
        input.insert("maxConnections".into(), invalid);
        assert!(store.save_site(input.clone()).await.is_err());
    }
    input.insert("maxConnections".into(), json!(0));
    store.save_site(input).await.unwrap();
    assert_eq!(
        read_saved(&store, "limited").await.0.max_connections,
        Some(0)
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn file_name_encoding_survives_site_storage() {
    let root = std::env::temp_dir().join(format!("ftpeach-encoding-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(root.clone());
    let mut input = json!({"id":"legacy", "name":"FTP", "protocol":"ftp", "host":"example.test", "encoding":"windows-1251"}).as_object().unwrap().clone();
    store.save_site(input.clone()).await.unwrap();
    assert_eq!(
        store.list_sites().await.unwrap()[0]["encoding"],
        "windows-1251"
    );
    assert_eq!(
        read_saved(&store, "legacy").await.0.encoding,
        "windows-1251"
    );
    for invalid in [json!("klingon"), json!("utf-16le"), json!(1251)] {
        input.insert("encoding".into(), invalid);
        assert!(store.save_site(input.clone()).await.is_err());
    }
    input.remove("encoding");
    store.save_site(input).await.unwrap();
    assert_eq!(store.list_sites().await.unwrap()[0]["encoding"], "");
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn a_local_bookmark_can_be_saved_and_deleted_while_the_vault_is_locked() {
    let (root, store, vault) = store_with_vault("ftpeach-locked-local").await;
    vault.lock().await;
    let mut local = json!({
        "kind": "local",
        "name": "Docs",
        "localPath": if cfg!(windows) { r"C:\Docs" } else { "/tmp/docs" },
    })
    .as_object()
    .unwrap()
    .clone();

    let saved = store
        .save_site_with_vault(local.clone(), None, &vault)
        .await
        .unwrap();

    local.insert("id".into(), Value::String(saved.id.clone()));
    local.insert("name".into(), Value::String("Updated Docs".into()));
    let edited = store
        .save_site_with_vault(local, None, &vault)
        .await
        .unwrap();
    assert_eq!(edited.id, saved.id);

    let entries = store.list_sites().await.unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(
        entries[0].get("name").and_then(Value::as_str),
        Some("Updated Docs")
    );

    store
        .delete_site_with_vault(saved.id, &vault)
        .await
        .unwrap();

    let entries_after = store.list_sites().await.unwrap();
    assert!(entries_after.is_empty());
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[tokio::test]
async fn a_failed_downgrade_keeps_the_vault_and_copies_no_secret_out() {
    use std::os::windows::fs::OpenOptionsExt;
    let (root, store, vault) = store_with_vault("ftpeach-downgrade").await;
    store
        .set_settings_with_vault(
            proxy_patch(json!({"proxyPassword": "proxy-secret"})),
            &vault,
        )
        .await
        .unwrap();
    let site: JsonMap = serde_json::from_value(json!({"id":"site", "name":"Site", "protocol":"ftp", "host":"example.test", "password":"site-secret"})).unwrap();
    store
        .save_site_with_vault(site, None, &vault)
        .await
        .unwrap();
    let settings_before = std::fs::read_to_string(root.join("settings.json")).unwrap();
    let sites_before = std::fs::read(root.join("sites.json")).unwrap();

    // A locked vault is refused before anything is touched.
    vault.lock().await;
    assert!(store.downgrade_to_system_protection(&vault).await.is_err());
    assert!(vault.is_configured());
    vault.unlock("correct horse battery staple").await.unwrap();

    // The proxy password moves out first; sites.json then cannot be
    // replaced, so the proxy copy must be taken back and the vault kept.
    let deny_replace = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(root.join("sites.json"))
        .unwrap();
    assert!(store.downgrade_to_system_protection(&vault).await.is_err());
    drop(deny_replace);
    assert!(vault.is_configured());
    let settings_after = std::fs::read_to_string(root.join("settings.json")).unwrap();
    assert!(
        !settings_after.contains("proxyPasswordEnc"),
        "{settings_after}"
    );
    assert_eq!(
        serde_json::from_str::<Value>(&settings_after).unwrap()["data"]["hasProxyPassword"],
        serde_json::from_str::<Value>(&settings_before).unwrap()["data"]["hasProxyPassword"]
    );
    assert_eq!(
        std::fs::read(root.join("sites.json")).unwrap(),
        sites_before
    );
    assert_eq!(
        vault
            .get_proxy_password()
            .await
            .unwrap()
            .unwrap()
            .as_slice(),
        b"proxy-secret"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn a_new_bookmark_without_a_secret_is_saved_while_the_vault_is_locked() {
    let (root, store, vault) = store_with_vault("ftpeach-locked-copy").await;
    vault.lock().await;
    let site = |extra: Value| -> JsonMap {
        let mut site = json!({"name":"Copy", "protocol":"ftp", "host":"example.test"});
        site.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(site).unwrap()
    };
    let saved = store
        .save_site_with_vault(site(json!({})), None, &vault)
        .await
        .unwrap();
    let id = saved.id;
    for refused in [json!({"password":"secret"}), json!({"id": id})] {
        let Err(error) = store
            .save_site_with_vault(site(refused), None, &vault)
            .await
        else {
            panic!("a locked vault let the save through");
        };
        assert_eq!(
            crate::ipc::CommandError::from(error).code,
            crate::ipc::ErrorCode::VaultLocked
        );
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[tokio::test]
async fn sites_commit_failure_restores_vault_secrets_for_save_and_delete() {
    use std::os::windows::fs::OpenOptionsExt;
    let root =
        std::env::temp_dir().join(format!("ftpeach-site-transaction-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(root.clone());
    let vault = Vault::new(root.clone());
    vault.setup("correct horse battery staple").await.unwrap();
    let mut site: JsonMap = serde_json::from_value(json!({"id":"site", "name":"Site", "protocol":"ftp", "host":"example.test", "password":"original"})).unwrap();
    store
        .save_site_with_vault(site.clone(), None, &vault)
        .await
        .unwrap();
    let original = std::fs::read(root.join("sites.json")).unwrap();
    let deny_replace = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(root.join("sites.json"))
        .unwrap();
    let unchanged = async || {
        assert_eq!(
            vault
                .get_secret("site", "password")
                .await
                .unwrap()
                .unwrap()
                .as_slice(),
            b"original"
        );
        assert_eq!(std::fs::read(root.join("sites.json")).unwrap(), original);
    };
    site.insert("password".into(), json!("replacement"));
    assert!(
        store
            .save_site_with_vault(site, None, &vault)
            .await
            .is_err()
    );
    unchanged().await;
    assert!(
        store
            .delete_site_with_vault("site".into(), &vault)
            .await
            .is_err()
    );
    unchanged().await;
    drop(deny_replace);
    vault.lock().await;
    vault.unlock("correct horse battery staple").await.unwrap();
    assert_eq!(
        vault
            .get_secret("site", "password")
            .await
            .unwrap()
            .unwrap()
            .as_slice(),
        b"original"
    );
    vault.lock().await;
    std::fs::remove_dir_all(root).unwrap();
}

fn proxy_patch(extra: Value) -> JsonMap {
    let mut patch: JsonMap = serde_json::from_value(
        json!({"proxyEnabled": true, "proxyType": "socks5", "proxyHost": "proxy.test", "proxyPort": 1080}),
    )
    .unwrap();
    patch.extend(serde_json::from_value::<JsonMap>(extra).unwrap());
    patch
}

async fn connect_proxy_password(store: &Store, vault: &Vault) -> Option<String> {
    store
        .connection_defaults(vault, window(0, false))
        .await
        .unwrap()
        .proxy
        .and_then(|proxy| proxy.password)
        .map(|password| password.expose().to_owned())
}

#[tokio::test]
async fn a_connect_takes_host_key_policy_and_proxy_from_the_saved_settings() {
    let root = std::env::temp_dir().join(format!("ftpeach-defaults-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(root.clone());
    let vault = Vault::new(root.clone());
    // The timeout and FTP mode are the window's, as sent.
    let defaults = store
        .connection_defaults(&vault, window(1234, true))
        .await
        .unwrap();
    assert_eq!((defaults.timeout_ms, defaults.active_mode), (1234, true));
    assert!(defaults.strict_host_key_check);
    assert!(defaults.proxy.is_none());

    store
        .set_settings(serde_json::from_value(json!({"strictHostKeyCheck": false})).unwrap())
        .await
        .unwrap();
    store
        .set_settings(
            serde_json::from_value(json!({"proxyEnabled": true, "proxyType": "socks4", "proxyHost": " [::1] ", "proxyPort": 1080, "proxyUsername": ""})).unwrap(),
        )
        .await
        .unwrap();
    let defaults = store
        .connection_defaults(&vault, window(0, false))
        .await
        .unwrap();
    assert!(!defaults.strict_host_key_check);
    let proxy = defaults.proxy.unwrap();
    assert_eq!(proxy.authority(), "[::1]:1080");
    assert!(proxy.username.is_none() && proxy.password.is_none());

    // A switch an older version saved without an address, or with a port
    // out of range, connects directly.
    for (host, port) in [
        (json!(""), json!(1080)),
        (json!("proxy.test"), json!(0)),
        (json!("proxy.test"), json!(70000)),
    ] {
        std::fs::write(
            root.join("settings.json"),
            json!({"proxyEnabled": true, "proxyHost": host, "proxyPort": port}).to_string(),
        )
        .unwrap();
        assert!(
            store
                .connection_defaults(&vault, window(0, false))
                .await
                .unwrap()
                .proxy
                .is_none()
        );
    }
    for host in ["proxy.test/path".to_owned(), "p".repeat(256)] {
        std::fs::write(
            root.join("settings.json"),
            json!({"proxyEnabled": true, "proxyHost": host, "proxyPort": 1080}).to_string(),
        )
        .unwrap();
        let refused = store
            .connection_defaults(&vault, window(0, false))
            .await
            .unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&refused).code,
            crate::ipc::ErrorCode::InvalidInput
        );
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn proxy_password_moves_with_enhanced_protection() {
    let root = std::env::temp_dir().join(format!("ftpeach-proxy-vault-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(root.clone());
    let vault = Vault::new(root.clone());
    let settings_raw = || std::fs::read_to_string(root.join("settings.json")).unwrap();

    // System protection keeps the password in settings.json with DPAPI.
    store
        .set_settings_with_vault(
            proxy_patch(json!({"proxyPassword": "first-secret"})),
            &vault,
        )
        .await
        .unwrap();
    assert!(settings_raw().contains("proxyPasswordEnc"));
    assert_eq!(
        connect_proxy_password(&store, &vault).await.as_deref(),
        Some("first-secret")
    );

    // Turning on enhanced protection moves it into the vault.
    vault.setup("correct horse battery staple").await.unwrap();
    store.migrate_secrets_to_vault(&vault).await.unwrap();
    assert!(!settings_raw().contains("proxyPasswordEnc"));
    assert!(settings_raw().contains("hasProxyPassword"));
    assert_eq!(
        vault
            .get_proxy_password()
            .await
            .unwrap()
            .unwrap()
            .as_slice(),
        b"first-secret"
    );
    assert_eq!(
        connect_proxy_password(&store, &vault).await.as_deref(),
        Some("first-secret")
    );

    // A locked vault blocks connecting and changing the password, not other settings.
    vault.lock().await;
    let locked = store
        .connection_defaults(&vault, window(0, false))
        .await
        .unwrap_err();
    assert_eq!(
        locked
            .downcast_ref::<crate::ipc::CommandError>()
            .map(|error| error.code),
        Some(crate::ipc::ErrorCode::VaultLocked)
    );
    assert!(store.reveal_proxy_password(&vault).await.is_err());
    let locked = store
        .set_settings_with_vault(
            proxy_patch(json!({"proxyPassword": "second-secret"})),
            &vault,
        )
        .await
        .unwrap_err();
    assert_eq!(
        locked
            .downcast_ref::<crate::ipc::CommandError>()
            .map(|error| error.code),
        Some(crate::ipc::ErrorCode::VaultLocked)
    );
    // A patch the settings would refuse anyway is refused before the vault is asked for.
    let invalid = store
        .set_settings_with_vault(
            serde_json::from_value(json!({"proxyHost": "", "removeProxyPassword": true})).unwrap(),
            &vault,
        )
        .await
        .unwrap_err();
    assert_eq!(
        invalid
            .downcast_ref::<crate::ipc::CommandError>()
            .map(|error| error.code),
        Some(crate::ipc::ErrorCode::InvalidInput)
    );
    store
        .set_settings_with_vault(proxy_patch(json!({"proxyPort": 1081})), &vault)
        .await
        .unwrap();
    assert!(settings_raw().contains("hasProxyPassword"));

    vault.unlock("correct horse battery staple").await.unwrap();
    store
        .set_settings_with_vault(
            proxy_patch(json!({"proxyPassword": "second-secret"})),
            &vault,
        )
        .await
        .unwrap();
    assert!(!settings_raw().contains("second-secret"));
    assert_eq!(
        store
            .reveal_proxy_password(&vault)
            .await
            .unwrap()
            .as_deref(),
        Some("second-secret")
    );

    // Switching back to system protection returns it to DPAPI.
    store.downgrade_to_system_protection(&vault).await.unwrap();
    assert!(!vault.is_configured());
    assert!(settings_raw().contains("proxyPasswordEnc"));
    assert!(!settings_raw().contains("hasProxyPassword"));
    assert_eq!(
        connect_proxy_password(&store, &vault).await.as_deref(),
        Some("second-secret")
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn vault_reset_and_removal_forget_the_proxy_password() {
    let (root, store, vault) = store_with_vault("ftpeach-proxy-reset").await;
    store
        .set_settings_with_vault(
            proxy_patch(json!({"proxyPassword": "reset-secret"})),
            &vault,
        )
        .await
        .unwrap();
    store
        .set_settings_with_vault(proxy_patch(json!({"removeProxyPassword": true})), &vault)
        .await
        .unwrap();
    assert!(vault.get_proxy_password().await.unwrap().is_none());
    assert_eq!(connect_proxy_password(&store, &vault).await, None);

    store
        .set_settings_with_vault(
            proxy_patch(json!({"proxyPassword": "reset-secret"})),
            &vault,
        )
        .await
        .unwrap();
    vault.reset().await.unwrap();
    store.clear_vault_secret_flags().await.unwrap();
    let raw = std::fs::read_to_string(root.join("settings.json")).unwrap();
    assert!(!raw.contains("hasProxyPassword"));
    assert!(!raw.contains("proxyPasswordEnc"));
    assert_eq!(connect_proxy_password(&store, &vault).await, None);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn a_removed_vault_migration_marker_does_not_come_back_from_its_backup() {
    let root = std::env::temp_dir().join(format!("ftpeach-marker-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let marker = root.join("vault-migration.json");
    let backup = root.join("vault-migration.last-good.bak");
    let body = r#"{"schemaVersion":1,"data":{"version":1,"status":"complete"}}"#;
    std::fs::write(&marker, body).unwrap();
    std::fs::write(&backup, body).unwrap();
    let store = Store::new_at(root.clone());
    store.clear_vault_secret_flags().await.unwrap();
    assert!(!marker.exists() && !backup.exists());

    // A backup an earlier version left behind is dropped at startup.
    std::fs::write(&backup, body).unwrap();
    store.scrub_secret_backups().await;
    assert!(!backup.exists());
    assert!(store.storage_warnings().is_empty());
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[tokio::test]
async fn settings_commit_failure_restores_the_vault_proxy_password() {
    use std::os::windows::fs::OpenOptionsExt;
    let root = std::env::temp_dir().join(format!(
        "ftpeach-proxy-transaction-{}",
        uuid::Uuid::new_v4()
    ));
    let store = Store::new_at(root.clone());
    let vault = Vault::new(root.clone());
    vault.setup("correct horse battery staple").await.unwrap();
    store
        .set_settings_with_vault(proxy_patch(json!({"proxyPassword": "original"})), &vault)
        .await
        .unwrap();
    let original = std::fs::read(root.join("settings.json")).unwrap();
    let deny_replace = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(root.join("settings.json"))
        .unwrap();
    for patch in [
        json!({"proxyPassword": "replacement"}),
        json!({"removeProxyPassword": true}),
    ] {
        assert!(
            store
                .set_settings_with_vault(proxy_patch(patch), &vault)
                .await
                .is_err()
        );
        assert_eq!(
            vault
                .get_proxy_password()
                .await
                .unwrap()
                .unwrap()
                .as_slice(),
            b"original"
        );
        assert_eq!(std::fs::read(root.join("settings.json")).unwrap(), original);
    }
    drop(deny_replace);
    vault.lock().await;
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn import_rollback_snapshot_retains_secret_fields() {
    let root =
        std::env::temp_dir().join(format!("ftpeach-import-snapshot-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let store = Store::new_at(root.clone());
    let original = json!([{"id":"site", "name":"Site", "protocol":"ftp", "host":"example.test", "enc":"opaque-encrypted-secret", "keyEnc":"opaque-encrypted-key"}]);
    store
        .write_json(&root.join("sites.json"), &original)
        .await
        .unwrap();
    let snapshot = store.snapshot_sites_for_import().await.unwrap();
    store
        .write_json(&root.join("sites.json"), &json!([]))
        .await
        .unwrap();
    store.replace_sites_for_import(&snapshot).await.unwrap();
    let restored: Value = store.read_json(&root.join("sites.json"), Value::Null).await;
    assert_eq!(restored, original);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn downgrade_and_read_errors_never_overwrite_store() {
    let root =
        std::env::temp_dir().join(format!("ftpeach-storage-budget-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("settings.json");
    let future = br#"{"schemaVersion":99,"data":{"theme":"future"}}"#;
    std::fs::write(&path, future).unwrap();
    let store = Store::new_at(root.clone());
    let _ = store.get_settings().await;
    assert_eq!(
        store.storage_warnings()[0].code,
        crate::store::StorageIssue::Newer
    );
    let refused = store.set_settings(JsonMap::new()).await.unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&refused).code,
        crate::ipc::ErrorCode::StoreNewer
    );
    assert_eq!(std::fs::read(&path).unwrap(), future);
    let reopened = Store::new_at(root.clone());
    assert!(reopened.write_json(&path, &json!({})).await.is_err());
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    let unreadable = Store::new_at(root.clone());
    let _ = unreadable.get_settings().await;
    assert!(unreadable.set_settings(JsonMap::new()).await.is_err());
    assert!(path.is_dir());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn last_good_recovery_is_observable_and_preserves_backup() {
    let root =
        std::env::temp_dir().join(format!("ftpeach-storage-recovery-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("settings.json");
    let backup = path.with_extension("last-good.bak");
    std::fs::write(&backup, br#"{"schemaVersion":1,"data":{"theme":"dark"}}"#).unwrap();
    for missing in [true, false] {
        if !missing {
            std::fs::write(&path, b"broken").unwrap();
        }
        let store = Store::new_at(root.clone());
        assert_eq!(
            store.get_settings().await.get("theme"),
            Some(&json!("dark"))
        );
        assert!(!store.storage_warnings().is_empty());
        store.set_settings(JsonMap::new()).await.unwrap();
        assert!(std::fs::read_to_string(&backup).unwrap().contains("dark"));
    }
    std::fs::remove_dir_all(root).unwrap();
}

fn stored_payload<T: serde::de::DeserializeOwned>(raw: &str, path: &Path) -> T {
    let value: Value = serde_json::from_str(raw).unwrap();
    serde_json::from_value(decode_versioned_store(path, value).unwrap()).unwrap()
}

#[test]
fn dpapi_failure_never_returns_a_plaintext_field() {
    let secret = "must-not-reach-disk";
    let (field, not_persisted) = Store::encrypt_secret_with(secret, None, "enc", "plain", |_| {
        Err(anyhow::anyhow!("DPAPI unavailable"))
    });

    assert!(field.is_none());
    assert!(not_persisted);
}

#[test]
fn empty_secret_needs_no_persisted_field_or_warning() {
    let (field, not_persisted) =
        Store::encrypt_secret_with("", None, "enc", "plain", |_| unreachable!());

    assert!(field.is_none());
    assert!(!not_persisted);
}

#[test]
fn empty_secret_keeps_an_existing_encrypted_value() {
    let mut existing = JsonMap::new();
    existing.insert("enc".into(), Value::String("existing-ciphertext".into()));

    let (field, not_persisted) =
        Store::encrypt_secret_with("", Some(&existing), "enc", "plain", |_| unreachable!());

    assert_eq!(
        field,
        Some(("enc".into(), Value::String("existing-ciphertext".into())))
    );
    assert!(!not_persisted);
}

#[tokio::test]
async fn site_list_exposes_secret_flags_but_never_secret_values() {
    let (dir, store) = store_with_sites(
        r#"[{"id":"site-1","kind":"site","enc":"ciphertext","keyEnc":"key-ciphertext"}]"#,
    )
    .await;

    let sites = store.list_sites().await.unwrap();

    assert_eq!(sites[0].get("hasPassword"), Some(&Value::Bool(true)));
    assert_eq!(sites[0].get("hasKeyPassphrase"), Some(&Value::Bool(true)));
    assert!(sites[0].get("password").is_none());
    assert!(sites[0].get("keyPassphrase").is_none());
    let serialized = serde_json::to_string(&sites).unwrap();
    assert!(!serialized.contains("ciphertext"));

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn apply_layout_validates_parents_and_rejects_incomplete_or_unknown_ids() {
    let (dir, store) = store_with_sites(
        r#"[
            {"id":"folder-1","kind":"folder","name":"Folder","parentId":null},
            {"id":"site-1","kind":"site","name":"Site","parentId":null},
            {"id":"site-2","kind":"site","name":"Other","parentId":null}
        ]"#,
    )
    .await;

    let entry = |id: &str, parent_id: Option<&str>| SiteLayoutEntry {
        id: id.to_string(),
        parent_id: parent_id.map(str::to_string),
    };

    assert!(
        store
            .apply_layout(
                vec![
                    entry("folder-1", None),
                    entry("site-1", Some("missing")),
                    entry("site-2", None),
                ],
                None,
            )
            .await
            .is_err()
    );
    assert!(
        store
            .apply_layout(
                vec![
                    entry("folder-1", None),
                    entry("site-1", Some("site-2")),
                    entry("site-2", None),
                ],
                None,
            )
            .await
            .is_err()
    );
    assert!(
        store
            .apply_layout(
                vec![
                    entry("folder-1", Some("folder-1")),
                    entry("site-1", None),
                    entry("site-2", None),
                ],
                None,
            )
            .await
            .is_err()
    );

    assert!(
        store
            .apply_layout(vec![entry("folder-1", None), entry("site-1", None)], None)
            .await
            .is_err()
    );
    assert!(
        store
            .apply_layout(
                vec![
                    entry("folder-1", None),
                    entry("site-1", None),
                    entry("site-1", None),
                ],
                None,
            )
            .await
            .is_err()
    );
    assert!(
        store
            .apply_layout(
                vec![
                    entry("folder-1", None),
                    entry("site-1", None),
                    entry("unknown", None),
                ],
                None,
            )
            .await
            .is_err()
    );

    // None of the rejected attempts above may have touched the stored
    // order or parents.
    let sites = store.list_sites().await.unwrap();
    assert!(
        sites
            .iter()
            .all(|e| e.get("parentId") == Some(&Value::Null))
    );

    // A valid layout reparents site-1 into folder-1 and reorders the
    // remaining entries in one atomic write.
    store
        .apply_layout(
            vec![
                entry("site-2", None),
                entry("folder-1", None),
                entry("site-1", Some("folder-1")),
            ],
            Some("bookmarks"),
        )
        .await
        .unwrap();

    let sites = store.list_sites().await.unwrap();
    let ids: Vec<&str> = sites
        .iter()
        .map(|e| e.get("id").and_then(Value::as_str).unwrap())
        .collect();
    assert_eq!(ids, ["site-2", "folder-1", "site-1"]);
    let moved = sites
        .iter()
        .find(|entry| entry.get("id").and_then(Value::as_str) == Some("site-1"))
        .unwrap();
    assert_eq!(
        moved.get("parentId").and_then(Value::as_str),
        Some("folder-1")
    );

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn kind_mismatched_save_and_delete_operations_are_rejected() {
    let (dir, store) = store_with_sites(r#"[
            {"id":"folder-1","kind":"folder","name":"Folder","parentId":null},
            {"id":"site-1","kind":"site","name":"Site","protocol":"ftp","host":"example.test","parentId":null}
        ]"#).await;

    // sites_save must not silently turn an existing folder into a site.
    let mut site_over_folder = JsonMap::new();
    site_over_folder.insert("id".into(), Value::String("folder-1".into()));
    site_over_folder.insert("name".into(), Value::String("Folder".into()));
    site_over_folder.insert("protocol".into(), Value::String("ftp".into()));
    site_over_folder.insert("host".into(), Value::String("example.test".into()));
    assert!(store.save_site(site_over_folder).await.is_err());

    // sites_save_folder must not silently turn an existing site into a
    // folder.
    let mut folder_over_site = JsonMap::new();
    folder_over_site.insert("id".into(), Value::String("site-1".into()));
    folder_over_site.insert("name".into(), Value::String("Site".into()));
    assert!(store.save_folder(folder_over_site).await.is_err());

    assert!(store.delete_site("folder-1").await.is_err());
    assert!(store.delete_folder("site-1").await.is_err());

    let sites = store.list_sites().await.unwrap();
    assert_eq!(sites.len(), 2);

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn local_folder_bookmark_round_trips_without_connection_fields() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let mut local = JsonMap::new();
    local.insert("kind".into(), Value::String("local".into()));
    local.insert("name".into(), Value::String("Work".into()));
    local.insert("localPath".into(), Value::String(r"C:\Work".into()));

    let saved = store.save_site(local).await.unwrap();
    let entries = store.list_sites().await.unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(
        entries[0].get("id").and_then(Value::as_str),
        Some(saved.id.as_str())
    );
    assert_eq!(
        entries[0].get("kind").and_then(Value::as_str),
        Some("local")
    );
    assert_eq!(
        entries[0].get("localPath").and_then(Value::as_str),
        Some(r"C:\Work")
    );
    assert!(entries[0].get("protocol").is_none());

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn corrupt_sites_store_recovers_the_last_known_good_snapshot() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let mut first = JsonMap::new();
    first.insert("name".into(), Value::String("First".into()));
    first.insert("protocol".into(), Value::String("ftp".into()));
    first.insert("host".into(), Value::String("first.test".into()));
    store.save_site(first).await.unwrap();

    let mut second = JsonMap::new();
    second.insert("name".into(), Value::String("Second".into()));
    second.insert("protocol".into(), Value::String("ftp".into()));
    second.insert("host".into(), Value::String("second.test".into()));
    store.save_site(second).await.unwrap();
    tokio::fs::write(dir.join("sites.json"), b"{broken")
        .await
        .unwrap();

    let recovered = store.list_sites().await.unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(
        recovered[0].get("name").and_then(Value::as_str),
        Some("First")
    );
    assert!(dir.join("sites.last-good.bak").exists());

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn save_site_rejects_missing_or_invalid_fields() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());

    fn base() -> JsonMap {
        let mut site = JsonMap::new();
        site.insert("name".into(), Value::String("Test".into()));
        site.insert("protocol".into(), Value::String("ftp".into()));
        site.insert("host".into(), Value::String("example.test".into()));
        site
    }

    let mut missing_name = base();
    missing_name.remove("name");
    assert!(store.save_site(missing_name).await.is_err());

    let mut blank_name = base();
    blank_name.insert("name".into(), Value::String("   ".into()));
    assert!(store.save_site(blank_name).await.is_err());

    let mut bad_protocol = base();
    bad_protocol.insert("protocol".into(), Value::String("gopher".into()));
    assert!(store.save_site(bad_protocol).await.is_err());

    let mut missing_host = base();
    missing_host.remove("host");
    assert!(store.save_site(missing_host).await.is_err());

    let mut webdav_missing_url = base();
    webdav_missing_url.insert("protocol".into(), Value::String("webdav".into()));
    webdav_missing_url.remove("host");
    assert!(store.save_site(webdav_missing_url).await.is_err());

    let mut out_of_range_port = base();
    out_of_range_port.insert("port".into(), Value::from(70_000u32));
    assert!(store.save_site(out_of_range_port).await.is_err());

    let mut zero_port = base();
    zero_port.insert("port".into(), Value::from(0u32));
    assert!(store.save_site(zero_port).await.is_err());

    let mut bad_parent_type = base();
    bad_parent_type.insert("parentId".into(), Value::from(42));
    assert!(store.save_site(bad_parent_type).await.is_err());

    // A fully valid record still saves successfully.
    assert!(store.save_site(base()).await.is_ok());

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn a_saved_host_or_user_that_is_missing_null_or_not_text_is_stored_empty() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let variants = [
        json!({}),
        json!({"host": null, "user": null}),
        json!({"host": "", "user": ""}),
        json!({"host": 5, "user": 5}),
    ];
    let mut read = Vec::new();
    for fields in &variants {
        let mut input =
            json!({"name": "DAV", "protocol": "webdav", "webdavUrl": "https://dav.example.test/"});
        input
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        let saved = store
            .save_site(input.as_object().unwrap().clone())
            .await
            .unwrap();
        read.push(read_saved(&store, &saved.id).await.0);
    }
    let raw = std::fs::read_to_string(dir.join("sites.json")).unwrap();
    let stored: Vec<JsonMap> = stored_payload(&raw, &dir.join("sites.json"));
    assert_eq!(stored.len(), variants.len());
    for site in &stored {
        assert_eq!((&site["host"], &site["user"]), (&json!(""), &json!("")));
    }
    assert!(read.iter().all(|server| *server == read[0]));

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn save_folder_rejects_missing_or_blank_name() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());

    assert!(store.save_folder(JsonMap::new()).await.is_err());

    let mut blank = JsonMap::new();
    blank.insert("name".into(), Value::String("   ".into()));
    assert!(store.save_folder(blank).await.is_err());

    assert!(store.list_sites().await.unwrap().is_empty());
    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn save_folder_validates_nesting_depth_cycles_and_sibling_uniqueness() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let mk_folder = |name: &str, parent_id: Option<&str>| -> JsonMap {
        let mut f = JsonMap::new();
        f.insert("name".into(), Value::String(name.into()));
        if let Some(pid) = parent_id {
            f.insert("parentId".into(), Value::String(pid.into()));
        }
        f
    };

    // Missing parent is rejected.
    assert!(
        store
            .save_folder(mk_folder("Orphan", Some("nonexistent")))
            .await
            .is_err()
    );

    // Build 4 nested levels (depth 1..4) — all accepted.
    let l1 = store.save_folder(mk_folder("L1", None)).await.unwrap();
    let l2 = store.save_folder(mk_folder("L2", Some(&l1))).await.unwrap();
    let l3 = store.save_folder(mk_folder("L3", Some(&l2))).await.unwrap();
    let l4 = store.save_folder(mk_folder("L4", Some(&l3))).await.unwrap();

    // Depth 5 folder is rejected.
    assert!(store.save_folder(mk_folder("L5", Some(&l4))).await.is_err());

    // A bookmark inside the depth-4 folder is allowed.
    let mut site = JsonMap::new();
    site.insert("name".into(), Value::String("Deep".into()));
    site.insert("protocol".into(), Value::String("ftp".into()));
    site.insert("host".into(), Value::String("deep.example.test".into()));
    site.insert("parentId".into(), Value::String(l4.clone()));
    store.save_site(site).await.unwrap();

    // Sibling duplicate (case/trim-insensitive) is rejected, while the same
    // name in a different parent is allowed.
    assert!(store.save_folder(mk_folder("  l1  ", None)).await.is_err());
    let same_name_nested = store.save_folder(mk_folder("L1", Some(&l1))).await.unwrap();
    assert_ne!(same_name_nested, l1);

    // Cycle: moving L1 under L2 or L4 is rejected.
    let mut cycle = mk_folder("L1", Some(&l2));
    cycle.insert("id".into(), Value::String(l1.clone()));
    assert!(store.save_folder(cycle).await.is_err());

    // Moving a 2-level branch (B1 -> B2) under L2 (depth 2 -> total 4) succeeds,
    // but moving it under L3 (depth 3 -> total 5) is rejected.
    let b1 = store.save_folder(mk_folder("B1", None)).await.unwrap();
    let _b2 = store.save_folder(mk_folder("B2", Some(&b1))).await.unwrap();
    let mut too_deep = mk_folder("B1", Some(&l3));
    too_deep.insert("id".into(), Value::String(b1.clone()));
    assert!(store.save_folder(too_deep).await.is_err());

    let mut fits = mk_folder("B1", Some(&l2));
    fits.insert("id".into(), Value::String(b1.clone()));
    store.save_folder(fits).await.unwrap();

    // Renaming B1 without passing parentId preserves its existing parent (L2).
    let mut rename_only = JsonMap::new();
    rename_only.insert("id".into(), Value::String(b1.clone()));
    rename_only.insert("name".into(), Value::String("B1 Renamed".into()));
    store.save_folder(rename_only).await.unwrap();

    let entries = store.list_sites().await.unwrap();
    let saved_b1 = entries
        .iter()
        .find(|e| e.get("id").and_then(Value::as_str) == Some(b1.as_str()))
        .unwrap();
    assert_eq!(
        saved_b1.get("parentId").and_then(Value::as_str),
        Some(l2.as_str())
    );
    assert_eq!(
        saved_b1.get("name").and_then(Value::as_str),
        Some("B1 Renamed")
    );

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn delete_folder_promotes_subfolders_and_resolves_name_collisions() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let mk_folder = |name: &str, parent_id: Option<&str>| -> JsonMap {
        let mut f = JsonMap::new();
        f.insert("name".into(), Value::String(name.into()));
        if let Some(pid) = parent_id {
            f.insert("parentId".into(), Value::String(pid.into()));
        }
        f
    };

    // Root already has "Prod" and "Prod (2)", plus "Clients".
    let root_prod = store.save_folder(mk_folder("Prod", None)).await.unwrap();
    let _root_prod2 = store
        .save_folder(mk_folder("Prod (2)", None))
        .await
        .unwrap();
    let clients = store.save_folder(mk_folder("Clients", None)).await.unwrap();
    // Inside Clients: a colliding "Prod", a self-named "Clients", and a non-colliding "Staging".
    let nested_prod = store
        .save_folder(mk_folder("Prod", Some(&clients)))
        .await
        .unwrap();
    let nested_clients = store
        .save_folder(mk_folder("Clients", Some(&clients)))
        .await
        .unwrap();
    let nested_staging = store
        .save_folder(mk_folder("Staging", Some(&clients)))
        .await
        .unwrap();

    store.delete_folder(&clients).await.unwrap();

    let entries = store.list_sites().await.unwrap();
    let find = |id: &str| {
        entries
            .iter()
            .find(|e| e.get("id").and_then(Value::as_str) == Some(id))
            .unwrap()
    };
    assert!(
        entries
            .iter()
            .all(|e| e.get("id").and_then(Value::as_str) != Some(clients.as_str()))
    );
    assert_eq!(find(&root_prod)["name"], "Prod");
    assert_eq!(find(&nested_prod)["parentId"], Value::Null);
    assert_eq!(find(&nested_prod)["name"], "Prod (3)");
    // Deleted parent frees its own name in root, so inner "Clients" keeps "Clients".
    assert_eq!(find(&nested_clients)["parentId"], Value::Null);
    assert_eq!(find(&nested_clients)["name"], "Clients");
    assert_eq!(find(&nested_staging)["parentId"], Value::Null);
    assert_eq!(find(&nested_staging)["name"], "Staging");

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn apply_layout_supports_nested_folders_rejects_cycles_depth_and_collisions() {
    let (dir, store) = store_with_sites(
        r#"[
            {"id":"a","kind":"folder","name":"A","parentId":null},
            {"id":"b","kind":"folder","name":"B","parentId":"a"},
            {"id":"c","kind":"folder","name":"C","parentId":"b"},
            {"id":"d","kind":"folder","name":"D","parentId":null},
            {"id":"e","kind":"folder","name":"E","parentId":"d"},
            {"id":"dup","kind":"folder","name":"B","parentId":"d"}
        ]"#,
    )
    .await;
    let entry = |id: &str, parent_id: Option<&str>| SiteLayoutEntry {
        id: id.to_string(),
        parent_id: parent_id.map(str::to_string),
    };

    // Cycle a -> b -> a rejected.
    assert!(
        store
            .apply_layout(
                vec![
                    entry("a", Some("b")),
                    entry("b", Some("a")),
                    entry("c", Some("b")),
                    entry("d", None),
                    entry("e", Some("d")),
                    entry("dup", Some("d")),
                ],
                Some("bookmarks"),
            )
            .await
            .is_err()
    );

    // Moving d (which owns child e) under c (depth 3) creates depth 5 -> rejected.
    assert!(
        store
            .apply_layout(
                vec![
                    entry("a", None),
                    entry("b", Some("a")),
                    entry("c", Some("b")),
                    entry("d", Some("c")),
                    entry("e", Some("d")),
                    entry("dup", Some("d")),
                ],
                Some("bookmarks"),
            )
            .await
            .is_err()
    );

    // Moving dup ("B") into a (which already contains "B") creates sibling collision -> rejected.
    assert!(
        store
            .apply_layout(
                vec![
                    entry("a", None),
                    entry("b", Some("a")),
                    entry("c", Some("b")),
                    entry("d", None),
                    entry("e", Some("d")),
                    entry("dup", Some("a")),
                ],
                Some("bookmarks"),
            )
            .await
            .is_err()
    );

    // Valid nested move: d under b (depth 2) puts d at depth 3 and e/dup at depth 4.
    store
        .apply_layout(
            vec![
                entry("a", None),
                entry("b", Some("a")),
                entry("c", Some("b")),
                entry("d", Some("b")),
                entry("e", Some("d")),
                entry("dup", Some("d")),
            ],
            Some("bookmarks"),
        )
        .await
        .unwrap();

    let entries = store.list_sites().await.unwrap();
    let d_entry = entries.iter().find(|e| e["id"] == "d").unwrap();
    assert_eq!(d_entry["parentId"], "b");

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn save_folder_preserves_local_path_manager_scope() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let mut folder = JsonMap::new();
    folder.insert("name".into(), Value::String("Projects".into()));
    folder.insert("managerScope".into(), Value::String("localPaths".into()));

    let id = store.save_folder(folder).await.unwrap();
    let sites = store.list_sites().await.unwrap();
    let saved = sites
        .iter()
        .find(|entry| entry.get("id").and_then(Value::as_str) == Some(id.as_str()))
        .unwrap();
    assert_eq!(
        saved.get("managerScope").and_then(Value::as_str),
        Some("localPaths")
    );

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn explicit_remove_password_deletes_only_the_saved_secret() {
    let (dir, store) = store_with_sites(r#"[{"id":"site-1","kind":"site","name":"Test","protocol":"ftp","host":"example.test","enc":"existing-ciphertext"}]"#).await;
    let mut update = JsonMap::new();
    update.insert("id".into(), Value::String("site-1".into()));
    update.insert("name".into(), Value::String("Updated".into()));
    update.insert("protocol".into(), Value::String("ftp".into()));
    update.insert("host".into(), Value::String("example.test".into()));
    update.insert("removePassword".into(), Value::Bool(true));

    store
        .save_site_with_protector(update, None, |_| unreachable!())
        .await
        .unwrap();

    let raw = tokio::fs::read_to_string(dir.join("sites.json"))
        .await
        .unwrap();
    let sites: Vec<JsonMap> = stored_payload(&raw, &dir.join("sites.json"));
    assert_eq!(
        sites[0].get("name").and_then(Value::as_str),
        Some("Updated")
    );
    assert!(sites[0].get("enc").is_none());
    assert!(sites[0].get("plain").is_none());

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn dpapi_failure_does_not_write_the_secret_to_disk() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let secret = "must-not-reach-sites-json";
    let mut site = JsonMap::new();
    site.insert("name".into(), Value::String("Test".into()));
    site.insert("protocol".into(), Value::String("sftp".into()));
    site.insert("host".into(), Value::String("example.test".into()));
    site.insert("password".into(), Value::String(secret.into()));

    let result = store
        .save_site_with_protector(site, None, |_| Err(anyhow::anyhow!("DPAPI unavailable")))
        .await
        .unwrap();
    let raw = tokio::fs::read_to_string(dir.join("sites.json"))
        .await
        .unwrap();

    assert!(result.secret_not_persisted);
    assert!(!raw.contains(secret));
    assert!(!raw.contains("\"plain\""));
    assert!(!raw.contains("\"keyPlain\""));

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[test]
fn a_backup_keeps_only_secrets_the_live_file_still_holds() {
    use super::storage::backup_without_stale_secrets;
    let previous = json!([
        {"id": "kept", "enc": "AAA", "keyEnc": "BBB"},
        {"id": "moved", "enc": "CCC", "hasPassword": false},
        {"id": "legacy", "plain": "plaintext-secret", "name": "L"},
        {"id": "deleted", "enc": "DDD"}
    ]);
    let next = json!([
        {"id": "kept", "enc": "AAA", "keyEnc": "changed"},
        {"id": "moved", "hasPassword": true},
        {"id": "legacy", "plain": "plaintext-secret", "name": "L"}
    ]);
    assert_eq!(
        backup_without_stale_secrets(previous, &next),
        json!([
            {"id": "kept", "enc": "AAA"},
            {"id": "moved", "hasPassword": false},
            {"id": "legacy", "name": "L"},
            {"id": "deleted"}
        ])
    );
    let settings = json!({"proxyHost": "p", "proxyPasswordEnc": "E", "proxyPasswordPlain": "x"});
    assert_eq!(
        backup_without_stale_secrets(settings, &json!({"hasProxyPassword": true})),
        json!({"proxyHost": "p"})
    );
}

/// Every file the store writes, other than the vault's own.
fn store_files_text(dir: &std::path::Path) -> Vec<(String, String)> {
    std::fs::read_dir(dir)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| entry.path().is_file())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| !name.starts_with("vault."))
        .map(|name| {
            let text = std::fs::read_to_string(dir.join(&name)).unwrap_or_default();
            (name, text)
        })
        .collect()
}

#[tokio::test]
async fn no_backup_keeps_a_secret_weaker_than_the_live_protection() {
    let root = std::env::temp_dir().join(format!("ftpeach-backups-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    // An old install: legacy plaintext in both stores, plus leftovers.
    std::fs::write(
        root.join("sites.json"),
        r#"[{"id":"s","name":"S","protocol":"ftp","host":"h","plain":"synthetic-site-secret"}]"#,
    )
    .unwrap();
    std::fs::write(
        root.join("settings.json"),
        r#"{"proxyHost":"p","proxyPasswordPlain":"synthetic-proxy-secret"}"#,
    )
    .unwrap();
    std::fs::write(root.join("sites.4242.1.tmp"), "synthetic-site-secret").unwrap();
    let store = Store::new_at(root.clone());
    let vault = Vault::new(root.clone());

    // Legacy plaintext -> DPAPI: no file may keep the plaintext.
    store
        .migrate_plaintext_secrets_with(Store::protect_secret)
        .await
        .unwrap();
    store
        .set_settings(proxy_patch(
            json!({"proxyPassword": "synthetic-proxy-secret"}),
        ))
        .await
        .unwrap();
    store.scrub_secret_backups().await;
    for (name, text) in store_files_text(&root) {
        assert!(!text.contains("synthetic-"), "{name}: {text}");
    }

    // DPAPI -> vault -> lock: no file outside the vault keeps DPAPI copies.
    vault.setup("correct horse battery staple").await.unwrap();
    store.migrate_secrets_to_vault(&vault).await.unwrap();
    vault.lock().await;
    for (name, text) in store_files_text(&root) {
        for field in [
            "\"enc\"",
            "\"plain\"",
            "proxyPasswordEnc",
            "proxyPasswordPlain",
        ] {
            assert!(!text.contains(field), "{name} keeps {field}: {text}");
        }
    }
    assert!(!root.join("sites.pre-stronghold.bak").exists());

    // Losing the live files must not bring the weaker format back.
    std::fs::remove_file(root.join("sites.json")).unwrap();
    std::fs::remove_file(root.join("settings.json")).unwrap();
    let recovered = Store::new_at(root.clone());
    let sites = recovered.list_sites().await.unwrap();
    assert!(sites.iter().all(|site| site.get("enc").is_none()));
    let settings = recovered.get_settings().await;
    assert!(settings.get("proxyPasswordEnc").is_none());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn plaintext_secrets_are_migrated_only_after_successful_encryption() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let path = dir.join("sites.json");
    tokio::fs::create_dir_all(&dir).await.unwrap();
    tokio::fs::write(
        &path,
        r#"[{"id":"site-1","plain":"legacy-password","keyPlain":"legacy-passphrase"}]"#,
    )
    .await
    .unwrap();

    store
        .migrate_plaintext_secrets_with(|data| {
            let mut protected = b"protected:".to_vec();
            protected.extend_from_slice(data);
            Ok(protected)
        })
        .await
        .unwrap();

    let raw = tokio::fs::read_to_string(&path).await.unwrap();
    let sites: Vec<JsonMap> = stored_payload(&raw, &dir.join("sites.json"));
    assert!(!raw.contains("legacy-password"));
    assert!(!raw.contains("legacy-passphrase"));
    assert!(sites[0].get("plain").is_none());
    assert!(sites[0].get("keyPlain").is_none());
    assert!(sites[0].get("enc").is_some());
    assert!(sites[0].get("keyEnc").is_some());

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn electron_era_ciphertext_is_flagged_and_replaced_by_a_new_secret() {
    let (dir, store) = store_with_sites(r#"[{"id":"site-1","kind":"site","name":"Legacy","protocol":"ftp","host":"example.test","enc":"djExLWVsZWN0cm9uLWNpcGhlcnRleHQ="}]"#).await;

    assert!(store.has_undecryptable_secret().await);
    let mut replacement = JsonMap::new();
    replacement.insert("id".into(), Value::String("site-1".into()));
    replacement.insert("name".into(), Value::String("Legacy".into()));
    replacement.insert("protocol".into(), Value::String("ftp".into()));
    replacement.insert("host".into(), Value::String("example.test".into()));
    replacement.insert("password".into(), Value::String("replacement".into()));
    store
        .save_site_with_protector(replacement, None, |bytes| {
            let mut protected = b"dpapi:".to_vec();
            protected.extend_from_slice(bytes);
            Ok(protected)
        })
        .await
        .unwrap();

    let raw = tokio::fs::read_to_string(dir.join("sites.json"))
        .await
        .unwrap();
    let sites: Vec<JsonMap> = stored_payload(&raw, &dir.join("sites.json"));
    assert!(!raw.contains("djExLWVsZWN0cm9uLWNpcGhlcnRleHQ="));
    assert!(!raw.contains("replacement"));
    assert_eq!(
        sites[0].get("enc").and_then(Value::as_str),
        Some("ZHBhcGk6cmVwbGFjZW1lbnQ=")
    );

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn plaintext_migration_keeps_secrets_when_encryption_fails() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let path = dir.join("sites.json");
    tokio::fs::create_dir_all(&dir).await.unwrap();
    let original = r#"[{"id":"site-1","plain":"legacy-password","keyPlain":"legacy-passphrase"}]"#;
    tokio::fs::write(&path, original).await.unwrap();

    store
        .migrate_plaintext_secrets_with(|_| Err(anyhow::anyhow!("DPAPI unavailable")))
        .await
        .unwrap();

    assert_eq!(tokio::fs::read_to_string(&path).await.unwrap(), original);

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn a_secret_that_cannot_be_encrypted_is_not_reported_as_saved() {
    let root = std::env::temp_dir().join(format!("ftpeach-secret-fail-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(root.clone());
    let refuse = |_: &[u8]| Err(anyhow::anyhow!("DPAPI unavailable"));
    let settings_raw = || std::fs::read_to_string(root.join("settings.json")).unwrap();

    store
        .set_settings(proxy_patch(json!({"proxyPassword": "first-secret"})))
        .await
        .unwrap();
    let saved = settings_raw();

    // The new proxy password cannot be protected: nothing is saved, the
    // caller hears about it, and the previous password still works.
    let error = store
        .set_settings_with_protector(
            proxy_patch(json!({"proxyPassword": "second-secret", "proxyPort": 1081})),
            refuse,
        )
        .await
        .unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&error).code,
        crate::ipc::ErrorCode::SecretNotProtected
    );
    assert_eq!(settings_raw(), saved);
    assert!(!settings_raw().contains("second-secret"));
    let vault = Vault::new(root.clone());
    assert_eq!(
        connect_proxy_password(&store, &vault).await.as_deref(),
        Some("first-secret")
    );

    // The same for a site: the password saved before is kept.
    let site: JsonMap = serde_json::from_value(
        json!({"id":"s", "name":"S", "protocol":"ftp", "host":"h", "password":"site-first"}),
    )
    .unwrap();
    store.save_site(site.clone()).await.unwrap();
    let mut replacement = site;
    replacement.insert("password".into(), json!("site-second"));
    let outcome = store
        .save_site_with_protector(replacement, None, refuse)
        .await
        .unwrap();
    assert!(outcome.secret_not_persisted);
    let sites = std::fs::read_to_string(root.join("sites.json")).unwrap();
    assert!(!sites.contains("site-second"), "{sites}");
    assert_eq!(
        read_saved(&store, "s").await.1.password.expose(),
        "site-first"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn corrupt_settings_are_backed_up_before_falling_back_to_defaults() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    tokio::fs::create_dir_all(&dir).await.unwrap();
    let corrupt = br#"{"theme":"dark","truncated":"#;
    tokio::fs::write(dir.join("settings.json"), corrupt)
        .await
        .unwrap();

    let settings = store.get_settings().await;

    assert_eq!(
        settings.get("theme").and_then(Value::as_str),
        Some("system")
    );
    let mut entries = tokio::fs::read_dir(&dir).await.unwrap();
    let mut backups = Vec::new();
    while let Some(entry) = entries.next_entry().await.unwrap() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("settings.corrupt-") && name.ends_with(".bak") {
            backups.push(entry.path());
        }
    }
    assert_eq!(backups.len(), 1);
    assert_eq!(tokio::fs::read(&backups[0]).await.unwrap(), corrupt);
    assert_eq!(
        tokio::fs::read(dir.join("settings.json")).await.unwrap(),
        corrupt
    );

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn layout_reset_keeps_the_log_open_or_closed_as_it_was() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    for open in [true, false] {
        store
            .set_settings(JsonMap::from_iter([
                ("logEnabled".into(), Value::Bool(open)),
                ("logPanelHeight".into(), Value::from(420)),
            ]))
            .await
            .unwrap();

        let settings = store.reset_layout_settings().await.unwrap();

        assert_eq!(settings.get("logEnabled"), Some(&Value::Bool(open)));
        assert_eq!(
            settings.get("logPanelHeight"),
            Store::default_settings().get("logPanelHeight")
        );
    }
    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn concurrent_settings_updates_are_serialized_and_atomically_committed() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let first = store.clone();
    let second = store.clone();
    let first_update = tokio::spawn(async move {
        first
            .set_settings(JsonMap::from_iter([(
                "theme".into(),
                Value::String("light".into()),
            )]))
            .await
    });
    let second_update = tokio::spawn(async move {
        second
            .set_settings(JsonMap::from_iter([(
                "paneOrientation".into(),
                Value::String("vertical".into()),
            )]))
            .await
    });

    first_update.await.unwrap().unwrap();
    second_update.await.unwrap().unwrap();

    let raw = tokio::fs::read_to_string(dir.join("settings.json"))
        .await
        .unwrap();
    let stored: JsonMap = stored_payload(&raw, &dir.join("settings.json"));
    assert_eq!(stored.get("theme").and_then(Value::as_str), Some("light"));
    assert_eq!(
        stored.get("paneOrientation").and_then(Value::as_str),
        Some("vertical")
    );
    assert_eq!(tmp_leftovers(&dir), 0);

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn unavailable_data_directory_surfaces_a_write_error() {
    let parent = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&parent).await.unwrap();
    let not_a_directory = parent.join("blocked");
    tokio::fs::write(&not_a_directory, b"regular file")
        .await
        .unwrap();
    let store = Store::new_at(not_a_directory);

    let result = store
        .set_settings(JsonMap::from_iter([(
            "theme".into(),
            Value::String("light".into()),
        )]))
        .await;

    assert!(result.is_err());
    // The blocked path is the store directory itself, so the failure has to name
    // that -- not the tmp file whose creation fails only as a consequence.
    let error = result.unwrap_err().to_string();
    assert!(
        error.contains("creating the settings store directory"),
        "{error}"
    );
    let _ = tokio::fs::remove_dir_all(parent).await;
}

#[tokio::test]
async fn unreadable_target_fails_before_creating_a_temp_file() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(dir.join("settings.json"))
        .await
        .unwrap();
    let store = Store::new_at(dir.clone());

    let result = store
        .set_settings(JsonMap::from_iter([(
            "theme".into(),
            Value::String("light".into()),
        )]))
        .await;

    assert!(result.is_err());
    assert!(result.unwrap_err().to_string().contains("read-only"));
    assert_eq!(tmp_leftovers(&dir), 0);
    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn stronghold_migration_and_new_writes_fail_closed() {
    let dir = std::env::temp_dir().join(format!(
        "ftpeach-vault-migration-test-{}",
        uuid::Uuid::new_v4()
    ));
    let store = Store::new_at(dir.clone());
    let vault = Vault::new(dir.clone());
    tokio::fs::create_dir_all(&dir).await.unwrap();
    tokio::fs::write(
        dir.join("sites.json"),
        r#"[{"id":"site-1","kind":"site","name":"Test","protocol":"ftp","host":"example.test","plain":"legacy-password","keyPlain":"legacy-passphrase"}]"#,
    )
    .await
    .unwrap();
    vault.setup("correct horse battery staple").await.unwrap();

    super::secret_fields::SIMULATE_DPAPI_FAILURE.set(true);
    let migrated = store.migrate_secrets_to_vault(&vault).await;
    super::secret_fields::SIMULATE_DPAPI_FAILURE.set(false);
    assert!(migrated.is_err());
    let raw = tokio::fs::read_to_string(dir.join("sites.json"))
        .await
        .unwrap();
    assert!(raw.contains("legacy-password"));
    assert!(raw.contains("legacy-passphrase"));
    assert!(!dir.join("sites.pre-stronghold.bak").exists());

    let mut site = JsonMap::new();
    site.insert("id".into(), Value::String("site-2".into()));
    site.insert("kind".into(), Value::String("site".into()));
    site.insert("name".into(), Value::String("Vault site".into()));
    site.insert("protocol".into(), Value::String("ftp".into()));
    site.insert("host".into(), Value::String("example.test".into()));
    site.insert(
        "password".into(),
        Value::String("new-vault-password".into()),
    );
    store
        .save_site_with_vault(site, None, &vault)
        .await
        .unwrap();
    let raw = tokio::fs::read_to_string(dir.join("sites.json"))
        .await
        .unwrap();
    assert!(!raw.contains("new-vault-password"));
    let sites: Vec<JsonMap> = stored_payload(&raw, &dir.join("sites.json"));
    assert_eq!(sites[1].get("hasPassword"), Some(&Value::Bool(true)));
    let (_, credentials) = store.saved_server("site-2", &vault).await.unwrap();
    assert_eq!(credentials.password.expose(), "new-vault-password");

    vault.lock().await;
    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[test]
fn reads_legacy_and_current_store_schemas() {
    let sites_path = Path::new("sites.json");
    let legacy = json!([{"id": "legacy", "kind": "site"}]);
    assert_eq!(
        decode_versioned_store(sites_path, legacy.clone()).unwrap(),
        legacy
    );

    let current = json!({"schemaVersion": 1, "data": [{"id": "current"}]});
    assert_eq!(
        decode_versioned_store(sites_path, current).unwrap(),
        json!([{"id": "current"}])
    );

    let settings_path = Path::new("settings.json");
    let legacy_settings = json!({"theme": "light", "splitRatio": 0.4});
    assert_eq!(
        decode_versioned_store(settings_path, legacy_settings.clone()).unwrap(),
        legacy_settings
    );
    let current_settings =
        json!({"schemaVersion": 1, "data": {"theme": "dark", "splitRatio": 0.5}});
    assert_eq!(
        decode_versioned_store(settings_path, current_settings).unwrap(),
        json!({"theme": "dark", "splitRatio": 0.5})
    );

    assert_eq!(
        encode_versioned_store(settings_path, json!({"theme": "dark"})),
        json!({"schemaVersion": 1, "data": {"theme": "dark"}})
    );
    assert_eq!(
        encode_versioned_store(sites_path, json!([{"id": "site-1"}])),
        json!({"schemaVersion": 1, "data": [{"id": "site-1"}]})
    );
    let tabs_path = Path::new("tabs.json");
    let tabs = json!({"activeTabId": "tab-1", "tabs": [{"id": "tab-1"}]});
    assert_eq!(
        decode_versioned_store(tabs_path, tabs.clone()).unwrap(),
        tabs
    );
    assert_eq!(
        encode_versioned_store(tabs_path, tabs.clone()),
        json!({"schemaVersion": 1, "data": tabs})
    );
}

#[test]
fn rejects_unknown_store_schema_without_interpreting_payload() {
    let error = decode_versioned_store(
        Path::new("known_hosts.json"),
        json!({"schemaVersion": 999, "data": {"host:22": "fingerprint"}}),
    )
    .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("unsupported known_hosts.json schema version 999")
    );
}

fn local_folder(name: &str) -> JsonMap {
    let mut folder = JsonMap::new();
    folder.insert("name".into(), Value::String(name.into()));
    folder.insert("managerScope".into(), Value::String("localPaths".into()));
    folder
}

#[tokio::test]
async fn local_paths_read_the_legacy_array_and_are_saved_versioned() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("local-paths.json");
    std::fs::write(
        &path,
        br#"[{"id":"legacy","kind":"folder","name":"Old","managerScope":"localPaths"}]"#,
    )
    .unwrap();
    let store = Store::new_at(dir.clone());
    let names = |sites: Vec<JsonMap>| -> Vec<String> {
        sites
            .iter()
            .filter_map(|site| site.get("name").and_then(Value::as_str).map(str::to_owned))
            .collect()
    };
    assert_eq!(names(store.list_sites().await.unwrap()), ["Old"]);

    store.save_folder(local_folder("New")).await.unwrap();
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(saved["schemaVersion"], json!(1));
    assert_eq!(names(store.list_sites().await.unwrap()), ["Old", "New"]);
    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn local_paths_of_an_unknown_future_version_stay_read_only() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("local-paths.json");
    let future = br#"{"schemaVersion":2,"data":{"folders":[]}}"#;
    std::fs::write(&path, future).unwrap();
    let store = Store::new_at(dir.clone());
    let _ = store.list_sites().await;
    assert!(!store.storage_warnings().is_empty());
    assert!(store.save_folder(local_folder("New")).await.is_err());
    assert_eq!(std::fs::read(&path).unwrap(), future);
    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn a_store_of_the_wrong_shape_never_becomes_the_last_good_backup() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("local-paths.json");
    let backup = path.with_extension("last-good.bak");
    let good = r#"{"schemaVersion":1,"data":[{"id":"kept","kind":"folder","name":"Kept","managerScope":"localPaths"}]}"#;
    std::fs::write(&backup, good).unwrap();
    std::fs::write(&path, br#"{"schemaVersion":1,"data":{"not":"a list"}}"#).unwrap();

    let store = Store::new_at(dir.clone());
    let recovered = store.list_sites().await.unwrap();
    assert_eq!(recovered.len(), 1);
    store
        .write_json(&path, &Vec::<JsonMap>::new())
        .await
        .unwrap();
    assert_eq!(std::fs::read_to_string(&backup).unwrap(), good);
    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn a_failed_backup_update_is_reported_and_keeps_the_save() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("settings.json");
    std::fs::write(&path, br#"{"schemaVersion":1,"data":{"theme":"dark"}}"#).unwrap();
    // A directory where the backup goes makes publishing it fail, the way
    // an interrupted or refused rename would.
    std::fs::create_dir(path.with_extension("last-good.bak")).unwrap();
    let store = Store::new_at(dir.clone());
    store
        .write_json(&path, &json!({"theme": "light"}))
        .await
        .unwrap();

    assert!(
        store
            .storage_warnings()
            .iter()
            .any(|warning| warning.code == crate::store::StorageIssue::BackupNotUpdated)
    );
    assert!(std::fs::read_to_string(&path).unwrap().contains("light"));
    let leftovers: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(leftovers.is_empty());
    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn rereading_a_corrupt_store_keeps_one_copy_and_a_bounded_history() {
    let dir = std::env::temp_dir().join(format!("ftpeach-store-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("sites.json");
    let copies = || {
        std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("sites.corrupt-")
            })
            .count()
    };
    std::fs::write(&path, b"{broken").unwrap();
    for _ in 0..5 {
        let _ = Store::new_at(dir.clone()).list_sites().await;
    }
    assert_eq!(copies(), 1);

    for n in 0..10 {
        std::fs::write(&path, format!("{{broken {n}")).unwrap();
        let _ = Store::new_at(dir.clone()).list_sites().await;
    }
    assert_eq!(copies(), 5);
    let _ = tokio::fs::remove_dir_all(dir).await;
}

/// A saved password reaches a new server only through the move the user
/// confirmed, checked against the bookmark as the save writes it.
mod saved_password_recipient {
    use super::*;
    use crate::security::credential_scope::{SecretTransfer, site_save_transfer};
    use crate::store::sites::SaveSiteOutcome;

    const OLD_SECRET: &str = "recipient-test-old-secret";

    fn map(value: Value) -> JsonMap {
        serde_json::from_value(value).unwrap()
    }

    fn original() -> JsonMap {
        map(
            json!({"id":"s", "name":"S", "protocol":"ftp", "host":"a.example", "user":"u", "password": OLD_SECRET}),
        )
    }

    /// The bookmark moved to `b.example`, keeping its saved password.
    fn to_new_host() -> JsonMap {
        let mut edited = original();
        edited.remove("password");
        edited.insert("host".into(), json!("b.example"));
        edited
    }

    async fn recipient(store: &Store, vault: Option<&Vault>) -> (String, String) {
        let (server, credentials) = match vault {
            Some(vault) => store.saved_server("s", vault).await.unwrap(),
            None => read_saved(store, "s").await,
        };
        (server.host, credentials.password.expose().to_owned())
    }

    fn unchanged() -> (String, String) {
        ("a.example".into(), OLD_SECRET.into())
    }

    /// The transfer `sites_save` binds its grant to for this payload.
    async fn transfer_for(store: &Store, payload: &JsonMap) -> Option<SecretTransfer> {
        site_save_transfer(store.saved_site_credentials("s").await.as_ref(), payload)
    }

    async fn save(
        store: &Store,
        vault: Option<&Vault>,
        payload: JsonMap,
        confirmed: Option<&SecretTransfer>,
    ) -> Result<SaveSiteOutcome> {
        match vault {
            Some(vault) => store.save_site_with_vault(payload, confirmed, vault).await,
            None => {
                store
                    .save_site_with_protector(payload, confirmed, Store::protect_secret)
                    .await
            }
        }
    }

    async fn check_every_route(store: &Store, vault: Option<&Vault>) {
        save(store, vault, original(), None).await.unwrap();

        // `password: true` names a new password in an authorization request
        // only; a folder is not a server. Neither reaches the store as a
        // replaced password or as a bookmark without a recipient.
        for bypass in [
            json!({"password": true}),
            json!({"password": 1}),
            json!({"kind": "folder"}),
            json!({"kind": "server"}),
            json!({"removePassword": "yes"}),
        ] {
            let mut payload = to_new_host();
            payload.extend(map(bypass.clone()));
            let transfer = transfer_for(store, &payload).await;
            assert!(
                save(store, vault, payload, transfer.as_ref())
                    .await
                    .is_err(),
                "{bypass}"
            );
            assert_eq!(recipient(store, vault).await, unchanged(), "{bypass}");
        }

        // A move nobody confirmed is refused, whatever the caller skipped.
        let error = save(store, vault, to_new_host(), None)
            .await
            .err()
            .expect("an unconfirmed move must be refused");
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            crate::ipc::ErrorCode::PermissionDenied
        );
        assert_eq!(recipient(store, vault).await, unchanged());

        // Display labels do not include the CA or every TLS setting. Both
        // the grant and the transaction must bind the full destination scope.
        let mut approved = to_new_host();
        approved.insert("caCertPath".into(), json!("C:\\approved-ca.pem"));
        let confirmed = transfer_for(store, &approved).await;
        let granted =
            crate::security::credential_scope::site_save_target(&approved, confirmed.as_ref());
        for (key, value) in [
            ("caCertPath", json!("C:\\different-ca.pem")),
            ("secure", json!(true)),
            ("allowInvalidCert", json!(true)),
            ("allowCleartextAuth", json!(true)),
        ] {
            let mut changed = approved.clone();
            changed.insert(key.into(), value);
            let actual = transfer_for(store, &changed).await;
            assert_ne!(
                granted,
                crate::security::credential_scope::site_save_target(&changed, actual.as_ref()),
                "{key} must be part of the grant"
            );
            assert!(
                save(store, vault, changed, confirmed.as_ref())
                    .await
                    .is_err(),
                "{key}"
            );
            assert_eq!(recipient(store, vault).await, unchanged());
        }

        // A move confirmed for a bookmark that changed since is refused too.
        let stale = transfer_for(store, &to_new_host()).await;
        assert!(stale.is_some());
        let mut elsewhere = original();
        elsewhere.remove("password");
        elsewhere.insert("port".into(), json!(2121));
        let port_move = transfer_for(store, &elsewhere).await;
        save(store, vault, elsewhere, port_move.as_ref())
            .await
            .unwrap();
        assert!(
            save(store, vault, to_new_host(), stale.as_ref())
                .await
                .is_err()
        );
        assert_eq!(
            recipient(store, vault).await,
            unchanged(),
            "the confirmed port move keeps host and password"
        );

        // The move the user confirmed goes through.
        let confirmed = transfer_for(store, &to_new_host()).await;
        save(store, vault, to_new_host(), confirmed.as_ref())
            .await
            .unwrap();
        assert_eq!(
            recipient(store, vault).await,
            ("b.example".into(), OLD_SECRET.into())
        );
    }

    #[tokio::test]
    async fn with_system_protection() {
        let root = std::env::temp_dir().join(format!("ftpeach-recipient-{}", uuid::Uuid::new_v4()));
        let store = Store::new_at(root.clone());
        check_every_route(&store, None).await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn with_the_vault() {
        let root =
            std::env::temp_dir().join(format!("ftpeach-recipient-vault-{}", uuid::Uuid::new_v4()));
        let store = Store::new_at(root.clone());
        let vault = Vault::new(root.clone());
        vault.setup("correct horse battery staple").await.unwrap();
        check_every_route(&store, Some(&vault)).await;
        std::fs::remove_dir_all(root).unwrap();
    }

    /// A new password that cannot be protected is not
    /// saved, so the old one would go to the new server. The whole save is
    /// refused and the bookmark stays as it was.
    #[tokio::test]
    async fn a_new_server_whose_new_password_cannot_be_protected_is_not_saved() {
        let root =
            std::env::temp_dir().join(format!("ftpeach-recipient-failed-{}", uuid::Uuid::new_v4()));
        let store = Store::new_at(root.clone());
        store.save_site(original()).await.unwrap();
        let before = std::fs::read(root.join("sites.json")).unwrap();
        let mut payload = to_new_host();
        payload.insert("password".into(), json!("recipient-test-new-secret"));
        // Replacing the password needs no confirmation, so none was given.
        let transfer = transfer_for(&store, &payload).await;
        assert_eq!(transfer, None);

        let error = store
            .save_site_with_protector(payload, None, |_| anyhow::bail!("injected DPAPI failure"))
            .await
            .err()
            .expect("the save must be refused");

        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            crate::ipc::ErrorCode::SecretNotProtected
        );
        assert_eq!(std::fs::read(root.join("sites.json")).unwrap(), before);
        assert_eq!(recipient(&store, None).await, unchanged());
        std::fs::remove_dir_all(root).unwrap();
    }
}

/// What cannot be connected to is not saved either: one limit for both, in
/// bytes, so a name in a script that takes two bytes a letter counts as such.
#[test]
fn a_site_is_saved_only_within_the_limits_a_connect_accepts() {
    let site = |host: String, user: String| -> JsonMap {
        serde_json::from_value(json!({"name": "S", "protocol": "ftp", "host": host, "user": user}))
            .unwrap()
    };
    let agree = |site: &JsonMap| {
        let saved = super::validate_site_input(site).is_ok();
        let connected = crate::protocol::config::ConnectionConfig::for_test(site).is_ok();
        assert_eq!(saved, connected, "{site:?}");
        saved
    };
    assert!(agree(&site("x".repeat(255), "u".repeat(1024))));
    for refused in [
        site("x".repeat(256), "u".into()),
        site("é".repeat(128), "u".into()),
        site("x".into(), "u".repeat(1025)),
    ] {
        assert!(!agree(&refused));
    }
}

/// A saved secret that cannot be opened is not sent as an empty one, which a
/// server answers as a wrong password. The secret the sign-in does not use
/// is no obstacle.
#[tokio::test]
async fn a_saved_secret_that_cannot_be_opened_refuses_the_connect_that_needs_it() {
    let root = std::env::temp_dir().join(format!("ftpeach-unreadable-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let store = Store::new_at(root.clone());
    let vault = Vault::new(root.join("no-vault"));
    // Base64 of bytes DPAPI did not produce.
    let unreadable = "AAECAwQF";
    let site = |id: &str, extra: Value| {
        let mut site = json!({"id": id, "name": id, "protocol": "sftp", "host": "example.test"});
        site.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        site
    };
    store
        .write_json(
            &root.join("sites.json"),
            &json!([
                site("password", json!({"enc": unreadable})),
                site(
                    "key",
                    json!({"useKeyAuth": true, "keyPath": "C:/key", "keyEnc": unreadable})
                ),
                site("unused-key", json!({"keyEnc": unreadable})),
            ]),
        )
        .await
        .unwrap();
    for refused in ["password", "key"] {
        let error = store.saved_server(refused, &vault).await.err().unwrap();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            crate::ipc::ErrorCode::SavedSecretUnreadable,
            "{refused}"
        );
    }
    assert!(store.saved_server("unused-key", &vault).await.is_ok());
    std::fs::remove_dir_all(root).unwrap();
}

fn corrupt_copies(dir: &std::path::Path, stem: &str) -> Vec<std::path::PathBuf> {
    let prefix = format!("{stem}.corrupt-");
    std::fs::read_dir(dir)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (name.starts_with(&prefix) && name.ends_with(".bak")).then(|| entry.path())
        })
        .collect()
}

#[tokio::test]
async fn an_unreadable_store_with_no_backup_is_kept_as_a_copy_and_saved_over() {
    let root =
        std::env::temp_dir().join(format!("ftpeach-storage-corrupt-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("settings.json");
    // Not even UTF-8: still unreadable store content, not an unreadable file.
    let broken: &[u8] = b"{ broken \xff";
    std::fs::write(&path, broken).unwrap();
    let store = Store::new_at(root.clone());
    let _ = store.get_settings().await;
    assert_eq!(
        store.storage_warnings(),
        [crate::store::StorageWarning {
            file: "settings.json".into(),
            code: crate::store::StorageIssue::Replaced,
        }]
    );
    let copies = corrupt_copies(&root, "settings");
    assert_eq!(copies.len(), 1);
    assert_eq!(std::fs::read(&copies[0]).unwrap(), broken);

    store
        .set_settings(JsonMap::from_iter([("theme".into(), json!("light"))]))
        .await
        .unwrap();
    let next_start = Store::new_at(root.clone());
    assert_eq!(
        next_start.get_settings().await.get("theme"),
        Some(&json!("light"))
    );
    assert!(next_start.storage_warnings().is_empty());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn a_copy_of_the_wrong_bytes_under_the_copy_name_is_not_enough_to_save_over() {
    let root = std::env::temp_dir().join(format!("ftpeach-storage-copy-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("settings.json");
    std::fs::write(&path, b"broken").unwrap();
    let store = Store::new_at(root.clone());
    let _ = store.get_settings().await;
    let copy = std::fs::read_dir(&root)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .find(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("settings.corrupt-")
        })
        .unwrap()
        .path();
    // Something else under that name: the next start writes the copy again.
    std::fs::write(&copy, b"other").unwrap();
    let next_start = Store::new_at(root.clone());
    let _ = next_start.get_settings().await;
    assert_eq!(std::fs::read(&copy).unwrap(), b"broken");
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn bookmarks_and_tabs_with_no_backup_are_saved_over_once_copied() {
    let root =
        std::env::temp_dir().join(format!("ftpeach-storage-others-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("sites.json"), b"{broken").unwrap();
    std::fs::write(root.join("tabs.json"), b"{broken").unwrap();
    let store = Store::new_at(root.clone());
    assert!(store.list_sites().await.unwrap().is_empty());
    let _ = store.get_tabs().await;

    let mut site = JsonMap::new();
    site.insert("name".into(), json!("Kept"));
    site.insert("protocol".into(), json!("ftp"));
    site.insert("host".into(), json!("kept.test"));
    store.save_site(site).await.unwrap();
    store.clear_tabs().await.unwrap();

    for stem in ["sites", "tabs"] {
        let copies = std::fs::read_dir(&root)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                name.starts_with(&format!("{stem}.corrupt-"))
                    && std::fs::read(entry.path()).unwrap() == b"{broken"
            })
            .count();
        assert_eq!(copies, 1, "{stem}");
    }
    let next_start = Store::new_at(root.clone());
    let sites = next_start.list_sites().await.unwrap();
    assert_eq!(sites[0].get("name"), Some(&json!("Kept")));
    assert_eq!(next_start.get_tabs().await["tabs"], json!([]));
    assert!(next_start.storage_warnings().is_empty());
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn generated_stores_round_trip_their_envelope_and_a_newer_schema_stays_refused() {
    let example = json!({"schemaVersion": 1, "data": {"theme": "dark", "sites": [{"id": "a"}]}});
    let keys = ["schemaVersion", "data", "theme"];
    for value in crate::test_inputs::variants(&example, &keys, 0x5704_e000, 2_000) {
        for name in [
            "sites.json",
            "settings.json",
            "known_hosts.json",
            "tabs.json",
            "local-paths.json",
        ] {
            let path = std::path::Path::new(name);
            let encoded = encode_versioned_store(path, value.clone());
            assert_eq!(
                decode_versioned_store(path, encoded).unwrap(),
                value,
                "{name}"
            );
            let read = decode_versioned_store(path, value.clone());
            if let Some(version) = value.get("schemaVersion").and_then(Value::as_u64)
                && version > 1
            {
                assert_eq!(
                    crate::ipc::CommandError::from_anyhow(&read.unwrap_err()).code,
                    crate::ipc::ErrorCode::StoreNewer,
                    "{value}"
                );
            }
        }
    }
}

#[cfg(not(windows))]
#[test]
fn outside_windows_the_store_uses_the_active_tauri_identifier() {
    assert_eq!(
        Store::new().unwrap().data_dir(),
        dirs::data_dir()
            .unwrap()
            .join(crate::app_config::identifier())
    );
}

#[cfg(windows)]
async fn store_with_theme(prefix: &str, theme: &str) -> (PathBuf, Store, PathBuf) {
    let root = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(root.clone());
    store
        .set_settings(JsonMap::from_iter([("theme".into(), json!(theme))]))
        .await
        .unwrap();
    let settings_path = root.join("settings.json");
    (root, store, settings_path)
}

#[cfg(windows)]
fn lock_exclusively(path: &std::path::Path) -> std::fs::File {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(0)
        .open(path)
        .unwrap()
}

#[cfg(windows)]
fn hold_brief_lock(path: &std::path::Path) -> tokio::task::JoinHandle<()> {
    let lock = lock_exclusively(path);
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        drop(lock);
    })
}

#[cfg(windows)]
async fn assert_saves_theme_cleanly(store: &Store, theme: &str) {
    store
        .set_settings(JsonMap::from_iter([("theme".into(), json!(theme))]))
        .await
        .unwrap();
    assert_eq!(store.get_settings().await.get("theme"), Some(&json!(theme)));
    assert!(store.storage_warnings().is_empty());
}

#[cfg(windows)]
#[tokio::test]
async fn transient_sharing_violation_retries_read_and_write() {
    let (root, store, settings_path) = store_with_theme("ftpeach-sharing-retry", "dark").await;

    let releaser = hold_brief_lock(&settings_path);
    let loaded = store.get_settings().await;
    releaser.await.unwrap();
    assert_eq!(loaded.get("theme"), Some(&json!("dark")));
    assert!(store.storage_warnings().is_empty());

    let releaser = hold_brief_lock(&settings_path);
    assert_saves_theme_cleanly(&store, "light").await;
    releaser.await.unwrap();

    let _ = tokio::fs::remove_dir_all(root).await;
}

#[cfg(windows)]
#[tokio::test]
async fn persistent_sharing_violation_does_not_mark_store_unreadable() {
    let (root, store, settings_path) = store_with_theme("ftpeach-sharing-persist", "dark").await;
    let lock = lock_exclusively(&settings_path);

    let _fallback = store.get_settings().await;
    assert!(store.storage_warnings().is_empty());

    let error = store
        .set_settings(JsonMap::from_iter([("theme".into(), json!("light"))]))
        .await
        .unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&error).code,
        crate::ipc::ErrorCode::FileInUse
    );

    drop(lock);
    assert_eq!(
        store.get_settings().await.get("theme"),
        Some(&json!("dark"))
    );
    assert_saves_theme_cleanly(&store, "light").await;

    let _ = tokio::fs::remove_dir_all(root).await;
}

#[tokio::test]
async fn locked_vault_deletes_bookmark_without_secrets_and_refuses_one_with_secrets() {
    let root = std::env::temp_dir().join(format!("ftpeach-delete-locked-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(root.clone());
    let vault = Vault::new(root.join("vault"));
    vault.setup("correct horse battery staple").await.unwrap();

    let plain_site = store
        .save_site_with_vault(
            serde_json::from_value(json!({
                "name": "NoSecret",
                "protocol": "ftp",
                "host": "plain.test"
            }))
            .unwrap(),
            None,
            &vault,
        )
        .await
        .unwrap()
        .id;
    let pw_site = store
        .save_site_with_vault(
            serde_json::from_value(json!({
                "name": "WithPassword",
                "protocol": "ftp",
                "host": "pw.test",
                "password": "s3cret-password"
            }))
            .unwrap(),
            None,
            &vault,
        )
        .await
        .unwrap()
        .id;
    let key_site = store
        .save_site_with_vault(
            serde_json::from_value(json!({
                "name": "WithKeyPass",
                "protocol": "sftp",
                "host": "key.test",
                "useKeyAuth": true,
                "keyPath": "/id_ed25519",
                "keyPassphrase": "key-passphrase"
            }))
            .unwrap(),
            None,
            &vault,
        )
        .await
        .unwrap()
        .id;

    vault.lock().await;

    // A bookmark without saved secrets can be deleted without unlocking the vault.
    store
        .delete_site_with_vault(plain_site.clone(), &vault)
        .await
        .unwrap();

    // Bookmarks with saved secrets still require the vault to be unlocked.
    for protected_id in [&pw_site, &key_site] {
        let error = store
            .delete_site_with_vault(protected_id.clone(), &vault)
            .await
            .unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            crate::ipc::ErrorCode::VaultLocked
        );
    }

    let remaining: Vec<String> = store
        .list_sites()
        .await
        .unwrap()
        .into_iter()
        .filter_map(|site| site.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect();
    assert!(!remaining.contains(&plain_site));
    assert!(remaining.contains(&pw_site));
    assert!(remaining.contains(&key_site));

    // Unlocking still finds the intact secrets.
    vault.unlock("correct horse battery staple").await.unwrap();
    assert_eq!(
        vault
            .get_secret(&pw_site, "password")
            .await
            .unwrap()
            .as_deref()
            .map(Vec::as_slice),
        Some(b"s3cret-password".as_slice())
    );
    assert_eq!(
        vault
            .get_secret(&key_site, "keyPassphrase")
            .await
            .unwrap()
            .as_deref()
            .map(Vec::as_slice),
        Some(b"key-passphrase".as_slice())
    );

    let _ = tokio::fs::remove_dir_all(root).await;
}

#[cfg(windows)]
#[tokio::test]
async fn sharing_violation_past_read_retry_window_refuses_save_and_delete_without_data_loss() {
    let root = std::env::temp_dir().join(format!("ftpeach-sharing-rmw-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(root.clone());
    let first = store
        .save_site(
            serde_json::from_value(json!({
                "name": "Existing",
                "protocol": "ftp",
                "host": "existing.test"
            }))
            .unwrap(),
        )
        .await
        .unwrap()
        .id;
    let sites_path = root.join("sites.json");

    // Hold the lock longer than read_with_retry (~775 ms) so a read-modify-write
    // save cannot fall back to an empty list and overwrite existing bookmarks.
    let lock = lock_exclusively(&sites_path);
    let releaser = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(950)).await;
        drop(lock);
    });
    let save_err = store
        .save_site(
            serde_json::from_value(json!({
                "name": "Second",
                "protocol": "ftp",
                "host": "second.test"
            }))
            .unwrap(),
        )
        .await
        .err()
        .unwrap();
    releaser.await.unwrap();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&save_err).code,
        crate::ipc::ErrorCode::FileInUse
    );

    // Deleting while continuously locked must report FileInUse, not silent Ok(()).
    let lock = lock_exclusively(&sites_path);
    let delete_err = store.delete_site(&first).await.unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&delete_err).code,
        crate::ipc::ErrorCode::FileInUse
    );
    drop(lock);

    // Original bookmark survived both locked mutations intact.
    let sites = store.list_sites().await.unwrap();
    assert_eq!(sites.len(), 1);
    assert_eq!(sites[0].get("id"), Some(&json!(first)));

    let _ = tokio::fs::remove_dir_all(root).await;
}

async fn store_with_timeouts(prefix: &str, values: &[u64]) -> (PathBuf, Store) {
    let root = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(root.clone());
    for &ms in values {
        store
            .set_settings(JsonMap::from_iter([("connectTimeout".into(), json!(ms))]))
            .await
            .unwrap();
    }
    (root, store)
}

fn read_backup_timeout(root: &Path) -> Option<Value> {
    let backup_path = root.join("settings.last-good.bak");
    let raw = std::fs::read_to_string(&backup_path).unwrap();
    stored_payload::<JsonMap>(&raw, &backup_path)
        .get("connectTimeout")
        .cloned()
}

#[tokio::test]
async fn write_json_fault_injection_matrix_preserves_version_and_cleans_tmp() {
    use super::storage::fault_injection::{self, TargetKind, WriteStage};
    use crate::ipc::{CommandError, ErrorCode};
    use std::io;

    let (root, store) = store_with_timeouts("ftpeach-fault-matrix", &[1000, 2000]).await;
    let live_path = root.join("settings.json");
    let live_v2 = std::fs::read(&live_path).unwrap();

    let full_disk = || io::Error::new(io::ErrorKind::StorageFull, "no space left on device");
    let denied = || io::Error::new(io::ErrorKind::PermissionDenied, "access denied");
    let io_fail = || io::Error::other("simulated disk I/O error");

    type FaultCase = (WriteStage, fn() -> io::Error, ErrorCode, u64);
    let cases: &[FaultCase] = &[
        (WriteStage::Create, full_disk, ErrorCode::StorageFull, 1000),
        (
            WriteStage::Create,
            denied,
            ErrorCode::StoreNotWritable,
            1000,
        ),
        (WriteStage::Write, full_disk, ErrorCode::StorageFull, 1000),
        (WriteStage::Write, io_fail, ErrorCode::Internal, 1000),
        (WriteStage::Sync, full_disk, ErrorCode::StorageFull, 1000),
        (WriteStage::Rename, full_disk, ErrorCode::StorageFull, 2000),
        (
            WriteStage::Rename,
            denied,
            ErrorCode::StoreNotWritable,
            2000,
        ),
    ];

    for &(stage, make_error, expected_code, expected_backup_timeout) in cases {
        let guard = fault_injection::arm(&root, stage, TargetKind::Main, None, make_error);
        let error = store
            .set_settings(JsonMap::from_iter([("connectTimeout".into(), json!(3000))]))
            .await
            .unwrap_err();
        drop(guard);

        assert_eq!(
            CommandError::from_anyhow(&error).code,
            expected_code,
            "stage={stage:?}: {error:#}"
        );
        assert_eq!(tmp_leftovers(&root), 0, "stage={stage:?} leaked tmp file");
        assert_eq!(
            std::fs::read(&live_path).unwrap(),
            live_v2,
            "stage={stage:?} altered live settings.json"
        );
        assert_eq!(
            store.get_settings().await.get("connectTimeout"),
            Some(&json!(2000))
        );
        assert_eq!(
            read_backup_timeout(&root),
            Some(json!(expected_backup_timeout)),
            "stage={stage:?} corrupted backup"
        );
        assert!(
            store.storage_warnings().is_empty(),
            "stage={stage:?} set unexpected warning: {:?}",
            store.storage_warnings()
        );
    }

    // Recovery after fault clears: next save commits cleanly.
    store
        .set_settings(JsonMap::from_iter([("connectTimeout".into(), json!(3000))]))
        .await
        .unwrap();
    assert_eq!(
        store.get_settings().await.get("connectTimeout"),
        Some(&json!(3000))
    );
    assert_eq!(tmp_leftovers(&root), 0);
    let _ = tokio::fs::remove_dir_all(root).await;
}

#[tokio::test]
async fn backup_stage_storage_full_still_commits_live_store_and_warns() {
    use super::storage::fault_injection::{self, TargetKind, WriteStage};
    use std::io;

    let full_disk = || io::Error::new(io::ErrorKind::StorageFull, "no space left on device");
    for stage in [WriteStage::Sync, WriteStage::Rename] {
        let (root, store) = store_with_timeouts("ftpeach-backup-fault", &[1000, 2000]).await;

        let guard = fault_injection::arm(&root, stage, TargetKind::Backup, None, full_disk);
        store
            .set_settings(JsonMap::from_iter([("connectTimeout".into(), json!(3000))]))
            .await
            .unwrap();
        drop(guard);

        assert_eq!(
            store.get_settings().await.get("connectTimeout"),
            Some(&json!(3000))
        );
        assert_eq!(tmp_leftovers(&root), 0);
        assert_eq!(read_backup_timeout(&root), Some(json!(1000)));
        assert_eq!(
            store.storage_warnings(),
            vec![StorageWarning {
                file: "settings.json".into(),
                code: StorageIssue::BackupNotUpdated,
            }]
        );
        let _ = tokio::fs::remove_dir_all(root).await;
    }
}

#[cfg(windows)]
#[tokio::test]
async fn rename_sharing_violation_retries_transient_and_preserves_file_when_locked() {
    use super::storage::fault_injection::{self, TargetKind, WriteStage};
    use crate::ipc::{CommandError, ErrorCode};
    use std::os::windows::fs::OpenOptionsExt;

    let (root, store, settings_path) = store_with_theme("ftpeach-rename-sharing", "dark").await;

    // Transient ERROR_SHARING_VIOLATION (32) during rename succeeds on retry.
    let guard = fault_injection::arm(&root, WriteStage::Rename, TargetKind::Main, Some(2), || {
        std::io::Error::from_raw_os_error(32)
    });
    assert_saves_theme_cleanly(&store, "light").await;
    drop(guard);
    assert_eq!(tmp_leftovers(&root), 0);

    // Transient ERROR_ACCESS_DENIED (5 / PermissionDenied) during rename also retries.
    let guard = fault_injection::arm(&root, WriteStage::Rename, TargetKind::Main, Some(2), || {
        std::io::Error::from_raw_os_error(5)
    });
    assert_saves_theme_cleanly(&store, "dark").await;
    drop(guard);
    assert_eq!(tmp_leftovers(&root), 0);

    // Brief real Windows FILE_SHARE_READ lock (e.g. AV scanner) is waited out.
    let brief_lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&settings_path)
        .unwrap();
    let releaser = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        drop(brief_lock);
    });
    assert_saves_theme_cleanly(&store, "light").await;
    releaser.await.unwrap();
    assert_eq!(tmp_leftovers(&root), 0);

    // Persistent real Windows FILE_SHARE_READ lock lets reads pass but blocks atomic replace.
    let before = std::fs::read(&settings_path).unwrap();
    let deny_replace = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&settings_path)
        .unwrap();
    let error = store
        .set_settings(JsonMap::from_iter([("theme".into(), json!("system"))]))
        .await
        .unwrap_err();
    drop(deny_replace);

    assert_eq!(CommandError::from_anyhow(&error).code, ErrorCode::FileInUse);
    assert_eq!(tmp_leftovers(&root), 0);
    assert_eq!(std::fs::read(&settings_path).unwrap(), before);
    assert!(store.storage_warnings().is_empty());

    assert_saves_theme_cleanly(&store, "light").await;
    let _ = tokio::fs::remove_dir_all(root).await;
}

#[tokio::test]
async fn concurrent_replace_never_exposes_partial_json() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct SetOnDrop(Arc<AtomicBool>);
    impl Drop for SetOnDrop {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
        }
    }

    let (root, store) = store_with_timeouts("ftpeach-atomic-replace", &[1000]).await;
    let reader_path = root.join("settings.json");
    let done = Arc::new(AtomicBool::new(false));
    let stop_reader = SetOnDrop(Arc::clone(&done));
    let reader_done = Arc::clone(&done);
    let reader = tokio::task::spawn_blocking(move || {
        let mut observed = 0usize;
        let mut highest = 1000u64;
        while !reader_done.load(Ordering::Acquire) || observed == 0 {
            match std::fs::read_to_string(&reader_path) {
                Ok(raw) => {
                    let payload: JsonMap = stored_payload(&raw, &reader_path);
                    let timeout = payload
                        .get("connectTimeout")
                        .and_then(Value::as_u64)
                        .expect("connectTimeout must always be present");
                    assert!(
                        timeout >= highest,
                        "atomic replace moved backwards: saw {timeout} after {highest}"
                    );
                    highest = timeout;
                    observed += 1;
                }
                Err(error)
                    if cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32 | 33)) =>
                {
                    std::thread::yield_now();
                }
                Err(error) => panic!("unexpected read error during atomic replace: {error}"),
            }
        }
        observed
    });

    for version in 1..=20u64 {
        store
            .set_settings(JsonMap::from_iter([(
                "connectTimeout".into(),
                json!(1000 + version),
            )]))
            .await
            .unwrap();
    }
    drop(stop_reader);
    let observed = reader.await.unwrap();
    assert!(observed > 0);
    assert_eq!(
        store.get_settings().await.get("connectTimeout"),
        Some(&json!(1020))
    );
    assert!(store.storage_warnings().is_empty());
    assert_eq!(tmp_leftovers(&root), 0);
    let _ = tokio::fs::remove_dir_all(root).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_reads_of_a_corrupt_store_keep_one_copy_and_stay_writable() {
    let root = std::env::temp_dir().join(format!(
        "ftpeach-concurrent-corrupt-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let broken: &[u8] = b"{ not json";
    std::fs::write(root.join("settings.json"), broken).unwrap();
    let other_pid = std::process::id().wrapping_add(1);
    let stale_tmp = root.join(format!(
        "settings.corrupt-0123456789abcdef.{other_pid}.0.tmp"
    ));
    std::fs::write(&stale_tmp, b"partial").unwrap();

    // Exercise both shared-handle serialization (`corrupt_archive_lock`) and
    // independent handles racing with unique temp filenames (`CORRUPT_TMP_SEQ`).
    let shared = Store::new_at(root.clone());
    let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(12));
    let mut handles = Vec::new();
    for index in 0..12 {
        let store = if index < 8 {
            shared.clone()
        } else {
            Store::new_at(root.clone())
        };
        let barrier = std::sync::Arc::clone(&barrier);
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            let _ = store.get_settings().await;
            store.storage_warnings()
        }));
    }
    for handle in handles {
        assert_eq!(
            handle.await.unwrap(),
            [crate::store::StorageWarning {
                file: "settings.json".into(),
                code: crate::store::StorageIssue::Replaced,
            }]
        );
    }

    let copies = corrupt_copies(&root, "settings");
    assert_eq!(copies.len(), 1);
    assert_eq!(std::fs::read(&copies[0]).unwrap(), broken);

    shared
        .set_settings(JsonMap::from_iter([("theme".into(), json!("light"))]))
        .await
        .unwrap();
    shared.scrub_secret_backups().await;
    assert!(!stale_tmp.exists());
    assert_eq!(tmp_leftovers(&root), 0);
    let _ = tokio::fs::remove_dir_all(root).await;
}

#[tokio::test]
async fn storage_split_flag_is_per_store_instance_and_rmw_preserves_backup_and_refusals() {
    use std::sync::atomic::Ordering;
    let dir_a = std::env::temp_dir().join(format!("ftpeach-split-a-{}", uuid::Uuid::new_v4()));
    let dir_b = std::env::temp_dir().join(format!("ftpeach-split-b-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir_a).unwrap();
    std::fs::create_dir_all(&dir_b).unwrap();

    // Put a legacy local bookmark inside dir_b's sites.json.
    std::fs::write(
        dir_b.join("sites.json"),
        serde_json::to_string(&json!([
            {"id": "loc1", "kind": "local", "name": "Work", "localPath": "C:\\work"}
        ]))
        .unwrap(),
    )
    .unwrap();

    let store_a = Store::new_at(dir_a.clone());
    let store_b = Store::new_at(dir_b.clone());
    store_a.ensure_storage_split().await.unwrap();
    assert!(store_a.storage_split_checked.load(Ordering::Acquire));
    assert!(
        !store_b.storage_split_checked.load(Ordering::Acquire),
        "flag must be scoped per Store instance, not process-global"
    );

    // store_b must still split its legacy sites.json into local-paths.json.
    store_b.ensure_storage_split().await.unwrap();
    assert!(store_b.storage_split_checked.load(Ordering::Acquire));
    assert!(dir_b.join("local-paths.json").exists());

    // Normal read-modify-write via set_settings must produce .last-good.bak with previous value.
    store_a
        .set_settings(JsonMap::from_iter([("theme".into(), json!("dark"))]))
        .await
        .unwrap();
    store_a
        .set_settings(JsonMap::from_iter([("theme".into(), json!("light"))]))
        .await
        .unwrap();
    let backup: Value = serde_json::from_str(
        &std::fs::read_to_string(dir_a.join("settings.last-good.bak")).unwrap(),
    )
    .unwrap();
    assert_eq!(backup["data"]["theme"], json!("dark"));

    // A newer schema on disk must still refuse set_settings without overwriting.
    let newer_dir =
        std::env::temp_dir().join(format!("ftpeach-newer-rmw-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&newer_dir).unwrap();
    let newer_body = r#"{"schemaVersion":999,"data":{"theme":"dark"}}"#;
    std::fs::write(newer_dir.join("settings.json"), newer_body).unwrap();
    let newer_store = Store::new_at(newer_dir.clone());
    let err = newer_store
        .set_settings(JsonMap::from_iter([("theme".into(), json!("light"))]))
        .await
        .unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&err).code,
        crate::ipc::ErrorCode::StoreNewer
    );
    assert_eq!(
        std::fs::read_to_string(newer_dir.join("settings.json")).unwrap(),
        newer_body
    );

    let _ = std::fs::remove_dir_all(dir_a);
    let _ = std::fs::remove_dir_all(dir_b);
    let _ = std::fs::remove_dir_all(newer_dir);
}

#[tokio::test]
async fn vault_migration_keeps_unreadable_secrets_incomplete_and_refuses_empty_passwords() {
    let root =
        std::env::temp_dir().join(format!("ftpeach-unreadable-mig-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let store = Store::new_at(root.clone());
    let vault = Vault::new(root.clone());
    vault.setup("correct horse battery staple").await.unwrap();
    let unreadable = base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        b"not valid ciphertext",
    );
    store
        .write_json(
            &root.join("sites.json"),
            &json!([{
                "id": "s1",
                "name": "s1",
                "protocol": "sftp",
                "host": "example.test",
                "enc": unreadable,
            }]),
        )
        .await
        .unwrap();
    store
        .write_json(
            &root.join("settings.json"),
            &json!({
                "proxyEnabled": true,
                "proxyType": "http",
                "proxyHost": "proxy.test",
                "proxyPort": 8080,
                "proxyUsername": "alice",
                "proxyPasswordEnc": unreadable,
            }),
        )
        .await
        .unwrap();

    store.migrate_secrets_to_vault(&vault).await.unwrap();
    let migration: JsonMap = store
        .read_json(&root.join("vault-migration.json"), JsonMap::new())
        .await;
    assert_ne!(
        migration.get("status").and_then(Value::as_str),
        Some("complete"),
        "migration must not be marked complete while undecryptable legacy fields remain"
    );

    let site_err = store.saved_server("s1", &vault).await.err().unwrap();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&site_err).code,
        crate::ipc::ErrorCode::SavedSecretUnreadable,
    );

    let proxy_err = store
        .connection_defaults(
            &vault,
            WindowConnectionSettings {
                timeout_ms: 0,
                active_mode: false,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&proxy_err).code,
        crate::ipc::ErrorCode::SavedSecretUnreadable,
    );

    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn vault_migration_marks_complete_when_no_legacy_secrets_exist() {
    let root = std::env::temp_dir().join(format!("ftpeach-empty-mig-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let store = Store::new_at(root.clone());
    let vault = Vault::new(root.clone());
    vault.setup("correct horse battery staple").await.unwrap();

    store.migrate_secrets_to_vault(&vault).await.unwrap();
    let migration: JsonMap = store
        .read_json(&root.join("vault-migration.json"), JsonMap::new())
        .await;
    assert_eq!(
        migration.get("status").and_then(Value::as_str),
        Some("complete"),
    );

    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn vault_save_preserves_unreadable_legacy_secret_without_false_has_password() {
    use base64::Engine;

    let root = std::env::temp_dir().join(format!("ftpeach-legacy-edit-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let store = Store::new_at(root.clone());
    let vault = Vault::new(root.clone());
    vault.setup("correct horse battery staple").await.unwrap();

    let unreadable = base64::engine::general_purpose::STANDARD.encode(b"not-a-valid-dpapi-blob");
    store
        .write_json(
            &root.join("sites.json"),
            &json!([{
                "id": "s1",
                "name": "Legacy",
                "protocol": "sftp",
                "host": "legacy.example.test",
                "port": 22,
                "user": "alice",
                "enc": unreadable,
            }]),
        )
        .await
        .unwrap();

    // Editing metadata without touching the password must keep the legacy `enc`
    // intact and must not claim the password is stored in the vault.
    store
        .save_site_with_vault(
            serde_json::from_value(json!({
                "id": "s1",
                "name": "Legacy Renamed",
                "protocol": "sftp",
                "host": "legacy.example.test",
                "port": 22,
                "user": "alice",
                "password": "",
            }))
            .unwrap(),
            None,
            &vault,
        )
        .await
        .unwrap();

    let raw: Vec<JsonMap> = store.read_json(&root.join("sites.json"), Vec::new()).await;
    assert_eq!(
        raw[0].get("enc").and_then(Value::as_str),
        Some(unreadable.as_str())
    );
    assert_eq!(raw[0].get("hasPassword"), Some(&json!(false)));
    let err = store.saved_server("s1", &vault).await.err().unwrap();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&err).code,
        crate::ipc::ErrorCode::SavedSecretUnreadable
    );

    // Explicitly removing the password clears the legacy `enc` so connecting
    // no longer reports an unreadable secret.
    store
        .save_site_with_vault(
            serde_json::from_value(json!({
                "id": "s1",
                "name": "Legacy Renamed",
                "protocol": "sftp",
                "host": "legacy.example.test",
                "port": 22,
                "user": "alice",
                "password": "",
                "removePassword": true,
            }))
            .unwrap(),
            None,
            &vault,
        )
        .await
        .unwrap();
    let raw: Vec<JsonMap> = store.read_json(&root.join("sites.json"), Vec::new()).await;
    assert!(raw[0].get("enc").is_none());
    let (_, creds) = store.saved_server("s1", &vault).await.unwrap();
    assert!(creds.password.is_empty());

    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn dpapi_save_ignores_client_supplied_has_password_flags() {
    let root = std::env::temp_dir().join(format!("ftpeach-dpapi-flags-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let store = Store::new_at(root.clone());

    let saved = store
        .save_site(
            serde_json::from_value(json!({
                "name": "Server",
                "protocol": "sftp",
                "host": "srv.example.test",
                "port": 22,
                "user": "alice",
                "password": "secret",
            }))
            .unwrap(),
        )
        .await
        .unwrap();

    store
        .save_site(
            serde_json::from_value(json!({
                "id": saved.id,
                "name": "Server",
                "protocol": "sftp",
                "host": "srv.example.test",
                "port": 22,
                "user": "alice",
                "password": "",
                "removePassword": true,
                "hasPassword": true,
                "hasKeyPassphrase": true,
            }))
            .unwrap(),
        )
        .await
        .unwrap();

    let raw: Vec<JsonMap> = store.read_json(&root.join("sites.json"), Vec::new()).await;
    assert!(raw[0].get("enc").is_none());
    assert!(raw[0].get("hasPassword").is_none());
    assert!(raw[0].get("hasKeyPassphrase").is_none());

    let listed = store.list_sites().await.unwrap();
    assert_eq!(listed[0].get("hasPassword"), Some(&json!(false)));

    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn vault_migration_write_failure_does_not_overwrite_sites_with_stale_backup() {
    use super::storage::fault_injection::{self, TargetKind, WriteStage};

    let root = std::env::temp_dir().join(format!("ftpeach-stale-bak-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let store = Store::new_at(root.clone());
    let vault = Vault::new(root.clone());
    vault.setup("correct horse battery staple").await.unwrap();

    // Seed a stale pre-stronghold backup from an earlier run.
    store
        .write_json(
            &root.join("sites.pre-stronghold.bak"),
            &json!([{
                "id": "stale",
                "name": "Stale Only",
                "protocol": "ftp",
                "host": "old.example.test",
                "port": 21,
            }]),
        )
        .await
        .unwrap();

    // Live sites.json has a newer bookmark plus a migratable DPAPI bookmark.
    store
        .save_site(
            serde_json::from_value(json!({
                "id": "fresh",
                "name": "Fresh Bookmark",
                "protocol": "sftp",
                "host": "new.example.test",
                "port": 22,
                "user": "bob",
                "password": "secret",
            }))
            .unwrap(),
        )
        .await
        .unwrap();

    // Fail only the first write to sites.json (leaving any hypothetical second
    // rollback write free to succeed) so a regression that restores the stale
    // backup would overwrite `fresh`.
    let sites_path = root.join("sites.json");
    let guard = fault_injection::arm_for_file(
        &root,
        Some("sites."),
        WriteStage::Create,
        TargetKind::Main,
        Some(1),
        || std::io::Error::new(std::io::ErrorKind::StorageFull, "disk full"),
    );
    let err = store.migrate_secrets_to_vault(&vault).await.unwrap_err();
    drop(guard);
    assert!(err.to_string().contains("committing Stronghold migration"));

    let raw: Vec<JsonMap> = store.read_json(&sites_path, Vec::new()).await;
    assert!(
        raw.iter()
            .any(|site| site.get("id").and_then(Value::as_str) == Some("fresh")),
        "failed migration write must not overwrite live sites.json with stale backup"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[cfg(windows)]
#[tokio::test]
async fn sharing_violation_on_local_paths_fails_list_but_allows_server_save() {
    let root = std::env::temp_dir().join(format!("ftpeach-sites-lock-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let store = Store::new_at(root.clone());
    let vault = Vault::new(root.clone());
    vault.setup("correct horse battery staple").await.unwrap();

    let server = store
        .save_site_with_vault(
            serde_json::from_value(json!({
                "name": "Server",
                "protocol": "sftp",
                "host": "srv.example.test",
                "port": 22,
                "user": "alice",
                "password": "secret",
            }))
            .unwrap(),
            None,
            &vault,
        )
        .await
        .unwrap();
    store
        .save_site(
            serde_json::from_value(json!({
                "kind": "local",
                "name": "Docs",
                "localPath": root.to_string_lossy(),
            }))
            .unwrap(),
        )
        .await
        .unwrap();

    // Locking local-paths.json must fail list_sites (instead of silently dropping
    // local paths) while still allowing server bookmark saves in sites.json.
    let local_lock = lock_exclusively(&root.join("local-paths.json"));
    let list_err = store.list_sites().await.unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&list_err).code,
        crate::ipc::ErrorCode::FileInUse
    );
    store
        .save_site_with_vault(
            serde_json::from_value(json!({
                "id": server.id,
                "name": "Server Updated",
                "protocol": "sftp",
                "host": "srv.example.test",
                "port": 22,
                "user": "alice",
                "password": "",
            }))
            .unwrap(),
            None,
            &vault,
        )
        .await
        .unwrap();
    // Deleting a server bookmark must also succeed while local-paths.json is locked.
    let temp_server = store
        .save_site_with_vault(
            serde_json::from_value(json!({
                "name": "Temp Server",
                "protocol": "ftp",
                "host": "tmp.example.test",
                "port": 21,
            }))
            .unwrap(),
            None,
            &vault,
        )
        .await
        .unwrap();
    store
        .delete_site_with_vault(temp_server.id, &vault)
        .await
        .unwrap();
    drop(local_lock);

    // Locking sites.json must fail save_site_with_vault with FileInUse instead
    // of falling back to an empty list.
    let sites_lock = lock_exclusively(&root.join("sites.json"));
    let save_err = store
        .save_site_with_vault(
            serde_json::from_value(json!({
                "id": server.id,
                "name": "Server Blocked",
                "protocol": "sftp",
                "host": "srv.example.test",
                "port": 22,
                "user": "alice",
                "password": "",
            }))
            .unwrap(),
            None,
            &vault,
        )
        .await
        .err()
        .expect("locked sites.json must fail save_site_with_vault");
    drop(sites_lock);
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&save_err).code,
        crate::ipc::ErrorCode::FileInUse
    );

    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn save_site_rejects_relative_local_path_non_http_webdav_and_invalid_appearance_fields() {
    let root = std::env::temp_dir().join(format!("ftpeach-site-val-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let store = Store::new_at(root.clone());

    let too_long = "x".repeat(5000);
    let abs_path = root.to_string_lossy().into_owned();
    let invalid_cases = [
        json!({"kind": "local", "name": "Rel", "localPath": "relative/dir"}),
        json!({"kind": "local", "name": "BadIcon", "localPath": abs_path, "icon": 123}),
        json!({"kind": "local", "name": "LongColor", "localPath": abs_path, "color": too_long}),
        json!({"name": "BadDav", "protocol": "webdav", "webdavUrl": "ftp://dav.example.test/"}),
        json!({"name": "NoHostDav", "protocol": "webdav", "webdavUrl": "https://"}),
        json!({"name": "BadColor", "protocol": "ftp", "host": "ftp.example.test", "color": true}),
    ];
    for payload in invalid_cases {
        let err = store
            .save_site(serde_json::from_value(payload.clone()).unwrap())
            .await
            .err()
            .unwrap_or_else(|| panic!("expected rejection for {payload}"));
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&err).code,
            crate::ipc::ErrorCode::InvalidInput,
            "payload={payload}"
        );
    }

    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn save_site_and_folder_reject_cross_scope_id_reuse() {
    let root = std::env::temp_dir().join(format!("ftpeach-cross-scope-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let store = Store::new_at(root.clone());

    let server = store
        .save_site(
            serde_json::from_value(json!({
                "name": "Server",
                "protocol": "ftp",
                "host": "srv.example.test",
                "port": 21,
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let local_err = store
        .save_site(
            serde_json::from_value(json!({
                "id": server.id,
                "kind": "local",
                "name": "Local Hijack",
                "localPath": root.to_string_lossy(),
            }))
            .unwrap(),
        )
        .await
        .err()
        .unwrap();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&local_err).code,
        crate::ipc::ErrorCode::InvalidInput
    );

    let local_folder_id = store
        .save_folder(
            serde_json::from_value(json!({
                "name": "Projects",
                "managerScope": "localPaths",
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let folder_err = store
        .save_folder(
            serde_json::from_value(json!({
                "id": local_folder_id,
                "name": "Projects Renamed",
            }))
            .unwrap(),
        )
        .await
        .unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&folder_err).code,
        crate::ipc::ErrorCode::InvalidInput
    );

    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn encrypt_secret_failure_preserves_existing_legacy_plaintext_secret() {
    let root = std::env::temp_dir().join(format!("ftpeach-plain-keep-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let store = Store::new_at(root.clone());
    store
        .write_json(
            &root.join("sites.json"),
            &json!([{
                "id": "s1",
                "name": "Legacy Plain",
                "protocol": "ftp",
                "host": "ftp.example.test",
                "port": 21,
                "user": "alice",
                "plain": "old-plain-secret",
            }]),
        )
        .await
        .unwrap();

    let outcome = store
        .save_site_with_protector(
            serde_json::from_value(json!({
                "id": "s1",
                "name": "Legacy Plain",
                "protocol": "ftp",
                "host": "ftp.example.test",
                "port": 21,
                "user": "alice",
                "password": "new-password",
            }))
            .unwrap(),
            None,
            |_| Err(anyhow::anyhow!("DPAPI unavailable")),
        )
        .await
        .unwrap();
    assert!(outcome.secret_not_persisted);

    let raw: Vec<JsonMap> = store.read_json(&root.join("sites.json"), Vec::new()).await;
    assert_eq!(
        raw[0].get("plain").and_then(Value::as_str),
        Some("old-plain-secret")
    );

    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn delete_site_with_vault_is_idempotent_when_locked_and_rejects_folder_before_vault() {
    let root = std::env::temp_dir().join(format!("ftpeach-del-vault-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let store = Store::new_at(root.clone());
    let vault = Vault::new(root.clone());
    vault.setup("correct horse battery staple").await.unwrap();

    let folder_id = store
        .save_folder(serde_json::from_value(json!({ "name": "Work" })).unwrap())
        .await
        .unwrap();

    // Deleting a folder id via delete_site_with_vault returns InvalidInput.
    let folder_err = store
        .delete_site_with_vault(folder_id, &vault)
        .await
        .unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&folder_err).code,
        crate::ipc::ErrorCode::InvalidInput
    );

    // Deleting a non-existent id while the vault is locked succeeds idempotently.
    vault.lock().await;
    store
        .delete_site_with_vault("does-not-exist".into(), &vault)
        .await
        .unwrap();

    let _ = std::fs::remove_dir_all(root);
}
