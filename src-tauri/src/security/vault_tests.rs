use super::*;

#[cfg(windows)]
#[tokio::test]
async fn failed_snapshot_commit_rolls_back_in_memory_secrets() {
    use std::os::windows::fs::OpenOptionsExt;
    let root = std::env::temp_dir().join(format!("ftpeach-vault-commit-{}", uuid::Uuid::new_v4()));
    let vault = Vault::new(root.clone());
    vault.setup("correct horse battery staple").await.unwrap();
    vault
        .apply_secret_updates(&[SecretUpdate::Set {
            site_id: "site",
            field: "password",
            value: b"original",
        }])
        .await
        .unwrap();
    let deny_replace = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(vault.data_path())
        .unwrap();
    assert!(
        vault
            .apply_secret_updates(&[SecretUpdate::Delete {
                site_id: "site",
                field: "password"
            }])
            .await
            .is_err()
    );
    assert_eq!(
        vault
            .get_secret("site", "password")
            .await
            .unwrap()
            .unwrap()
            .as_slice(),
        b"original"
    );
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

/// A setup that could not write vault.json takes its snapshot back, so the
/// next attempt is not refused as "already configured".
#[tokio::test]
async fn failed_setup_leaves_nothing_that_blocks_the_next_one() {
    let dir = std::env::temp_dir().join(format!("ftpeach-vault-setup-{}", uuid::Uuid::new_v4()));
    let vault = Vault::new(dir.clone());
    let blocker = Vault::temporary_path(&vault.metadata_path());
    std::fs::create_dir_all(&blocker).unwrap();
    assert!(vault.setup("correct horse battery staple").await.is_err());
    assert!(!vault.data_path().exists());
    assert!(!vault.is_unlocked().await);
    std::fs::remove_dir(&blocker).unwrap();
    vault.setup("correct horse battery staple").await.unwrap();
    assert!(vault.is_configured());
    vault.lock().await;
    std::fs::remove_dir_all(dir).unwrap();
}

/// Either file alone is a damaged vault: starting over sets it aside as
/// `*.damaged`, replacing an older copy, and a new vault can then be set up.
#[tokio::test]
async fn a_damaged_vault_is_set_aside_and_a_new_one_can_be_made() {
    for lone in ["vault.dat", "vault.hold", "vault.json"] {
        let dir =
            std::env::temp_dir().join(format!("ftpeach-vault-damaged-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let vault = Vault::new(dir.clone());
        std::fs::write(dir.join(lone), b"older").unwrap();
        vault.reset().await.unwrap();
        std::fs::write(dir.join(lone), b"newer").unwrap();
        assert!(vault.status().await.damaged);
        assert!(!vault.is_configured());
        vault.reset().await.unwrap();
        assert!(!dir.join(lone).exists());
        assert_eq!(
            std::fs::read(dir.join(format!("{lone}.damaged"))).unwrap(),
            b"newer"
        );
        assert!(!vault.status().await.damaged);
        vault.setup("correct horse battery staple").await.unwrap();
        assert!(vault.is_configured());
        vault.lock().await;
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[tokio::test]
async fn rejects_oversized_metadata_and_kdf_before_computation() {
    let dir = std::env::temp_dir().join(format!("ftpeach-kdf-budget-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let vault = Vault::new(dir.clone());
    std::fs::write(vault.metadata_path(), vec![b' '; 65 * 1024]).unwrap();
    assert!(
        vault
            .read_metadata()
            .await
            .err()
            .unwrap()
            .to_string()
            .contains("size budget")
    );
    for (memory_kib, iterations, parallelism) in
        [(u32::MAX, 3, 1), (65536, u32::MAX, 1), (65536, 3, 128)]
    {
        let meta = KdfMetadata {
            algorithm: "argon2id".into(),
            version: 1,
            memory_kib,
            iterations,
            parallelism,
            salt: BASE64.encode([0u8; 16]),
        };
        assert!(Vault::derive_wrapping_key("password", &meta).await.is_err());
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn setup_lock_unlock_and_password_change_preserve_secrets() {
    let dir = std::env::temp_dir().join(format!("ftpeach-vault-test-{}", uuid::Uuid::new_v4()));
    let vault = Vault::new(dir.clone());
    vault.setup("correct horse battery staple").await.unwrap();
    vault
        .apply_secret_updates(&[SecretUpdate::Set {
            site_id: "site-1",
            field: "password",
            value: b"secret-value",
        }])
        .await
        .unwrap();

    vault.lock().await;
    assert!(vault.get_secret("site-1", "password").await.is_err());
    assert!(vault.unlock("wrong password").await.is_err());
    vault.unlock("correct horse battery staple").await.unwrap();
    assert_eq!(
        vault
            .get_secret("site-1", "password")
            .await
            .unwrap()
            .unwrap()
            .as_slice(),
        b"secret-value"
    );

    vault
        .apply_secret_updates(&[SecretUpdate::Delete {
            site_id: "site-1",
            field: "password",
        }])
        .await
        .unwrap();
    assert!(
        vault
            .get_secret("site-1", "password")
            .await
            .unwrap()
            .is_none()
    );
    vault
        .apply_secret_updates(&[SecretUpdate::Set {
            site_id: "site-1",
            field: "password",
            value: b"secret-value",
        }])
        .await
        .unwrap();

    vault
        .change_password(
            "correct horse battery staple",
            "a different strong password",
        )
        .await
        .unwrap();
    vault.lock().await;
    assert!(vault.unlock("correct horse battery staple").await.is_err());
    vault.unlock("a different strong password").await.unwrap();
    assert_eq!(
        vault
            .get_secret("site-1", "password")
            .await
            .unwrap()
            .unwrap()
            .as_slice(),
        b"secret-value"
    );

    vault.lock().await;
    let snapshot = tokio::fs::read(vault.data_path()).await.unwrap();
    tokio::fs::write(vault.data_path(), b"corrupt snapshot")
        .await
        .unwrap();
    assert!(vault.unlock("a different strong password").await.is_err());
    tokio::fs::write(vault.data_path(), snapshot).await.unwrap();
    vault.unlock("a different strong password").await.unwrap();

    vault.reset().await.unwrap();
    assert!(!vault.is_configured());
    assert!(vault.status().await.locked);
    let _ = tokio::fs::remove_dir_all(dir).await;
}

/// One computer's key store. A key wraps nothing here; what matters is that
/// only the store that registered a name can use it, as with a platform key.
struct ComputerKeys {
    keys: std::sync::Mutex<std::collections::HashSet<String>>,
    scheme: &'static str,
    available: std::sync::atomic::AtomicBool,
    available_calls: std::sync::atomic::AtomicUsize,
    exists_calls: std::sync::atomic::AtomicUsize,
    available_threads: std::sync::Mutex<Vec<std::thread::ThreadId>>,
    exists_threads: std::sync::Mutex<Vec<std::thread::ThreadId>>,
}

impl Default for ComputerKeys {
    fn default() -> Self {
        Self::with_scheme(crate::security::system_unlock::HELLO_SCHEME)
    }
}

impl ComputerKeys {
    fn with_scheme(scheme: &'static str) -> Self {
        Self {
            keys: std::sync::Mutex::default(),
            scheme,
            available: std::sync::atomic::AtomicBool::new(true),
            available_calls: std::sync::atomic::AtomicUsize::new(0),
            exists_calls: std::sync::atomic::AtomicUsize::new(0),
            available_threads: std::sync::Mutex::default(),
            exists_threads: std::sync::Mutex::default(),
        }
    }
    fn with_availability(available: bool) -> Self {
        let keys = Self::default();
        keys.available
            .store(available, std::sync::atomic::Ordering::SeqCst);
        keys
    }
    fn count(&self) -> usize {
        self.keys.lock().unwrap().len()
    }
    /// What a TPM reset or a reinstalled Windows leaves behind.
    fn lose_everything(&self) {
        self.keys.lock().unwrap().clear();
    }
}

impl Keys for ComputerKeys {
    fn scheme(&self) -> &'static str {
        self.scheme
    }
    fn available(&self) -> bool {
        self.available_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.available_threads
            .lock()
            .unwrap()
            .push(std::thread::current().id());
        self.available.load(std::sync::atomic::Ordering::SeqCst)
    }
    fn exists(&self, name: &str) -> bool {
        self.exists_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.exists_threads
            .lock()
            .unwrap()
            .push(std::thread::current().id());
        self.keys.lock().unwrap().contains(name)
    }
    fn register(&self, name: &str, plaintext: &[u8], _: isize) -> Result<Vec<u8>> {
        self.keys.lock().unwrap().insert(name.to_owned());
        Ok(plaintext.to_vec())
    }
    fn unwrap(&self, name: &str, ciphertext: &[u8], _: isize) -> Result<Vec<u8>> {
        anyhow::ensure!(self.exists(name), "no such key on this computer");
        Ok(ciphertext.to_vec())
    }
    fn revoke(&self, name: &str) -> Result<()> {
        anyhow::ensure!(
            self.keys.lock().unwrap().remove(name),
            "no such key on this computer"
        );
        Ok(())
    }
}

const PASSWORD: &str = "correct horse battery staple";

/// The same vault folder as a computer with its own key store sees it.
fn computer(dir: &Path) -> (Vault, Arc<ComputerKeys>) {
    let keys = Arc::new(ComputerKeys::default());
    (Vault::with_keys(dir.to_path_buf(), keys.clone()), keys)
}

async fn hello_enabled(vault: &Vault) -> bool {
    vault.status().await.system_unlock_enabled
}

#[tokio::test]
async fn windows_hello_is_switched_on_and_off_per_computer() {
    let dir = std::env::temp_dir().join(format!("ftpeach-vault-hello-{}", uuid::Uuid::new_v4()));
    let (home, home_keys) = computer(&dir);
    let (away, away_keys) = computer(&dir);
    home.setup(PASSWORD).await.unwrap();
    home.enable_system_unlock(0).await.unwrap();
    // Asking twice registers nothing more.
    home.enable_system_unlock(0).await.unwrap();
    assert_eq!(home_keys.count(), 1);
    assert!(hello_enabled(&home).await);
    home.lock().await;

    // Carried to another computer, the vault is not enabled there: only the
    // master password opens it, and the switch can be turned on.
    assert!(!hello_enabled(&away).await);
    assert!(away.unlock_system(0).await.is_err());
    away.disable_system_unlock().await.unwrap();
    away.unlock(PASSWORD).await.unwrap();
    away.enable_system_unlock(0).await.unwrap();
    assert!(hello_enabled(&away).await);
    away.lock().await;
    away.unlock_system(0).await.unwrap();
    away.lock().await;

    // Back on the first computer its own credential still works.
    home.unlock_system(0).await.unwrap();
    home.lock().await;

    // Switching it off on one computer leaves the other as it was.
    away.disable_system_unlock().await.unwrap();
    assert_eq!(away_keys.count(), 0);
    assert!(!hello_enabled(&away).await);
    assert!(away.unlock_system(0).await.is_err());
    assert!(hello_enabled(&home).await);
    home.unlock_system(0).await.unwrap();

    // A password change keeps the credentials of every computer.
    home.change_password(PASSWORD, "a different strong password")
        .await
        .unwrap();
    home.lock().await;
    home.unlock_system(0).await.unwrap();
    home.reset().await.unwrap();
    assert_eq!(home_keys.count(), 0);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn hello_stands_in_for_the_password_and_a_lost_key_does_not_jam_the_switch() {
    let dir = std::env::temp_dir().join(format!("ftpeach-vault-hello-{}", uuid::Uuid::new_v4()));
    let (vault, keys) = computer(&dir);
    vault.setup(PASSWORD).await.unwrap();
    vault.enable_system_unlock(0).await.unwrap();
    // Windows Hello in place of the master password: open, and locked.
    vault.verify_system(0).await.unwrap();
    vault.lock().await;
    vault.verify_system(0).await.unwrap();
    assert!(vault.is_unlocked().await, "a locked vault is opened by it");
    keys.lose_everything();

    assert!(vault.verify_system(0).await.is_err());
    assert!(!hello_enabled(&vault).await);
    vault.disable_system_unlock().await.unwrap();
    vault.enable_system_unlock(0).await.unwrap();
    assert!(hello_enabled(&vault).await);
    vault.lock().await;
    vault.unlock_system(0).await.unwrap();
    vault.reset().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn the_single_credential_of_earlier_versions_is_still_read() {
    let dir = std::env::temp_dir().join(format!("ftpeach-vault-hello-{}", uuid::Uuid::new_v4()));
    let (vault, _keys) = computer(&dir);
    vault.setup(PASSWORD).await.unwrap();
    vault.enable_system_unlock(0).await.unwrap();
    vault.lock().await;
    // The file as an earlier version wrote it.
    let mut file: serde_json::Value =
        serde_json::from_slice(&std::fs::read(vault.metadata_path()).unwrap()).unwrap();
    let entry = file["systemUnlocks"][0].take();
    file.as_object_mut().unwrap().remove("systemUnlocks");
    file["systemUnlock"] = entry;
    std::fs::write(vault.metadata_path(), serde_json::to_vec(&file).unwrap()).unwrap();

    assert!(hello_enabled(&vault).await);
    vault.unlock_system(0).await.unwrap();
    // The next write stores it in the list.
    vault
        .change_password(PASSWORD, "a different strong password")
        .await
        .unwrap();
    let file: serde_json::Value =
        serde_json::from_slice(&std::fs::read(vault.metadata_path()).unwrap()).unwrap();
    assert!(file.get("systemUnlock").is_none());
    assert_eq!(file["systemUnlocks"].as_array().unwrap().len(), 1);
    vault.reset().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

/// A vault FTPeach 0.5.1 wrote with Stronghold 2.1 (test KDF parameters),
/// copied to a fresh folder, and the computer whose Windows Hello it knows.
/// `hello-key-name.txt` names that computer's key.
fn vault_of_0_5() -> (PathBuf, Vault, Arc<ComputerKeys>) {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/security/testdata/vault-0.5.1");
    let dir = std::env::temp_dir().join(format!("ftpeach-vault-0.5-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    for name in ["vault.hold", "vault.json"] {
        std::fs::copy(fixture.join(name), dir.join(name)).unwrap();
    }
    let (vault, keys) = computer(&dir);
    let credential = std::fs::read_to_string(fixture.join("hello-key-name.txt")).unwrap();
    keys.keys
        .lock()
        .unwrap()
        .insert(credential.trim().to_owned());
    (dir, vault, keys)
}

/// What the 0.5.1 fixture holds: 80 incompressible kilobyte keys, which take
/// the snapshot past one 64 KiB age chunk, and a few short secrets.
async fn holds_what_0_5_saved(vault: &Vault) {
    for i in 0..80u32 {
        let mut expected = vec![0u8; 1000];
        let mut x = i.wrapping_mul(2654435761).wrapping_add(1);
        for byte in &mut expected {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            *byte = x as u8;
        }
        let site = format!("site-{i}");
        let value = vault.get_secret(&site, "privateKey").await.unwrap();
        assert_eq!(value.as_deref(), Some(&expected), "{site}");
    }
    let secret = |site: &'static str| async move {
        vault
            .get_secret(site, "password")
            .await
            .unwrap()
            .unwrap()
            .to_vec()
    };
    assert_eq!(
        secret("site-1").await,
        "\u{43f}\u{430}\u{440}\u{43e}\u{43b}\u{44c}-secret-value".as_bytes()
    );
    assert_eq!(secret("site-2").await, [b'a'; 300]);
    assert_eq!(secret("site-3").await, b"");
    assert_eq!(
        vault
            .get_proxy_password()
            .await
            .unwrap()
            .unwrap()
            .as_slice(),
        b"proxy-secret"
    );
    assert!(
        vault
            .get_secret("site-1", "keyPassphrase")
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn a_vault_of_0_5_moves_to_the_new_file_on_its_first_unlock() {
    let (dir, vault, _keys) = vault_of_0_5();
    let snapshot = std::fs::read(dir.join("vault.hold")).unwrap();
    assert!(vault.is_configured() && !vault.is_damaged());
    assert!(vault.status().await.system_unlock_enabled);
    assert!(vault.unlock("wrong password").await.is_err());
    assert!(
        !vault.data_path().exists(),
        "a refused password moves nothing"
    );

    vault.unlock(PASSWORD).await.unwrap();
    holds_what_0_5_saved(&vault).await;
    assert!(vault.data_path().is_file());
    assert!(!dir.join("vault.hold").exists());
    assert_eq!(
        std::fs::read(dir.join("vault.hold.backup")).unwrap(),
        snapshot
    );
    assert!(vault.is_configured() && !vault.is_damaged());

    // From the new file now, by password and by Windows Hello alike.
    vault.lock().await;
    vault.unlock(PASSWORD).await.unwrap();
    holds_what_0_5_saved(&vault).await;
    vault.lock().await;
    vault.unlock_system(0).await.unwrap();
    holds_what_0_5_saved(&vault).await;

    // Starting over removes the backup with the rest.
    vault.reset().await.unwrap();
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn windows_hello_alone_moves_a_vault_of_0_5() {
    let (dir, vault, _keys) = vault_of_0_5();
    vault.unlock_system(0).await.unwrap();
    holds_what_0_5_saved(&vault).await;
    assert!(vault.data_path().is_file());
    assert!(dir.join("vault.hold.backup").is_file());
    vault.lock().await;
    let _ = std::fs::remove_dir_all(dir);
}

/// A move cut short after `vault.dat` was written: the new file is the
/// vault, and the snapshot left beside it is set aside at the next unlock.
#[tokio::test]
async fn a_move_cut_short_keeps_the_new_file_and_finishes() {
    let (dir, vault, _keys) = vault_of_0_5();
    let snapshot = std::fs::read(dir.join("vault.hold")).unwrap();
    vault.unlock(PASSWORD).await.unwrap();
    vault
        .apply_secret_updates(&[SecretUpdate::Set {
            site_id: "site-1",
            field: "password",
            value: b"changed after the move",
        }])
        .await
        .unwrap();
    vault.lock().await;
    std::fs::write(dir.join("vault.hold"), &snapshot).unwrap();
    std::fs::remove_file(dir.join("vault.hold.backup")).unwrap();

    vault.unlock(PASSWORD).await.unwrap();
    assert_eq!(
        vault
            .get_secret("site-1", "password")
            .await
            .unwrap()
            .unwrap()
            .as_slice(),
        b"changed after the move"
    );
    assert!(!dir.join("vault.hold").exists());
    assert!(dir.join("vault.hold.backup").is_file());
    vault.lock().await;
    let _ = std::fs::remove_dir_all(dir);
}

/// 0.6 moved the vault, 0.5 came back and set one up anew, then 0.6 again:
/// the old vault.dat does not open with the new key, the new snapshot does.
#[tokio::test]
async fn a_vault_set_up_again_by_0_5_replaces_a_stale_new_file() {
    let (dir, vault, _keys) = vault_of_0_5();
    let mut stale = Secrets::new();
    stale.insert(
        b"site:site-1:password".to_vec(),
        zeroize::Zeroizing::new(b"stale".to_vec()),
    );
    std::fs::write(
        vault.data_path(),
        crate::security::vault_file::seal(&stale, &[7; 32]).unwrap(),
    )
    .unwrap();

    vault.unlock(PASSWORD).await.unwrap();
    holds_what_0_5_saved(&vault).await;
    assert!(!dir.join("vault.hold").exists());
    assert!(dir.join("vault.hold.backup").is_file());
    vault.lock().await;
    vault.unlock(PASSWORD).await.unwrap();
    holds_what_0_5_saved(&vault).await;
    vault.lock().await;
    let _ = std::fs::remove_dir_all(dir);
}

/// A damaged 0.5 snapshot does not open, is not a wrong password, and is
/// left exactly as it was, with nothing written beside it.
#[tokio::test]
async fn a_damaged_vault_of_0_5_fails_closed_and_stays_as_it_was() {
    let (dir, vault, _keys) = vault_of_0_5();
    let mut snapshot = std::fs::read(dir.join("vault.hold")).unwrap();
    let middle = snapshot.len() / 2;
    snapshot[middle] ^= 1;
    std::fs::write(dir.join("vault.hold"), &snapshot).unwrap();

    let error = vault.unlock(PASSWORD).await.unwrap_err();
    assert!(!is_refused(&error));
    assert!(vault.unlock_system(0).await.is_err());
    assert!(!vault.is_unlocked().await);
    assert!(!vault.data_path().exists());
    assert!(!dir.join("vault.hold.backup").exists());
    assert_eq!(std::fs::read(dir.join("vault.hold")).unwrap(), snapshot);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn the_list_of_computers_is_bounded_and_the_oldest_gives_way() {
    let dir = std::env::temp_dir().join(format!("ftpeach-vault-hello-{}", uuid::Uuid::new_v4()));
    let (first, _first_keys) = computer(&dir);
    first.setup(PASSWORD).await.unwrap();
    first.enable_system_unlock(0).await.unwrap();
    first.lock().await;
    for _ in 0..MAX_SYSTEM_UNLOCKS {
        let (next, _next_keys) = computer(&dir);
        next.unlock(PASSWORD).await.unwrap();
        next.enable_system_unlock(0).await.unwrap();
        assert!(hello_enabled(&next).await);
        next.lock().await;
    }
    let metadata = first.read_metadata().await.unwrap();
    assert_eq!(metadata.system_unlocks.len(), MAX_SYSTEM_UNLOCKS);
    // The first computer falls back to the master password.
    assert!(!hello_enabled(&first).await);
    first.unlock(PASSWORD).await.unwrap();
    first.reset().await.unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn cross_platform_windows_hello_and_touch_id_coexist() {
    let dir = std::env::temp_dir().join(format!("ftpeach-vault-cross-{}", uuid::Uuid::new_v4()));
    let win_keys = Arc::new(ComputerKeys::with_scheme(
        crate::security::system_unlock::HELLO_SCHEME,
    ));
    let mac_keys = Arc::new(ComputerKeys::with_scheme(
        crate::security::system_unlock::TOUCH_ID_SCHEME,
    ));
    let win = Vault::with_keys(dir.clone(), win_keys.clone());
    let mac = Vault::with_keys(dir.clone(), mac_keys.clone());

    win.setup(PASSWORD).await.unwrap();
    win.enable_system_unlock(0).await.unwrap();

    assert!(win.status().await.system_unlock_enabled);
    assert!(!mac.status().await.system_unlock_enabled);

    // On macOS, unlock with master password and enable Touch ID
    mac.unlock(PASSWORD).await.unwrap();
    mac.enable_system_unlock(0).await.unwrap();

    assert!(win.status().await.system_unlock_enabled);
    assert!(mac.status().await.system_unlock_enabled);

    // Both can unlock using their respective system credentials
    win.lock().await;
    mac.lock().await;
    assert!(win.unlock_system(0).await.is_ok());
    assert!(mac.unlock_system(0).await.is_ok());

    // Disabling on Mac revokes Mac credential but leaves Windows intact
    mac.disable_system_unlock().await.unwrap();
    assert!(!mac.status().await.system_unlock_enabled);
    assert!(win.status().await.system_unlock_enabled);

    win.lock().await;
    assert!(win.unlock_system(0).await.is_ok());
}

#[tokio::test]
async fn setup_and_change_password_advance_lock_epoch() {
    let dir = std::env::temp_dir().join(format!("ftpeach-vault-epoch-{}", uuid::Uuid::new_v4()));
    let vault = Vault::new(dir.clone());
    let e0 = vault.lock_epoch();

    vault.setup(PASSWORD).await.unwrap();
    let e1 = vault.lock_epoch();
    assert!(e1 > e0);

    // Failed password change leaves lock_epoch unchanged.
    assert!(
        vault
            .change_password("wrong password here", "new correct horse battery")
            .await
            .is_err()
    );
    assert_eq!(vault.lock_epoch(), e1);

    // Successful password change advances lock_epoch.
    vault
        .change_password(PASSWORD, "new correct horse battery")
        .await
        .unwrap();
    assert!(vault.lock_epoch() > e1);

    vault.lock().await;
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn enable_system_unlock_releases_state_lock_and_revokes_if_locked_mid_prompt() {
    use std::sync::{Mutex, mpsc};

    struct BlockingKeys {
        started: Mutex<Option<mpsc::Sender<()>>>,
        release: Mutex<Option<mpsc::Receiver<()>>>,
        registered: Mutex<Vec<String>>,
        revoked: Mutex<Vec<String>>,
    }

    impl crate::security::system_unlock::Keys for BlockingKeys {
        fn exists(&self, _name: &str) -> bool {
            false
        }
        fn register(&self, name: &str, plaintext: &[u8], _hwnd: isize) -> Result<Vec<u8>> {
            self.registered.lock().unwrap().push(name.to_owned());
            if let Some(tx) = self.started.lock().unwrap().take() {
                let _ = tx.send(());
            }
            if let Some(rx) = self.release.lock().unwrap().take() {
                let _ = rx.recv();
            }
            Ok(plaintext.to_vec())
        }
        fn unwrap(&self, _name: &str, ciphertext: &[u8], _hwnd: isize) -> Result<Vec<u8>> {
            Ok(ciphertext.to_vec())
        }
        fn revoke(&self, name: &str) -> Result<()> {
            self.revoked.lock().unwrap().push(name.to_owned());
            Ok(())
        }
    }

    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let keys = Arc::new(BlockingKeys {
        started: Mutex::new(Some(started_tx)),
        release: Mutex::new(Some(release_rx)),
        registered: Mutex::new(Vec::new()),
        revoked: Mutex::new(Vec::new()),
    });

    let dir = std::env::temp_dir().join(format!("ftpeach-vault-nonblock-{}", uuid::Uuid::new_v4()));
    let vault = Vault::with_keys(dir.clone(), keys.clone());
    vault.setup(PASSWORD).await.unwrap();

    let enable_task = {
        let vault = vault.clone();
        tokio::spawn(async move { vault.enable_system_unlock(0).await })
    };

    // Wait until Keys::register is actively blocking on the OS prompt.
    tokio::task::spawn_blocking(move || {
        started_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
    })
    .await
    .unwrap();

    // Vault state must remain responsive while the OS prompt is open.
    let unlocked = tokio::time::timeout(std::time::Duration::from_secs(1), vault.is_unlocked())
        .await
        .expect("is_unlocked must not block on enable_system_unlock");
    assert!(unlocked);

    // Locking while the prompt is open must succeed immediately.
    tokio::time::timeout(std::time::Duration::from_secs(1), vault.lock())
        .await
        .expect("lock must not block on enable_system_unlock");

    // Let the OS prompt return; enable_system_unlock must fail and revoke the credential.
    release_tx.send(()).unwrap();
    let error = enable_task.await.unwrap().unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&error).code,
        crate::ipc::ErrorCode::VaultLocked
    );

    let registered = keys.registered.lock().unwrap().clone();
    let revoked = keys.revoked.lock().unwrap().clone();
    assert_eq!(registered.len(), 1);
    assert_eq!(revoked, registered);
    assert!(
        vault
            .read_metadata()
            .await
            .unwrap()
            .system_unlocks
            .is_empty()
    );

    let _ = std::fs::remove_dir_all(dir);
}

#[cfg(windows)]
#[tokio::test]
async fn atomic_write_retries_transient_sharing_violation() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

    let dir = std::env::temp_dir().join(format!("ftpeach-vault-retry-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join("vault.json");
    std::fs::write(&target, b"old").unwrap();

    // Open without FILE_SHARE_DELETE so MoveFileExW fails with ERROR_SHARING_VIOLATION / ACCESS_DENIED
    // until the handle closes.
    let held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
        .open(&target)
        .unwrap();

    let tmp = Vault::temporary_path(&target);
    let releaser = tokio::spawn(async move {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        while !tmp.exists() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        // Hold briefly past write_synced so the first MoveFileExW hits the sharing violation.
        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
        drop(held);
    });

    Vault::atomic_write(&target, b"new").await.unwrap();
    releaser.await.unwrap();

    assert_eq!(std::fs::read(&target).unwrap(), b"new");
    assert!(!Vault::temporary_path(&target).exists());
    let _ = std::fs::remove_dir_all(dir);
}

#[cfg(windows)]
#[tokio::test]
async fn atomic_write_cleans_up_temp_file_when_target_stays_locked() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

    let dir = std::env::temp_dir().join(format!("ftpeach-vault-locked-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join("vault.json");
    std::fs::write(&target, b"original").unwrap();

    let _held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
        .open(&target)
        .unwrap();

    assert!(Vault::atomic_write(&target, b"new").await.is_err());
    assert_eq!(std::fs::read(&target).unwrap(), b"original");
    assert!(!Vault::temporary_path(&target).exists());
    drop(_held);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn lock_state_makes_zero_system_unlock_calls() {
    let dir =
        std::env::temp_dir().join(format!("ftpeach-vault-lock-state-{}", uuid::Uuid::new_v4()));
    let keys = Arc::new(ComputerKeys::with_availability(true));
    let vault = Vault::with_keys(dir.clone(), keys.clone());

    assert_eq!(
        vault.lock_state().await,
        VaultLockState {
            configured: false,
            locked: true,
        }
    );
    vault.setup(PASSWORD).await.unwrap();
    vault.enable_system_unlock(0).await.unwrap();
    let available_before = keys
        .available_calls
        .load(std::sync::atomic::Ordering::SeqCst);
    let exists_before = keys.exists_calls.load(std::sync::atomic::Ordering::SeqCst);

    assert_eq!(
        vault.lock_state().await,
        VaultLockState {
            configured: true,
            locked: false,
        }
    );
    vault.lock().await;
    assert_eq!(
        vault.lock_state().await,
        VaultLockState {
            configured: true,
            locked: true,
        }
    );
    assert_eq!(
        keys.available_calls
            .load(std::sync::atomic::Ordering::SeqCst),
        available_before
    );
    assert_eq!(
        keys.exists_calls.load(std::sync::atomic::Ordering::SeqCst),
        exists_before
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "current_thread")]
async fn status_offloads_system_unlock_to_blocking_pool_and_skips_metadata_when_unconfigured() {
    let async_thread = std::thread::current().id();
    let dir = std::env::temp_dir().join(format!(
        "ftpeach-vault-status-blocking-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let keys = Arc::new(ComputerKeys::with_availability(false));
    let vault = Vault::with_keys(dir.clone(), keys.clone());

    // Damaged lone vault.json (unconfigured): must skip reading vault.json and skip keys.exists().
    std::fs::write(vault.metadata_path(), vec![b' '; 65 * 1024]).unwrap();
    let unconfigured = vault.status().await;
    assert!(!unconfigured.configured);
    assert!(unconfigured.damaged);
    assert!(unconfigured.locked);
    assert!(!unconfigured.system_unlock_available);
    assert!(!unconfigured.system_unlock_enabled);
    assert_eq!(
        keys.available_calls
            .load(std::sync::atomic::Ordering::SeqCst),
        1
    );
    assert_eq!(
        keys.exists_calls.load(std::sync::atomic::Ordering::SeqCst),
        0
    );
    assert!(
        keys.available_threads
            .lock()
            .unwrap()
            .iter()
            .all(|&id| id != async_thread),
        "keys.available() must run on a Tokio blocking thread"
    );

    // Configured vault with unavailable TPM/Hello still checks keys.exists() off the async thread.
    let _ = std::fs::remove_file(vault.metadata_path());
    vault.setup(PASSWORD).await.unwrap();
    vault.enable_system_unlock(0).await.unwrap();
    keys.available_threads.lock().unwrap().clear();
    keys.exists_threads.lock().unwrap().clear();

    let unavailable = vault.status().await;
    assert!(unavailable.configured);
    assert!(!unavailable.damaged);
    assert!(!unavailable.locked);
    assert!(!unavailable.system_unlock_available);
    assert!(unavailable.system_unlock_enabled);
    assert!(
        keys.available_threads
            .lock()
            .unwrap()
            .iter()
            .all(|&id| id != async_thread)
    );
    assert!(
        !keys.exists_threads.lock().unwrap().is_empty()
            && keys
                .exists_threads
                .lock()
                .unwrap()
                .iter()
                .all(|&id| id != async_thread),
        "keys.exists() must run on a Tokio blocking thread"
    );

    // When TPM/Hello becomes available, status reports both flags true.
    keys.available
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let available = vault.status().await;
    assert!(available.system_unlock_available);
    assert!(available.system_unlock_enabled);
    let _ = std::fs::remove_dir_all(dir);
}
