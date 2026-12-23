use super::*;

#[test]
fn import_result_sites_added_is_camel_case() {
    let value = serde_json::to_value(ImportResult::Ok {
        ok: true,
        settings: None,
        sites_added: 3,
        sites_skipped: 0,
        secrets_saved: 0,
        flags_restored: 0,
        scope_mismatches: Vec::new(),
        unmatched: Vec::new(),
    })
    .unwrap();
    assert!(
        value.get("sitesAdded").is_some(),
        "expected sitesAdded, got {value}"
    );
    // A bookmarks-only import carries no settings; null here was rejected by
    // `isImportSettingsResult` and shown as an unexpected error.
    assert!(
        value.get("settings").is_none(),
        "expected no settings key, got {value}"
    );
}

#[test]
fn export_strips_plaintext_encrypted_and_legacy_secret_fields() {
    let settings = JsonMap::from_iter([
        ("theme".into(), serde_json::Value::String("dark".into())),
        (
            "proxyPasswordEnc".into(),
            serde_json::Value::String("ciphertext".into()),
        ),
        (
            "proxyPasswordPlain".into(),
            serde_json::Value::String("legacy-secret".into()),
        ),
    ]);
    let site = JsonMap::from_iter([
        ("name".into(), serde_json::Value::String("Example".into())),
        (
            "password".into(),
            serde_json::Value::String("password".into()),
        ),
        (
            "keyPassphrase".into(),
            serde_json::Value::String("passphrase".into()),
        ),
        ("enc".into(), serde_json::Value::String("ciphertext".into())),
        (
            "keyPlain".into(),
            serde_json::Value::String("legacy-passphrase".into()),
        ),
        ("hasPassword".into(), serde_json::Value::Bool(true)),
        ("hasKeyPassphrase".into(), serde_json::Value::Bool(true)),
    ]);

    let settings = strip_settings_secrets(settings);
    let site = strip_site_secrets(site);
    for key in ["proxyPasswordEnc", "proxyPasswordPlain", "proxyPassword"] {
        assert!(
            !settings.contains_key(key),
            "unexpected exported field {key}"
        );
    }
    for key in ["password", "keyPassphrase", "enc", "keyPlain"] {
        assert!(!site.contains_key(key), "unexpected exported field {key}");
    }
    assert_eq!(
        site.get("hasPassword"),
        Some(&serde_json::Value::Bool(false))
    );
    assert_eq!(
        site.get("hasKeyPassphrase"),
        Some(&serde_json::Value::Bool(false))
    );
}

#[test]
fn imported_site_cannot_inject_any_supported_secret_representation() {
    let site = JsonMap::from_iter([
        ("id".into(), serde_json::Value::String("source-id".into())),
        ("name".into(), serde_json::Value::String("Example".into())),
        ("plain".into(), serde_json::Value::String("legacy".into())),
        ("keyEnc".into(), serde_json::Value::String("cipher".into())),
        ("removePassword".into(), serde_json::Value::Bool(true)),
    ]);

    let mut imported = strip_site_secrets(site);
    imported.remove("id");

    assert_eq!(
        imported.get("name").and_then(serde_json::Value::as_str),
        Some("Example")
    );
    for key in ["id", "plain", "keyEnc", "removePassword"] {
        assert!(
            !imported.contains_key(key),
            "unexpected imported field {key}"
        );
    }
}

/// Imports `sites` without secrets, as a file without them does.
async fn import_sites(store: &Store, sites: Vec<serde_json::Value>) -> SitesImported {
    let vault = Vault::new(store.data_dir().join("no-vault"));
    let records: Vec<JsonMap> = sites
        .into_iter()
        .map(|site| site.as_object().unwrap().clone())
        .collect();
    match store.import_sites(&vault, &records, HashMap::new()).await {
        Ok((outcome, _kept)) => outcome,
        Err(failed) => panic!("{:#}", failed.error),
    }
}

#[tokio::test]
async fn bookmark_import_remaps_folders_and_strips_secrets() {
    let dir = std::env::temp_dir().join(format!("ftpeach-import-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let sites = vec![
        serde_json::json!({"id":"old-bookmark-folder","kind":"folder","name":"Imported"}),
        serde_json::json!({
            "id":"old-local-folder","kind":"folder","name":"Imported",
            "managerScope":"localPaths"
        }),
        serde_json::json!({
            "id":"old-site","kind":"site","name":"Server","protocol":"ftp",
            "host":"example.test","parentId":"old-bookmark-folder","password":"secret"
        }),
        serde_json::json!({
            "id":"old-local","kind":"local","name":"Work","localPath":"C:\\Work",
            "parentId":"old-local-folder"
        }),
    ];

    let outcome = import_sites(&store, sites).await;
    assert_eq!(outcome.added, 4);
    assert_eq!(outcome.skipped, 0);
    let imported = store.list_sites().await.unwrap();
    let bookmark_folder_id = imported
        .iter()
        .find(|entry| {
            entry["kind"] == "folder"
                && entry.get("managerScope").and_then(Value::as_str) != Some("localPaths")
        })
        .and_then(|entry| entry["id"].as_str())
        .unwrap();
    let local_folder_id = imported
        .iter()
        .find(|entry| entry.get("managerScope").and_then(Value::as_str) == Some("localPaths"))
        .and_then(|entry| entry["id"].as_str())
        .unwrap();
    let site = imported
        .iter()
        .find(|entry| entry["kind"] == "site")
        .unwrap();
    let local = imported
        .iter()
        .find(|entry| entry["kind"] == "local")
        .unwrap();
    assert_eq!(site["parentId"].as_str(), Some(bookmark_folder_id));
    assert_eq!(local["parentId"].as_str(), Some(local_folder_id));
    assert!(site.get("password").is_none());
    assert_ne!(site["id"].as_str(), Some("old-site"));
    assert_ne!(local["id"].as_str(), Some("old-local"));

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn legacy_folder_shared_across_both_kinds_falls_back_the_mismatched_child_to_root() {
    let dir = std::env::temp_dir().join(format!("ftpeach-import-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let sites = vec![
        serde_json::json!({"id":"old-folder","kind":"folder","name":"Mixed"}),
        serde_json::json!({
            "id":"old-site","kind":"site","name":"Server","protocol":"ftp",
            "host":"example.test","parentId":"old-folder"
        }),
        serde_json::json!({
            "id":"old-local","kind":"local","name":"Work","localPath":"C:\\Work",
            "parentId":"old-folder"
        }),
    ];

    let outcome = import_sites(&store, sites).await;
    assert_eq!(outcome.added, 3);
    assert_eq!(outcome.skipped, 0);
    let imported = store.list_sites().await.unwrap();
    let folder_id = imported
        .iter()
        .find(|entry| entry["kind"] == "folder")
        .and_then(|entry| entry["id"].as_str())
        .unwrap();
    let site = imported
        .iter()
        .find(|entry| entry["kind"] == "site")
        .unwrap();
    let local = imported
        .iter()
        .find(|entry| entry["kind"] == "local")
        .unwrap();
    assert_eq!(site["parentId"].as_str(), Some(folder_id));
    assert_eq!(local["parentId"], serde_json::Value::Null);

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn reimporting_the_same_bookmarks_skips_exact_duplicates() {
    let dir = std::env::temp_dir().join(format!("ftpeach-import-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let sites = || {
        vec![
            serde_json::json!({"id":"old-bookmark-folder","kind":"folder","name":"Imported"}),
            serde_json::json!({
                "id":"old-local-folder","kind":"folder","name":"Imported",
                "managerScope":"localPaths"
            }),
            serde_json::json!({
                "id":"old-site","kind":"site","name":"Server","protocol":"ftp",
                "host":"Example.test","port":21,"user":"me","parentId":"old-bookmark-folder"
            }),
            serde_json::json!({
                "id":"old-local","kind":"local","name":"Work","localPath":"C:\\Work",
                "parentId":"old-local-folder"
            }),
        ]
    };

    let first = import_sites(&store, sites()).await;
    assert_eq!((first.added, first.skipped), (4, 0));

    let existing = store.list_sites().await.unwrap();
    let second = import_sites(&store, sites()).await;
    assert_eq!((second.added, second.skipped), (0, 4));

    let after = store.list_sites().await.unwrap();
    assert_eq!(after.len(), existing.len(), "no new entries should appear");

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[test]
fn import_schema_rejects_unknown_secret_wrong_type_and_out_of_range_fields() {
    for patch in [
        serde_json::json!({"futureSetting": true}),
        serde_json::json!({"proxyPasswordEnc": "ciphertext"}),
        serde_json::json!({"concurrency": "many"}),
        serde_json::json!({"proxyPort": 70000}),
    ] {
        assert!(validate_import_settings(patch.as_object().unwrap()).is_err());
    }
    assert!(
        validate_import_settings(
            serde_json::json!({"concurrency": 128, "proxyPort": 65535})
                .as_object()
                .unwrap()
        )
        .is_ok()
    );

    let secret_site = serde_json::json!({"kind":"site", "name":"Server", "protocol":"ftp", "host":"example.test", "plain":"secret"});
    assert!(validate_import_site(secret_site.as_object().unwrap(), 0).is_err());
}

#[test]
fn exported_site_round_trips_through_import_validation() {
    let site = JsonMap::from_iter([
        ("kind".into(), serde_json::Value::String("site".into())),
        ("name".into(), serde_json::Value::String("Server".into())),
        ("protocol".into(), serde_json::Value::String("ftp".into())),
        (
            "host".into(),
            serde_json::Value::String("example.test".into()),
        ),
        (
            "password".into(),
            serde_json::Value::String("secret".into()),
        ),
        ("maxConnections".into(), serde_json::json!(4)),
        ("encoding".into(), serde_json::json!("windows-1251")),
    ]);
    let exported = strip_site_secrets(site);
    assert_eq!(validate_import_site(&exported, 0), Ok(()));

    let mut unknown = exported;
    unknown.insert("encoding".into(), serde_json::json!("klingon"));
    assert!(validate_import_site(&unknown, 0).is_err());
}

#[test]
fn an_empty_or_foreign_file_is_named_as_not_a_settings_file() {
    let empty = serde_json::from_str::<ImportDocument>("").err().unwrap();
    assert!(parse_failure_reason(&empty).contains("not a settings file exported by FTPeach"));
    let foreign = serde_json::from_str::<ImportDocument>(r#"{"name":"x"}"#)
        .err()
        .unwrap();
    assert!(parse_failure_reason(&foreign).contains("unknown field `name`"));
}

fn options() -> ImportSettingsOptions {
    ImportSettingsOptions {
        include_settings: true,
        include_bookmarks: true,
        include_local_paths: true,
    }
}

fn document(value: serde_json::Value) -> ImportDocument {
    serde_json::from_value(value).unwrap()
}

fn site(id: &str, host: &str) -> serde_json::Value {
    serde_json::json!({"id": id, "kind": "site", "name": id, "protocol": "ftp", "host": host})
}

async fn sealed_for(sites: &[serde_json::Value], password: &str) -> serde_json::Value {
    let entries: Vec<SealEntry> = sites
        .iter()
        .map(|site| SealEntry {
            id: site["id"].as_str().unwrap(),
            scope: site_scope(site.as_object().unwrap()),
            password: Some("server password"),
            key_passphrase: None,
        })
        .collect();
    serde_json::to_value(export_secrets::seal(password, &entries).await.unwrap()).unwrap()
}

/// The fixture is a Windows DPAPI profile exported through `seal_secrets`.
/// Re-record on Windows with FTPEACH_RECORD_WINDOWS_EXPORT=1.
#[tokio::test]
async fn a_windows_export_imports_passwords_into_the_destination_protection() {
    use base64::Engine;
    let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../test/fixtures/settings-transfer/windows-secrets.json");
    let root = std::env::temp_dir().join(format!("ftpeach-cross-os-{}", uuid::Uuid::new_v4()));
    let password = "cross-platform export password";
    #[cfg(windows)]
    if std::env::var_os("FTPEACH_RECORD_WINDOWS_EXPORT").is_some() {
        let store = Store::new_at(root.join("windows"));
        let vault = Vault::new(root.join("windows-vault"));
        let input = serde_json::json!({
            "id": "windows", "kind": "site", "name": "Windows export", "protocol": "sftp",
            "host": "export.example.test", "user": "alice",
            "password": "fixture server password", "keyPassphrase": "fixture key passphrase"
        });
        assert!(
            !store
                .save_site(input.as_object().unwrap().clone())
                .await
                .unwrap()
                .secret_not_persisted
        );
        let sites: Vec<Value> = store
            .list_sites()
            .await
            .unwrap()
            .into_iter()
            .map(strip_site_secrets)
            .map(Value::Object)
            .collect();
        let (secrets, count) = seal_secrets(&store, &vault, &sites, password, false)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(count, 2);
        std::fs::create_dir_all(fixture.parent().unwrap()).unwrap();
        std::fs::write(
            &fixture,
            serde_json::to_vec_pretty(&serde_json::json!({
                "formatVersion": 2, "sites": sites, "secrets": secrets
            }))
            .unwrap(),
        )
        .unwrap();
    }
    for enhanced in [false, true] {
        let store = Store::new_at(root.join(if enhanced { "vault" } else { "system" }));
        let vault = Vault::new(store.data_dir().to_path_buf());
        if enhanced {
            vault.setup("destination master password").await.unwrap();
        }
        let file: ImportDocument =
            serde_json::from_slice(&std::fs::read(&fixture).unwrap()).unwrap();
        let staged = stage(file, &options(), "main").unwrap();
        let secrets = open_secrets(&staged, Some(password)).await.unwrap();
        let (outcome, kept) = match store.import_sites(&vault, &staged.sites, secrets).await {
            Ok(result) => result,
            Err(failed) => panic!("{:#}", failed.error),
        };
        drop(kept);
        assert_eq!((outcome.added, outcome.secrets_saved), (1, 2));
        let sites = store.list_sites().await.unwrap();
        let id = sites[0]["id"].as_str().unwrap();
        let (_, credentials) = store.saved_server(id, &vault).await.unwrap();
        assert_eq!(credentials.password.expose(), "fixture server password");
        assert_eq!(
            credentials.key_passphrase.unwrap().expose(),
            "fixture key passphrase"
        );
        let raw = std::fs::read_to_string(store.data_dir().join("sites.json")).unwrap();
        assert!(!raw.contains("fixture server password"));
        assert!(!raw.contains("fixture key passphrase"));
        if !enhanced {
            let raw: Value = serde_json::from_str(&raw).unwrap();
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(raw["data"][0]["enc"].as_str().unwrap())
                .unwrap();
            #[cfg(not(windows))]
            assert!(bytes.starts_with(b"FTPS\x01"));
            assert_eq!(
                crate::security::system_protection::unprotect(&bytes).unwrap(),
                b"fixture server password"
            );
        }
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_file_with_repeated_ids_or_a_future_format_is_refused() {
    let repeated =
        document(serde_json::json!({"sites": [site("a", "a.test"), site("a", "b.test")]}));
    let issues = stage(repeated, &options(), "main").err().unwrap();
    assert!(
        issues.iter().any(|issue| issue.contains("appears twice")),
        "{issues:?}"
    );

    let future = document(serde_json::json!({"formatVersion": 3, "sites": []}));
    let issues = stage(future, &options(), "main").err().unwrap();
    assert!(issues[0].contains("newer FTPeach"), "{issues:?}");

    let unsealed = document(serde_json::json!({"formatVersion": 2, "sites": []}));
    assert!(stage(unsealed, &options(), "main").is_err());

    let old = document(serde_json::json!({"sites": [site("a", "a.test")]}));
    let staged = stage(old, &options(), "main").unwrap();
    assert!(staged.secrets.is_none());
}

#[tokio::test]
async fn the_file_password_opens_its_secrets_only_for_bookmarks_in_the_file() {
    let sites = [site("a", "a.test")];
    let file = document(serde_json::json!({
        "formatVersion": 2,
        "sites": sites,
        "secrets": sealed_for(&sites, "a long export password").await,
    }));
    let staged = stage(file, &options(), "main").unwrap();
    assert!(staged.secrets.is_some());

    let wrong = open_secrets(&staged, Some("not the export password"))
        .await
        .err()
        .unwrap();
    assert_eq!(wrong.code, ErrorCode::AuthFailed);
    assert!(open_secrets(&staged, None).await.unwrap().is_empty());
    let opened = open_secrets(&staged, Some("a long export password"))
        .await
        .unwrap();
    assert_eq!(
        opened["a"].password.as_ref().unwrap().expose(),
        "server password"
    );

    // A secret naming a bookmark the file does not have.
    let file = document(serde_json::json!({
        "formatVersion": 2,
        "sites": [site("b", "b.test")],
        "secrets": sealed_for(&sites, "a long export password").await,
    }));
    let staged = stage(file, &options(), "main").unwrap();
    let error = open_secrets(&staged, Some("a long export password"))
        .await
        .err()
        .unwrap();
    assert_eq!(error.code, ErrorCode::InvalidInput);
}

#[tokio::test]
async fn importing_only_local_paths_never_asks_for_the_file_password() {
    let sites = [site("a", "a.test")];
    let file = document(serde_json::json!({
        "formatVersion": 2,
        "sites": sites,
        "secrets": sealed_for(&sites, "a long export password").await,
    }));
    let mut options = options();
    options.include_bookmarks = false;
    assert!(stage(file, &options, "main").unwrap().secrets.is_none());
}

#[test]
fn an_export_never_damages_a_file_beside_its_destination() {
    let dir = std::env::temp_dir().join(format!("ftpeach-export-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let neighbour = dir.join("backup.txt");
    std::fs::write(&neighbour, "keep me").unwrap();
    for name in ["backup.json", "backup.json"] {
        write_export(&dir.join(name), b"{}").unwrap();
    }
    assert_eq!(std::fs::read_to_string(&neighbour).unwrap(), "keep me");
    assert_eq!(
        std::fs::read_to_string(dir.join("backup.json")).unwrap(),
        "{}"
    );
    let left: Vec<_> = std::fs::read_dir(&dir).unwrap().collect();
    assert_eq!(left.len(), 2, "no temporary file stays behind");
    let _ = std::fs::remove_dir_all(dir);
}

#[cfg(windows)]
#[tokio::test]
async fn settings_that_cannot_be_saved_undo_the_bookmarks_and_their_passwords() {
    use std::os::windows::fs::OpenOptionsExt;
    let dir = std::env::temp_dir().join(format!("ftpeach-import-test-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let vault = Vault::new(dir.join("vault"));
    vault.setup("correct horse battery staple").await.unwrap();
    store
        .set_settings(
            serde_json::json!({"theme": "light"})
                .as_object()
                .unwrap()
                .clone(),
        )
        .await
        .unwrap();
    let record = site("a", "a.test").as_object().unwrap().clone();
    let secrets = HashMap::from([(
        "a".to_owned(),
        ImportedSecret {
            scope: site_scope(&record),
            password: Some("p".to_owned().into()),
            key_passphrase: None,
        },
    )]);
    let deny_replace = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(dir.join("settings.json"))
        .unwrap();
    let failed = apply_import(
        store.clone(),
        vault.clone(),
        vec![record],
        secrets,
        Some(
            serde_json::json!({"theme": "dark"})
                .as_object()
                .unwrap()
                .clone(),
        ),
    )
    .await
    .err()
    .unwrap();
    drop(deny_replace);
    assert!(failed.not_restored.is_empty(), "{:?}", failed.not_restored);
    assert!(store.list_sites().await.unwrap().is_empty());
    assert_eq!(store.get_settings().await["theme"], "light");
    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[test]
fn generated_import_files_never_stage_a_secret_or_an_entry_that_fails_its_checks() {
    let example = serde_json::json!({
        "exportedAt": "2026-10-15T00:00:00Z",
        "appVersion": "0.4.0",
        "settings": {"concurrency": 4, "proxyPort": 8080},
        "sites": [
            site("a", "a.test"),
            {"id": "f", "kind": "folder", "name": "Folder"},
            {"id": "l", "kind": "local", "name": "Here", "localPath": if cfg!(windows) { "C:\\Users" } else { "/home" }},
            {"id": "w", "kind": "site", "name": "Dav", "protocol": "webdav", "webdavUrl": "https://dav.test/x"},
        ],
    });
    const SECRETS: &[&str] = &[
        "password",
        "keyPassphrase",
        "enc",
        "plain",
        "keyEnc",
        "keyPlain",
        "proxyPassword",
        "proxyPasswordEnc",
        "proxyPasswordPlain",
    ];
    let keys: Vec<&str> = SECRETS
        .iter()
        .copied()
        .chain([
            "kind",
            "localPath",
            "webdavUrl",
            "protocol",
            "host",
            "port",
            "id",
            "parentId",
            "formatVersion",
            "secrets",
        ])
        .collect();
    let mut staged_count = 0;
    for value in crate::test_inputs::variants(&example, &keys, 0x1a90_7000, 3_000) {
        let Ok(file) = serde_json::from_value::<ImportDocument>(value) else {
            continue;
        };
        let Ok(staged) = stage(file, &options(), "main") else {
            continue;
        };
        staged_count += 1;
        for key in staged.settings.iter().flat_map(|settings| settings.keys()) {
            assert!(!SECRETS.contains(&key.as_str()), "settings.{key}");
        }
        for (index, site) in staged.sites.iter().enumerate() {
            assert!(
                site.keys().all(|key| !SECRETS.contains(&key.as_str())),
                "{site:?}"
            );
            assert_eq!(validate_import_site(site, index), Ok(()));
        }
    }
    // The edits must leave enough files whole for the checks above to mean something.
    assert!(staged_count > 300, "{staged_count}");
}

fn import_test_dir() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("ftpeach-import-read-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test]
async fn an_import_file_is_refused_by_size_encoding_and_absence() {
    let dir = import_test_dir();
    let big = dir.join("big.json");
    std::fs::write(&big, vec![b' '; MAX_IMPORT_BYTES as usize + 1]).unwrap();
    let error = read_import_file(big.to_str().unwrap()).await.unwrap_err();
    assert_eq!(error.code, ErrorCode::ResourceLimit);
    assert!(
        error
            .details
            .unwrap()
            .contains(&format!("maximum is {MAX_IMPORT_BYTES}"))
    );

    let latin1 = dir.join("latin1.json");
    std::fs::write(&latin1, b"{\"name\":\"caf\xe9\"}").unwrap();
    let error = read_import_file(latin1.to_str().unwrap())
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert!(error.details.unwrap().contains("Invalid UTF-8"));

    let missing = dir.join("missing.json");
    let error = read_import_file(missing.to_str().unwrap())
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::NotFound);

    let fine = dir.join("fine.json");
    std::fs::write(&fine, "{}").unwrap();
    assert_eq!(
        read_import_file(fine.to_str().unwrap()).await.unwrap(),
        "{}"
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[cfg(windows)]
#[tokio::test]
async fn an_import_file_another_program_holds_is_named_as_in_use() {
    use std::os::windows::fs::OpenOptionsExt;
    let dir = import_test_dir();
    let held = dir.join("held.json");
    std::fs::write(&held, "{}").unwrap();
    let holder = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&held)
        .unwrap();
    let error = read_import_file(held.to_str().unwrap()).await.unwrap_err();
    drop(holder);
    assert_eq!(
        error.code,
        ErrorCode::FileInUse,
        "a held import file is reported by its code"
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn every_secret_field_is_stripped_on_export_and_refused_on_import() {
    let secret = || serde_json::Value::String("secret".into());
    let site = JsonMap::from_iter(
        SITE_INPUT
            .into_iter()
            .chain(SITE_SAVED)
            .map(|key| (key.to_string(), secret())),
    );
    let exported = strip_site_secrets(site);
    for key in SITE_INPUT.into_iter().chain(SITE_SAVED) {
        assert!(!exported.contains_key(key), "exported site field {key}");
        let record = JsonMap::from_iter([(key.to_string(), secret())]);
        let refused = validate_import_site(&record, 0).unwrap_err();
        assert!(refused.contains("secret fields"), "{key}: {refused}");
    }

    let settings = JsonMap::from_iter(proxy_secret_fields().map(|key| (key.to_string(), secret())));
    let exported = strip_settings_secrets(settings);
    for key in proxy_secret_fields() {
        assert!(!exported.contains_key(key), "exported setting {key}");
        let patch = JsonMap::from_iter([(key.to_string(), secret())]);
        let refused = crate::store::validate_settings(&patch, false).unwrap_err();
        assert!(refused.contains("secret fields"), "{key}: {refused}");
    }
}

#[tokio::test]
async fn import_handles_v061_without_terminal_fields_and_round_trips_v070() {
    let dir = std::env::temp_dir().join(format!("ftpeach-import-term-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());

    // 0.6.1 export shape: neither openTerminalOnConnect nor terminalSplitRatio is present.
    let legacy_doc: ImportDocument = serde_json::from_value(serde_json::json!({
        "settings": { "theme": "dark", "splitRatio": 0.45 },
        "sites": [{
            "id": "old-sftp",
            "kind": "site",
            "name": "Legacy SFTP",
            "protocol": "sftp",
            "host": "legacy.example",
            "port": 22
        }]
    }))
    .unwrap();
    let staged_legacy = stage(legacy_doc, &options(), "main").unwrap();
    assert_eq!(staged_legacy.sites.len(), 1);
    let outcome = import_sites(
        &store,
        staged_legacy
            .sites
            .into_iter()
            .map(serde_json::Value::Object)
            .collect(),
    )
    .await;
    assert_eq!(outcome.added, 1);

    // 0.7.0 export shape: both terminal fields validate and survive import.
    let v070_doc: ImportDocument = serde_json::from_value(serde_json::json!({
        "settings": { "terminalSplitRatio": 0.35 },
        "sites": [
            {
                "id": "sftp-term",
                "kind": "site",
                "name": "SFTP Term",
                "protocol": "sftp",
                "host": "term.example",
                "port": 22,
                "openTerminalOnConnect": true
            },
            {
                "id": "ftp-term",
                "kind": "site",
                "name": "FTP Normalized",
                "protocol": "ftp",
                "host": "ftp.example",
                "port": 21,
                "openTerminalOnConnect": true
            }
        ]
    }))
    .unwrap();
    let staged_v070 = stage(v070_doc, &options(), "main").unwrap();
    assert_eq!(
        staged_v070
            .settings
            .as_ref()
            .and_then(|s| s.get("terminalSplitRatio"))
            .and_then(Value::as_f64),
        Some(0.35)
    );
    let outcome = import_sites(
        &store,
        staged_v070
            .sites
            .into_iter()
            .map(serde_json::Value::Object)
            .collect(),
    )
    .await;
    assert_eq!(outcome.added, 2);

    let listed = store.list_sites().await.unwrap();
    let legacy = listed.iter().find(|s| s["name"] == "Legacy SFTP").unwrap();
    let sftp_term = listed.iter().find(|s| s["name"] == "SFTP Term").unwrap();
    let ftp_term = listed
        .iter()
        .find(|s| s["name"] == "FTP Normalized")
        .unwrap();
    assert_eq!(legacy["openTerminalOnConnect"], Value::Bool(false));
    assert_eq!(sftp_term["openTerminalOnConnect"], Value::Bool(true));
    assert_eq!(ftp_term["openTerminalOnConnect"], Value::Bool(false));

    // Invalid types/ranges are refused.
    let bad_site = serde_json::json!({
        "kind": "site", "name": "Bad", "protocol": "sftp", "host": "h",
        "openTerminalOnConnect": "yes"
    });
    assert!(validate_import_site(bad_site.as_object().unwrap(), 0).is_err());

    let bad_ratio = serde_json::json!({ "terminalSplitRatio": 2.0 });
    assert!(crate::store::validate_settings(bad_ratio.as_object().unwrap(), false).is_err());

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[test]
fn export_target_distinguishes_secret_exports_from_plain_exports() {
    assert_eq!(export_target(true), "secrets");
    assert_eq!(export_target(false), "native-dialog");
}

#[tokio::test]
async fn seal_secrets_validates_password_counts_secrets_handles_unreadable_and_skips_non_servers() {
    let dir = std::env::temp_dir().join(format!("ftpeach-seal-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    let vault = Vault::new(dir.clone());
    vault.setup("correct horse battery staple").await.unwrap();

    // No saved secrets -> Ok(None) (after password validation).
    let folder = serde_json::json!({"id": "f1", "kind": "folder", "name": "Group"});
    let local = serde_json::json!({
        "id": "l1", "kind": "local", "name": "Local",
        "localPath": if cfg!(windows) { "C:\\Work" } else { "/tmp/work" }
    });
    let plain_site: JsonMap = serde_json::from_value(serde_json::json!({
        "id": "plain", "kind": "site", "name": "Plain", "protocol": "ftp", "host": "plain.test"
    }))
    .unwrap();
    store
        .save_site_with_vault(plain_site.clone(), None, &vault)
        .await
        .unwrap();

    // Short export password is rejected before sealing.
    let short_err = seal_secrets(
        &store,
        &vault,
        &[Value::Object(plain_site.clone())],
        "short",
        false,
    )
    .await
    .err()
    .expect("short password must be refused");
    assert_eq!(short_err.code, ErrorCode::InvalidInput);

    // No secrets on exported bookmarks -> Ok(None).
    assert!(
        seal_secrets(
            &store,
            &vault,
            &[
                folder.clone(),
                local.clone(),
                Value::Object(plain_site.clone())
            ],
            "strong export passphrase",
            false,
        )
        .await
        .unwrap()
        .is_none()
    );

    // Server bookmark with both password and keyPassphrase -> count == 2; local/folder ignored.
    let sftp_site: JsonMap = serde_json::from_value(serde_json::json!({
        "id": "s1",
        "kind": "site",
        "name": "Prod SFTP",
        "protocol": "sftp",
        "host": "prod.test",
        "port": 22,
        "user": "deploy",
        "password": "server-password",
        "keyPassphrase": "key-passphrase",
    }))
    .unwrap();
    store
        .save_site_with_vault(sftp_site, None, &vault)
        .await
        .unwrap();

    // Bookmark with an unreadable secret (non-UTF-8 bytes in vault).
    let broken_site: JsonMap = serde_json::from_value(serde_json::json!({
        "id": "broken",
        "kind": "site",
        "name": "Broken Bookmark",
        "protocol": "ftp",
        "host": "broken.test",
        "password": "temp",
    }))
    .unwrap();
    store
        .save_site_with_vault(broken_site, None, &vault)
        .await
        .unwrap();
    vault
        .apply_secret_updates(&[crate::security::vault::SecretUpdate::Set {
            site_id: "broken",
            field: "password",
            value: &[0xFF, 0xFE],
        }])
        .await
        .unwrap();

    let listed: Vec<Value> = store
        .list_sites()
        .await
        .unwrap()
        .into_iter()
        .map(Value::Object)
        .chain([folder, local])
        .collect();

    // skip_unreadable=false refuses and names the unreadable bookmark in details.
    let unreadable_err = seal_secrets(&store, &vault, &listed, "strong export passphrase", false)
        .await
        .err()
        .expect("unreadable secret must be refused");
    assert_eq!(unreadable_err.code, ErrorCode::SavedSecretUnreadable);
    assert!(
        unreadable_err
            .details
            .as_deref()
            .is_some_and(|d| d.contains("Broken Bookmark")),
        "{unreadable_err:?}"
    );

    // skip_unreadable=true seals only the readable server bookmark (2 secrets: password + keyPassphrase).
    let (block, count) = seal_secrets(&store, &vault, &listed, "strong export passphrase", true)
        .await
        .unwrap()
        .expect("expected sealed secrets block");
    assert_eq!(count, 2);
    let opened = export_secrets::open("strong export passphrase", &block)
        .await
        .unwrap();
    assert_eq!(opened.len(), 1);
    assert_eq!(opened[0].id, "s1");
    assert_eq!(
        opened[0].password.as_ref().map(|s| s.expose()),
        Some("server-password")
    );
    assert_eq!(
        opened[0].key_passphrase.as_ref().map(|s| s.expose()),
        Some("key-passphrase")
    );

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tokio::test]
async fn export_preview_apply_and_discard_cycle_enforces_window_isolation() {
    use crate::security::sensitive::{AuthorizationState, SensitiveOperation, issue_test_token};

    let src_dir = std::env::temp_dir().join(format!("ftpeach-xfr-src-{}", uuid::Uuid::new_v4()));
    let dst_dir = std::env::temp_dir().join(format!("ftpeach-xfr-dst-{}", uuid::Uuid::new_v4()));
    let out_file = src_dir.join("bundle.json");
    let src_store = Store::new_at(src_dir.clone());
    let src_vault = Vault::new(src_dir.clone());
    src_vault
        .setup("correct horse battery staple")
        .await
        .unwrap();
    src_store
        .set_settings(JsonMap::from_iter([(
            "theme".into(),
            Value::String("light".into()),
        )]))
        .await
        .unwrap();
    let site_in: JsonMap = serde_json::from_value(serde_json::json!({
        "id": "srv-1",
        "kind": "site",
        "name": "Alpha",
        "protocol": "sftp",
        "host": "alpha.test",
        "port": 22,
        "user": "alice",
        "password": "alpha-secret",
    }))
    .unwrap();
    src_store
        .save_site_with_vault(site_in, None, &src_vault)
        .await
        .unwrap();

    let app = tauri::test::mock_app();
    let main_win = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let other_win = tauri::WebviewWindowBuilder::new(&app, "other", Default::default())
        .build()
        .unwrap();

    // 1. Export settings + bookmarks + secrets.
    let src_auth = AuthorizationState::new(src_vault.clone());
    let export_token = issue_test_token(
        &src_auth,
        "main",
        SensitiveOperation::AppExportSettings,
        export_target(true),
    );
    let out_path = out_file.to_string_lossy().into_owned();
    let exported = export_settings_with_path(
        &main_win,
        &src_auth,
        &export_token,
        "0.7.1",
        &src_store,
        &src_vault,
        ExportSettingsOptions {
            include_settings: true,
            include_bookmarks: true,
            include_local_paths: false,
            include_secrets: true,
            skip_unreadable: false,
        },
        Some("file export passphrase".into()),
        || async { Some(out_path.clone()) },
    )
    .await
    .unwrap();
    match exported {
        ExportResult::Ok { ok, path, secrets } => {
            assert!(ok);
            assert_eq!(path, out_path);
            assert_eq!(secrets, 1);
        }
        ExportResult::Canceled { .. } => panic!("expected export Ok"),
    }

    // 2. Preview into a destination profile.
    let dst_store = Store::new_at(dst_dir.clone());
    let dst_vault = Vault::new(dst_dir.clone());
    dst_vault.setup("destination vault password").await.unwrap();
    let dst_auth = AuthorizationState::new(dst_vault.clone());
    let staged = StagedImport::default();

    let preview_token = issue_test_token(
        &dst_auth,
        "main",
        SensitiveOperation::AppImportPreview,
        "native-dialog",
    );
    let previewed = import_preview_with_path(
        &main_win,
        &dst_auth,
        &preview_token,
        &staged,
        ImportSettingsOptions {
            include_settings: true,
            include_bookmarks: true,
            include_local_paths: false,
        },
        || async { Some(out_path.clone()) },
    )
    .await
    .unwrap();
    match previewed {
        PreviewResult::Ok { ok, has_secrets } => {
            assert!(ok);
            assert!(has_secrets);
        }
        PreviewResult::Canceled { .. } => panic!("expected preview Ok"),
    }

    // 3. Another window cannot apply or discard main's staged import.
    let other_apply_tok = issue_test_token(
        &dst_auth,
        "other",
        SensitiveOperation::AppImportApply,
        "staged-import",
    );
    let err = import_apply_inner(
        &other_win,
        &dst_auth,
        &other_apply_tok,
        &dst_store,
        &dst_vault,
        &staged,
        Some("file export passphrase".into()),
        |_| {},
    )
    .await
    .err()
    .expect("other window must not apply");
    assert_eq!(err.code, ErrorCode::PermissionDenied);

    let other_discard_tok = issue_test_token(
        &dst_auth,
        "other",
        SensitiveOperation::AppImportDiscard,
        "staged-import",
    );
    let err = import_discard_inner(&other_win, &dst_auth, &other_discard_tok, &staged)
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::PermissionDenied);
    assert!(staged.0.lock().await.is_some());

    // Even if staged belonged to another window, main cannot apply or discard it.
    staged.0.lock().await.as_mut().unwrap().window = "other".into();
    let wrong_owner_apply = issue_test_token(
        &dst_auth,
        "main",
        SensitiveOperation::AppImportApply,
        "staged-import",
    );
    let err = import_apply_inner(
        &main_win,
        &dst_auth,
        &wrong_owner_apply,
        &dst_store,
        &dst_vault,
        &staged,
        Some("file export passphrase".into()),
        |_| {},
    )
    .await
    .err()
    .expect("mismatched owner must be refused");
    assert_eq!(err.code, ErrorCode::NotFound);
    let wrong_owner_discard = issue_test_token(
        &dst_auth,
        "main",
        SensitiveOperation::AppImportDiscard,
        "staged-import",
    );
    import_discard_inner(&main_win, &dst_auth, &wrong_owner_discard, &staged)
        .await
        .unwrap();
    assert!(
        staged.0.lock().await.is_some(),
        "discard must not drop another window's staged import"
    );
    staged.0.lock().await.as_mut().unwrap().window = "main".into();

    // 4. Main applies with the export password -> settings, bookmark, and secret restored.
    let apply_token = issue_test_token(
        &dst_auth,
        "main",
        SensitiveOperation::AppImportApply,
        "staged-import",
    );
    let mut applied_settings = false;
    let applied = import_apply_inner(
        &main_win,
        &dst_auth,
        &apply_token,
        &dst_store,
        &dst_vault,
        &staged,
        Some("file export passphrase".into()),
        |next| {
            applied_settings = next.get("theme") == Some(&Value::String("light".into()));
        },
    )
    .await
    .unwrap();
    match applied {
        ImportResult::Ok {
            ok,
            sites_added,
            secrets_saved,
            ..
        } => {
            assert!(ok);
            assert_eq!(sites_added, 1);
            assert_eq!(secrets_saved, 1);
        }
    }
    assert!(applied_settings);
    assert!(staged.0.lock().await.is_none());
    let imported_sites = dst_store.list_sites().await.unwrap();
    assert_eq!(imported_sites.len(), 1);
    let imported_id = imported_sites[0]["id"].as_str().unwrap();
    assert_eq!(
        dst_vault
            .get_secret(imported_id, "password")
            .await
            .unwrap()
            .unwrap()
            .as_slice(),
        b"alpha-secret"
    );

    // 5. Preview then discard removes the staged import so a subsequent apply returns NotFound.
    let preview_token2 = issue_test_token(
        &dst_auth,
        "main",
        SensitiveOperation::AppImportPreview,
        "native-dialog",
    );
    import_preview_with_path(
        &main_win,
        &dst_auth,
        &preview_token2,
        &staged,
        ImportSettingsOptions {
            include_settings: true,
            include_bookmarks: true,
            include_local_paths: false,
        },
        || async { Some(out_path.clone()) },
    )
    .await
    .unwrap();
    assert!(staged.0.lock().await.is_some());

    let discard_token = issue_test_token(
        &dst_auth,
        "main",
        SensitiveOperation::AppImportDiscard,
        "staged-import",
    );
    import_discard_inner(&main_win, &dst_auth, &discard_token, &staged)
        .await
        .unwrap();
    assert!(staged.0.lock().await.is_none());

    let apply_after_discard = issue_test_token(
        &dst_auth,
        "main",
        SensitiveOperation::AppImportApply,
        "staged-import",
    );
    let err = import_apply_inner(
        &main_win,
        &dst_auth,
        &apply_after_discard,
        &dst_store,
        &dst_vault,
        &staged,
        None,
        |_| {},
    )
    .await
    .err()
    .expect("discarded import must not apply");
    assert_eq!(err.code, ErrorCode::NotFound);

    let _ = tokio::fs::remove_dir_all(src_dir).await;
    let _ = tokio::fs::remove_dir_all(dst_dir).await;
}

#[tokio::test]
async fn import_apply_updates_in_memory_tray_flags_via_settings_apply() {
    use crate::security::sensitive::{AuthorizationState, SensitiveOperation, issue_test_token};

    let src_dir =
        std::env::temp_dir().join(format!("ftpeach-tray-import-src-{}", uuid::Uuid::new_v4()));
    let dst_dir =
        std::env::temp_dir().join(format!("ftpeach-tray-import-dst-{}", uuid::Uuid::new_v4()));
    let out_path = src_dir
        .join("tray-export.json")
        .to_string_lossy()
        .into_owned();
    let src_store = Store::new_at(src_dir.clone());
    let src_vault = Vault::new(src_dir.clone());
    let dst_store = Store::new_at(dst_dir.clone());
    let dst_vault = Vault::new(dst_dir.clone());
    src_store
        .set_settings(
            serde_json::from_value(serde_json::json!({
                "closeToTray": true,
                "minimizeToTray": true
            }))
            .unwrap(),
        )
        .await
        .unwrap();

    let app = tauri::test::mock_app();
    let main_win = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let src_auth = AuthorizationState::new(src_vault.clone());
    let dst_auth = AuthorizationState::new(dst_vault.clone());
    let export_token = issue_test_token(
        &src_auth,
        "main",
        SensitiveOperation::AppExportSettings,
        export_target(false),
    );
    export_settings_with_path(
        &main_win,
        &src_auth,
        &export_token,
        "0.8.2",
        &src_store,
        &src_vault,
        ExportSettingsOptions {
            include_settings: true,
            include_bookmarks: false,
            include_local_paths: false,
            include_secrets: false,
            skip_unreadable: false,
        },
        None,
        || async { Some(out_path.clone()) },
    )
    .await
    .unwrap();

    let staged = StagedImport::default();
    let preview_token = issue_test_token(
        &dst_auth,
        "main",
        SensitiveOperation::AppImportPreview,
        "native-dialog",
    );
    import_preview_with_path(
        &main_win,
        &dst_auth,
        &preview_token,
        &staged,
        ImportSettingsOptions {
            include_settings: true,
            include_bookmarks: false,
            include_local_paths: false,
        },
        || async { Some(out_path.clone()) },
    )
    .await
    .unwrap();

    let emitter = crate::runtime::log_emitter::LogEmitter::start(dst_dir.join("logs"), |_| {});
    let tray = crate::runtime::tray::TrayState::default();
    assert!(!tray.close_to_tray());
    assert!(!tray.minimize_to_tray());

    let apply_token = issue_test_token(
        &dst_auth,
        "main",
        SensitiveOperation::AppImportApply,
        "staged-import",
    );
    import_apply_inner(
        &main_win,
        &dst_auth,
        &apply_token,
        &dst_store,
        &dst_vault,
        &staged,
        None,
        |next| {
            crate::runtime::settings_apply::apply(next, &dst_store, &emitter, &tray, None);
        },
    )
    .await
    .unwrap();

    assert!(tray.close_to_tray());
    assert!(tray.minimize_to_tray());

    let _ = tokio::fs::remove_dir_all(src_dir).await;
    let _ = tokio::fs::remove_dir_all(dst_dir).await;
}

#[test]
fn settings_export_strips_local_support_prompt_state() {
    let mut settings = JsonMap::new();
    settings.insert("language".into(), serde_json::json!("en"));
    settings.insert(
        "supportPromptDays".into(),
        serde_json::json!(["2026-10-01", "2026-10-02"]),
    );
    settings.insert("supportPromptDismissed".into(), serde_json::json!(true));
    let exported = strip_settings_for_export(settings);
    assert_eq!(exported.get("language"), Some(&serde_json::json!("en")));
    assert!(!exported.contains_key("supportPromptDays"));
    assert!(!exported.contains_key("supportPromptDismissed"));
}

#[tokio::test]
async fn nested_folder_import_preserves_hierarchy_in_reverse_order_and_deduplicates_by_path() {
    let dir = std::env::temp_dir().join(format!("ftpeach-nested-import-{}", uuid::Uuid::new_v4()));
    let store = Store::new_at(dir.clone());
    // Child folders intentionally precede their parents, and two branches share "Prod".
    let entries = || {
        vec![
            serde_json::json!({"id":"f-client-prod","kind":"folder","name":"Prod","parentId":"f-clients"}),
            serde_json::json!({"id":"f-internal-prod","kind":"folder","name":"Prod","parentId":"f-internal"}),
            serde_json::json!({"id":"f-orphan","kind":"folder","name":"Orphan","parentId":"missing-parent"}),
            serde_json::json!({"id":"f-clients","kind":"folder","name":"Clients","parentId":null}),
            serde_json::json!({"id":"f-internal","kind":"folder","name":"Internal","parentId":null}),
            serde_json::json!({
                "id":"s-1","kind":"site","name":"Client App","protocol":"ftp",
                "host":"client.example.test","parentId":"f-client-prod"
            }),
            serde_json::json!({
                "id":"s-2","kind":"site","name":"Internal App","protocol":"ftp",
                "host":"internal.example.test","parentId":"f-internal-prod"
            }),
        ]
    };

    let first = import_sites(&store, entries()).await;
    assert_eq!((first.added, first.skipped), (7, 0));

    let listed = store.list_sites().await.unwrap();
    let by_id: HashMap<&str, &JsonMap> = listed
        .iter()
        .map(|e| (e["id"].as_str().unwrap(), e))
        .collect();
    let s1 = listed.iter().find(|e| e["name"] == "Client App").unwrap();
    let s2 = listed.iter().find(|e| e["name"] == "Internal App").unwrap();
    let p1 = by_id[s1["parentId"].as_str().unwrap()];
    let p2 = by_id[s2["parentId"].as_str().unwrap()];
    assert_eq!(p1["name"], "Prod");
    assert_eq!(p2["name"], "Prod");
    assert_ne!(
        p1["id"], p2["id"],
        "same-named folders in different branches must stay distinct"
    );
    assert_eq!(by_id[p1["parentId"].as_str().unwrap()]["name"], "Clients");
    assert_eq!(by_id[p2["parentId"].as_str().unwrap()]["name"], "Internal");
    let orphan = listed.iter().find(|e| e["name"] == "Orphan").unwrap();
    assert_eq!(orphan["parentId"], serde_json::Value::Null);

    // Re-importing skips every folder and bookmark without duplicating branches.
    let second = import_sites(&store, entries()).await;
    assert_eq!((second.added, second.skipped), (0, 7));

    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[test]
fn import_stage_rejects_folder_cycles_and_excessive_nesting() {
    let cyclic = document(serde_json::json!({
        "sites": [
            {"id":"a","kind":"folder","name":"A","parentId":"b"},
            {"id":"b","kind":"folder","name":"B","parentId":"a"}
        ]
    }));
    let err = stage(cyclic, &options(), "main").err().unwrap();
    assert!(err.iter().any(|issue| issue.contains("cycle")), "{err:?}");

    let too_deep = document(serde_json::json!({
        "sites": [
            {"id":"f1","kind":"folder","name":"1","parentId":null},
            {"id":"f2","kind":"folder","name":"2","parentId":"f1"},
            {"id":"f3","kind":"folder","name":"3","parentId":"f2"},
            {"id":"f4","kind":"folder","name":"4","parentId":"f3"},
            {"id":"f5","kind":"folder","name":"5","parentId":"f4"}
        ]
    }));
    let err = stage(too_deep, &options(), "main").err().unwrap();
    assert!(
        err.iter().any(|issue| issue.contains("4 levels deep")),
        "{err:?}"
    );
}
