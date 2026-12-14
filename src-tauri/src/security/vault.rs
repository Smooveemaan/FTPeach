use super::{stronghold_snapshot, stronghold_snapshot::Secrets, vault_file};
use crate::security::system_unlock::Keys;
use anyhow::{Context, Result, bail};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, KeyInit},
};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::sync::Mutex;
use zeroize::Zeroizing;

/// The entry a Stronghold snapshot carried to tell a right key from a wrong
/// one; the current file's authentication does that, so it is not moved.
const CHECK_KEY: &[u8] = b"vault-format";
const CHECK_VALUE: &[u8] = b"ftpeach-v1";
const PROXY_PASSWORD_KEY: &[u8] = b"settings:proxyPassword";
#[cfg(not(test))]
const KDF_MEMORY_KIB: u32 = 64 * 1024;
#[cfg(test)]
const KDF_MEMORY_KIB: u32 = 1024;
#[cfg(not(test))]
const KDF_ITERATIONS: u32 = 3;
#[cfg(test)]
const KDF_ITERATIONS: u32 = 1;
const KDF_PARALLELISM: u32 = 1;
const MIN_MASTER_PASSWORD_CHARS: usize = 12;

/// The credential was checked and refused: the one failure that counts
/// against the user. Anything else, such as a vault file that cannot be
/// read or written, is reported as itself.
pub(crate) fn refused() -> anyhow::Error {
    crate::ipc::CommandError::new(
        crate::ipc::ErrorCode::VaultAuthFailed,
        "Incorrect master password",
    )
    .into()
}

/// A vault failure that is not a refused password, as the user sees it: a
/// cause the system named stays, anything else is the vault files.
pub(crate) fn failure(error: &anyhow::Error) -> crate::ipc::CommandError {
    let mut typed = crate::ipc::CommandError::from_anyhow(error);
    if typed.code == crate::ipc::ErrorCode::Internal {
        typed.code = crate::ipc::ErrorCode::VaultUnreadable;
        typed.message = "The password vault could not be read or saved".into();
    }
    typed
}

pub(crate) fn is_refused(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<crate::ipc::CommandError>()
        .is_some_and(|error| error.code == crate::ipc::ErrorCode::VaultAuthFailed)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultLockState {
    pub configured: bool,
    pub locked: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    pub configured: bool,
    pub locked: bool,
    pub system_unlock_available: bool,
    pub system_unlock_enabled: bool,
    /// Only one of the vault's two files is there, so it cannot be opened
    /// and a new one cannot be set up until the user starts over.
    pub damaged: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultMetadata {
    version: u8,
    kdf: KdfMetadata,
    wrapped_key: String,
    nonce: String,
    /// The single credential earlier versions kept. Read into
    /// `system_unlocks` and never written again.
    #[serde(default, skip_serializing)]
    system_unlock: Option<SystemUnlockMetadata>,
    /// One Windows Hello credential per computer the vault was enabled on.
    /// The private key of each stays in that computer's key store, so an
    /// entry is this computer's when its key can be opened here.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    system_unlocks: Vec<SystemUnlockMetadata>,
}

/// Each credential is about half a kilobyte and `vault.json` is read whole
/// under a size budget, so the list is bounded. Past the bound the oldest
/// entry gives way; its computer opens the vault with the master password
/// until Windows Hello is enabled there again.
const MAX_SYSTEM_UNLOCKS: usize = 8;

impl VaultMetadata {
    /// The Windows Hello credential whose key this computer holds.
    fn system_unlock_here(&self, keys: &dyn Keys) -> Option<&SystemUnlockMetadata> {
        self.system_unlocks
            .iter()
            .find(|entry| entry.scheme == keys.scheme() && keys.exists(&entry.credential))
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SystemUnlockMetadata {
    #[serde(default)]
    scheme: String,
    credential: String,
    wrapped_key: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KdfMetadata {
    algorithm: String,
    version: u8,
    memory_kib: u32,
    iterations: u32,
    parallelism: u32,
    salt: String,
}

struct UnlockedVault {
    secrets: Secrets,
    data_key: Zeroizing<Vec<u8>>,
}

#[derive(Clone)]
pub struct Vault {
    dir: PathBuf,
    /// Serializes read-modify-write and removal of vault.json. Always acquired
    /// before `state` whenever both locks are needed.
    metadata_lock: Arc<Mutex<()>>,
    state: Arc<Mutex<Option<UnlockedVault>>>,
    /// Advances on every lock, setup, or password change so stale prompts expire.
    lock_epoch: Arc<AtomicU64>,
    /// Wakes watchers (such as `vault_auto_lock`) when the vault becomes unlocked.
    unlocked_notify: Arc<tokio::sync::Notify>,
    keys: Arc<dyn Keys>,
}

pub enum SecretUpdate<'a> {
    Set {
        site_id: &'a str,
        field: &'a str,
        value: &'a [u8],
    },
    Delete {
        site_id: &'a str,
        field: &'a str,
    },
    /// The global proxy password, which belongs to no saved site.
    SetProxyPassword {
        value: &'a [u8],
    },
    DeleteProxyPassword,
}

impl SecretUpdate<'_> {
    fn key(&self) -> Vec<u8> {
        match self {
            Self::Set { site_id, field, .. } | Self::Delete { site_id, field } => {
                Vault::secret_key(site_id, field)
            }
            Self::SetProxyPassword { .. } | Self::DeleteProxyPassword => {
                PROXY_PASSWORD_KEY.to_vec()
            }
        }
    }
}

impl Vault {
    pub(crate) fn validate_new_password(password: &str) -> Result<()> {
        if password.chars().count() < MIN_MASTER_PASSWORD_CHARS {
            return Err(crate::ipc::CommandError::new(
                crate::ipc::ErrorCode::InvalidInput,
                format!(
                    "master password must contain at least {MIN_MASTER_PASSWORD_CHARS} characters"
                ),
            )
            .into());
        }
        Ok(())
    }

    pub fn new(dir: PathBuf) -> Self {
        Self::with_keys(dir, Arc::new(crate::security::system_unlock::PlatformKeys))
    }

    pub(crate) fn with_keys(dir: PathBuf, keys: Arc<dyn Keys>) -> Self {
        Self {
            dir,
            metadata_lock: Arc::new(Mutex::new(())),
            state: Arc::new(Mutex::new(None)),
            lock_epoch: Arc::default(),
            unlocked_notify: Arc::new(tokio::sync::Notify::new()),
            keys,
        }
    }

    pub(crate) fn unlocked_notified(&self) -> tokio::sync::futures::Notified<'_> {
        self.unlocked_notify.notified()
    }

    /// How many times the vault has been locked since start.
    pub fn lock_epoch(&self) -> u64 {
        self.lock_epoch.load(Ordering::SeqCst)
    }

    fn data_path(&self) -> PathBuf {
        self.dir.join("vault.dat")
    }
    /// The Stronghold snapshot of 0.5 and earlier, until the first unlock
    /// moves its secrets into `vault.dat`.
    fn legacy_path(&self) -> PathBuf {
        self.dir.join("vault.hold")
    }
    /// Where the moved snapshot stays, opened by the same key, in case.
    fn legacy_backup_path(&self) -> PathBuf {
        self.dir.join("vault.hold.backup")
    }
    fn metadata_path(&self) -> PathBuf {
        self.dir.join("vault.json")
    }

    fn secret_key(site_id: &str, field: &str) -> Vec<u8> {
        format!("site:{site_id}:{field}").into_bytes()
    }

    fn has_secrets_file(&self) -> bool {
        self.data_path().is_file() || self.legacy_path().is_file()
    }

    pub fn is_configured(&self) -> bool {
        self.has_secrets_file() && self.metadata_path().is_file()
    }

    pub fn is_damaged(&self) -> bool {
        self.has_secrets_file() != self.metadata_path().is_file()
    }

    pub async fn is_unlocked(&self) -> bool {
        self.state.lock().await.is_some()
    }

    /// Lightweight lock indicator for the main window: avoids querying TPM,
    /// Windows Hello, Touch ID or Keychain and avoids reading `vault.json`.
    pub async fn lock_state(&self) -> VaultLockState {
        VaultLockState {
            configured: self.is_configured(),
            locked: self.state.lock().await.is_none(),
        }
    }

    pub async fn status(&self) -> VaultStatus {
        let has_secrets = self.has_secrets_file();
        let has_metadata = self.metadata_path().is_file();
        let configured = has_secrets && has_metadata;
        let damaged = has_secrets != has_metadata;
        let locked = self.state.lock().await.is_none();
        let metadata = if configured {
            self.read_metadata().await.ok()
        } else {
            None
        };
        let keys = Arc::clone(&self.keys);
        let (system_unlock_available, system_unlock_enabled) =
            tokio::task::spawn_blocking(move || {
                // Platform credentials are deliberately not claimed until a real
                // user-presence implementation is registered.
                let available = keys.available();
                // Enabled means enabled on this computer: a vault carried here
                // from another one opens with the master password until Windows
                // Hello is switched on here too.
                let enabled = metadata
                    .as_ref()
                    .is_some_and(|metadata| metadata.system_unlock_here(&*keys).is_some());
                (available, enabled)
            })
            .await
            .unwrap_or_else(|error| {
                log::warn!("vault status system unlock probe failed: {error}");
                (false, false)
            });
        VaultStatus {
            configured,
            locked,
            system_unlock_available,
            system_unlock_enabled,
            damaged,
        }
    }

    fn argon2(meta: &KdfMetadata) -> Result<Argon2<'static>> {
        if meta.algorithm != "argon2id" || meta.version != 1 {
            bail!("unsupported vault KDF");
        }
        if meta.memory_kib > 64 * 1024 || meta.iterations > 3 || meta.parallelism != 1 {
            bail!("vault KDF parameters exceed the supported version 1 budget");
        }
        let params = Params::new(meta.memory_kib, meta.iterations, meta.parallelism, Some(32))
            .map_err(|error| anyhow::anyhow!("invalid vault KDF parameters: {error}"))?;
        Ok(Argon2::new(Algorithm::Argon2id, Version::V0x13, params))
    }

    async fn derive_wrapping_key(password: &str, meta: &KdfMetadata) -> Result<Zeroizing<Vec<u8>>> {
        Self::argon2(meta)?;
        let password = Zeroizing::new(password.to_owned());
        let meta = meta.clone();
        super::kdf_executor::run(move || Self::derive_wrapping_key_blocking(&password, &meta)).await
    }

    fn derive_wrapping_key_blocking(
        password: &str,
        meta: &KdfMetadata,
    ) -> Result<Zeroizing<Vec<u8>>> {
        let salt = BASE64.decode(&meta.salt).context("invalid vault salt")?;
        let mut key = Zeroizing::new(vec![0u8; 32]);
        Self::argon2(meta)?
            .hash_password_into(password.as_bytes(), &salt, &mut key)
            .map_err(|error| anyhow::anyhow!("deriving vault key: {error}"))?;
        Ok(key)
    }

    async fn unwrap_data_key(
        password: &str,
        metadata: &VaultMetadata,
    ) -> Result<Zeroizing<Vec<u8>>> {
        let wrapping_key = Self::derive_wrapping_key(password, &metadata.kdf).await?;
        let nonce = BASE64
            .decode(&metadata.nonce)
            .context("invalid vault nonce")?;
        let wrapped = BASE64
            .decode(&metadata.wrapped_key)
            .context("invalid wrapped vault key")?;
        if nonce.len() != 24 {
            bail!("invalid vault nonce");
        }
        let nonce = XNonce::try_from(nonce.as_slice())
            .map_err(|_| anyhow::anyhow!("invalid vault nonce"))?;
        let cipher = XChaCha20Poly1305::new_from_slice(&wrapping_key)
            .map_err(|_| anyhow::anyhow!("invalid wrapping key"))?;
        let plain = cipher
            .decrypt(&nonce, wrapped.as_ref())
            .map_err(|_| refused())?;
        if plain.len() != 32 {
            bail!("invalid vault key");
        }
        Ok(Zeroizing::new(plain))
    }

    async fn make_metadata(password: &str, data_key: &[u8]) -> Result<VaultMetadata> {
        let mut salt = [0u8; 16];
        let mut nonce = [0u8; 24];
        getrandom::fill(&mut salt).context("generating KDF salt")?;
        getrandom::fill(&mut nonce).context("generating wrapping nonce")?;
        let kdf = KdfMetadata {
            algorithm: "argon2id".into(),
            version: 1,
            memory_kib: KDF_MEMORY_KIB,
            iterations: KDF_ITERATIONS,
            parallelism: KDF_PARALLELISM,
            salt: BASE64.encode(salt),
        };
        let wrapping_key = Self::derive_wrapping_key(password, &kdf).await?;
        let cipher = XChaCha20Poly1305::new_from_slice(&wrapping_key)
            .map_err(|_| anyhow::anyhow!("invalid wrapping key"))?;
        let nonce = XNonce::try_from(nonce.as_slice())
            .map_err(|_| anyhow::anyhow!("invalid wrapping nonce"))?;
        let wrapped = cipher
            .encrypt(&nonce, data_key)
            .map_err(|_| anyhow::anyhow!("wrapping vault key"))?;
        Ok(VaultMetadata {
            version: 1,
            kdf,
            wrapped_key: BASE64.encode(wrapped),
            nonce: BASE64.encode(nonce.as_slice()),
            system_unlock: None,
            system_unlocks: Vec::new(),
        })
    }

    async fn read_metadata(&self) -> Result<VaultMetadata> {
        use tokio::io::AsyncReadExt;
        const MAX_METADATA_BYTES: u64 = 64 * 1024;
        let file = tokio::fs::File::open(self.metadata_path())
            .await
            .context("reading vault metadata")?;
        let mut raw = Vec::new();
        file.take(MAX_METADATA_BYTES + 1)
            .read_to_end(&mut raw)
            .await?;
        anyhow::ensure!(
            raw.len() as u64 <= MAX_METADATA_BYTES,
            "vault metadata exceeds size budget"
        );
        let mut metadata: VaultMetadata =
            serde_json::from_slice(&raw).context("invalid vault metadata")?;
        anyhow::ensure!(metadata.version == 1, "unsupported vault metadata version");
        metadata
            .system_unlocks
            .extend(metadata.system_unlock.take());
        Self::argon2(&metadata.kdf)?;
        Ok(metadata)
    }

    /// The temporary file keeps the full name (`vault.json.<pid>.tmp`) so the
    /// two vault files never share one.
    fn temporary_path(path: &Path) -> PathBuf {
        let mut name = path.as_os_str().to_owned();
        name.push(format!(".{}.tmp", std::process::id()));
        name.into()
    }

    async fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
        let tmp = Self::temporary_path(path);
        crate::store::write_synced(&tmp, bytes)
            .await
            .context("writing vault temporary file")?;
        if let Err(error) = Self::replace_file_with_retry(&tmp, path).await {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(error).context("committing vault file");
        }
        Ok(())
    }

    /// Retries transient Windows sharing/access errors (`ERROR_SHARING_VIOLATION`
    /// = 32, `ERROR_LOCK_VIOLATION` = 33, `ERROR_ACCESS_DENIED` = 5) while a
    /// scanner or indexer briefly holds the temp or target file.
    async fn replace_file_with_retry(source: &Path, destination: &Path) -> Result<()> {
        const DELAYS_MS: [u64; 5] = [25, 50, 100, 200, 400];
        let mut attempt = 0;
        loop {
            match Self::replace_file(source, destination) {
                Ok(()) => return Ok(()),
                Err(error)
                    if cfg!(windows)
                        && attempt < DELAYS_MS.len()
                        && (matches!(error.raw_os_error(), Some(32 | 33))
                            || error.kind() == std::io::ErrorKind::PermissionDenied) =>
                {
                    tokio::time::sleep(std::time::Duration::from_millis(DELAYS_MS[attempt])).await;
                    attempt += 1;
                }
                Err(error) => return Err(error).context("replacing file"),
            }
        }
    }

    #[cfg(windows)]
    fn replace_file(source: &Path, destination: &Path) -> std::io::Result<()> {
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::Storage::FileSystem::{
            MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
        };
        use windows::core::PCWSTR;

        let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let destination: Vec<u16> = destination
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        // SAFETY: both buffers are NUL-terminated and live through the call.
        unsafe {
            MoveFileExW(
                PCWSTR(source.as_ptr()),
                PCWSTR(destination.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        }
        .map_err(|error| std::io::Error::from_raw_os_error(error.code().0 & 0xFFFF))
    }

    #[cfg(not(windows))]
    fn replace_file(source: &Path, destination: &Path) -> std::io::Result<()> {
        std::fs::rename(source, destination)
    }

    async fn commit(&self, secrets: &Secrets, data_key: &[u8]) -> Result<()> {
        let path = self.data_path();
        let result = Self::atomic_write(&path, &vault_file::seal(secrets, data_key)?).await;
        if result.is_err() {
            let _ = std::fs::remove_file(Self::temporary_path(&path));
        }
        result
    }

    /// The secrets the data key opens. The first time after 0.5 they are
    /// read from the Stronghold snapshot and written to `vault.dat`, and the
    /// snapshot is then set aside; a move cut short is finished here too.
    async fn load(&self, data_key: &[u8]) -> Result<Secrets> {
        let secrets = match tokio::fs::read(self.data_path()).await {
            Ok(file) => match vault_file::open(&file, data_key) {
                Ok(secrets) => secrets,
                // A vault.dat of an earlier 0.6 run beside a vault 0.5 set up
                // again after a downgrade: the snapshot is the vault now.
                Err(_) if self.legacy_path().is_file() => self.move_legacy(data_key).await?,
                Err(error) => return Err(error),
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                self.move_legacy(data_key).await?
            }
            Err(error) => return Err(error).context("reading vault"),
        };
        if self.legacy_path().is_file() {
            // vault.dat is the vault from here on: a snapshot left in place
            // is retried at the next unlock and changes nothing meanwhile.
            let _ = Self::replace_file_with_retry(&self.legacy_path(), &self.legacy_backup_path())
                .await;
        }
        Ok(secrets)
    }

    /// The Stronghold snapshot's secrets, written to `vault.dat`.
    async fn move_legacy(&self, data_key: &[u8]) -> Result<Secrets> {
        let old = tokio::fs::read(self.legacy_path())
            .await
            .context("reading vault")?;
        let mut secrets = stronghold_snapshot::read(&old, data_key)
            .context("reading the vault of an earlier version")?;
        anyhow::ensure!(
            secrets.remove(CHECK_KEY).as_deref().map(Vec::as_slice) == Some(CHECK_VALUE),
            "damaged vault"
        );
        self.commit(&secrets, data_key).await?;
        Ok(secrets)
    }

    pub async fn get_secret(
        &self,
        site_id: &str,
        field: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>> {
        self.get_key(&Self::secret_key(site_id, field)).await
    }

    pub async fn get_proxy_password(&self) -> Result<Option<Zeroizing<Vec<u8>>>> {
        self.get_key(PROXY_PASSWORD_KEY).await
    }

    async fn get_key(&self, key: &[u8]) -> Result<Option<Zeroizing<Vec<u8>>>> {
        let state = self.state.lock().await;
        let unlocked = state.as_ref().ok_or_else(crate::ipc::vault_locked)?;
        Ok(unlocked.secrets.get(key).cloned())
    }

    pub async fn apply_secret_updates(&self, updates: &[SecretUpdate<'_>]) -> Result<()> {
        let mut state = self.state.lock().await;
        let unlocked = state.as_mut().ok_or_else(crate::ipc::vault_locked)?;
        // Applied to a copy: a commit that fails leaves memory as the file is.
        let mut secrets = unlocked.secrets.clone();
        for update in updates {
            match update {
                SecretUpdate::Set { value, .. } | SecretUpdate::SetProxyPassword { value } => {
                    secrets.insert(update.key(), Zeroizing::new(value.to_vec()));
                }
                SecretUpdate::Delete { .. } | SecretUpdate::DeleteProxyPassword => {
                    secrets.remove(&update.key());
                }
            }
        }
        self.commit(&secrets, &unlocked.data_key).await?;
        unlocked.secrets = secrets;
        Ok(())
    }

    pub async fn setup(&self, password: &str) -> Result<()> {
        Self::validate_new_password(password)?;
        let _meta_guard = self.metadata_lock.lock().await;
        if self.metadata_path().exists() || self.has_secrets_file() {
            bail!("vault is already configured");
        }
        tokio::fs::create_dir_all(&self.dir)
            .await
            .context("creating vault directory")?;
        let mut raw_key = vec![0u8; 32];
        getrandom::fill(&mut raw_key).context("generating vault key")?;
        let data_key = Zeroizing::new(raw_key);
        let metadata = Self::make_metadata(password, &data_key).await?;
        let secrets = Secrets::new();
        self.commit(&secrets, &data_key)
            .await
            .context("saving vault")?;
        if let Err(error) = Self::atomic_write(
            &self.metadata_path(),
            &serde_json::to_vec_pretty(&metadata)?,
        )
        .await
        {
            // Without vault.json the secrets file can never be opened, and
            // left behind it would block every later setup.
            let _ = tokio::fs::remove_file(self.data_path()).await;
            return Err(error);
        }
        let mut state = self.state.lock().await;
        self.lock_epoch.fetch_add(1, Ordering::SeqCst);
        *state = Some(UnlockedVault { secrets, data_key });
        drop(state);
        self.unlocked_notify.notify_waiters();
        Ok(())
    }

    pub async fn unlock(&self, password: &str) -> Result<()> {
        let metadata = self.read_metadata().await?;
        let data_key = Self::unwrap_data_key(password, &metadata).await?;
        let secrets = self.load(&data_key).await?;
        *self.state.lock().await = Some(UnlockedVault { secrets, data_key });
        self.unlocked_notify.notify_waiters();
        Ok(())
    }

    /// Verifies the master password without changing the unlocked state or
    /// returning key material to the renderer.
    pub async fn verify_password(&self, password: &str) -> Result<()> {
        let metadata = self.read_metadata().await?;
        let _ = Self::unwrap_data_key(password, &metadata).await?;
        Ok(())
    }

    async fn unlock_with_data_key(&self, data_key: Zeroizing<Vec<u8>>) -> Result<()> {
        if data_key.len() != 32 {
            bail!("invalid system vault key");
        }
        let secrets = self
            .load(&data_key)
            .await
            .context("system credential changed or vault is damaged; use the master password")?;
        *self.state.lock().await = Some(UnlockedVault { secrets, data_key });
        self.unlocked_notify.notify_waiters();
        Ok(())
    }

    pub async fn enable_system_unlock(&self, hwnd: isize) -> Result<()> {
        let (data_key, epoch) = {
            let state = self.state.lock().await;
            let unlocked = state.as_ref().ok_or_else(crate::ipc::vault_locked)?;
            (unlocked.data_key.clone(), self.lock_epoch())
        };
        let metadata = self.read_metadata().await?;
        let keys = Arc::clone(&self.keys);
        let already_enabled = tokio::task::spawn_blocking({
            let keys = Arc::clone(&keys);
            let metadata = metadata.clone();
            move || metadata.system_unlock_here(&*keys).is_some()
        })
        .await
        .context("checking system unlock state")?;
        if already_enabled {
            return Ok(());
        }
        let credential = format!("FTPeach-vault-{}", uuid::Uuid::new_v4());
        let wrapped = tokio::task::spawn_blocking({
            let keys = Arc::clone(&keys);
            let credential = credential.clone();
            move || keys.register(&credential, &data_key, hwnd)
        })
        .await
        .context("system unlock registration task failed")??;

        // Serialize vault.json commits under metadata_lock -> state so a
        // concurrent lock, reset, password change, or second enable call cannot
        // race with this commit while the OS prompt never blocked callers.
        let meta_guard = self.metadata_lock.lock().await;
        let state = self.state.lock().await;
        if self.lock_epoch() != epoch || state.is_none() {
            drop(state);
            drop(meta_guard);
            let _ = tokio::task::spawn_blocking(move || keys.revoke(&credential)).await;
            return Err(crate::ipc::vault_locked());
        }

        let mut metadata = match self.read_metadata().await {
            Ok(metadata) => metadata,
            Err(error) => {
                drop(state);
                drop(meta_guard);
                let _ = tokio::task::spawn_blocking(move || keys.revoke(&credential)).await;
                return Err(error);
            }
        };
        // Another concurrent enable_system_unlock may have already finished
        // registering a credential for this machine while our prompt was open.
        if metadata.system_unlock_here(&*keys).is_some() {
            drop(state);
            drop(meta_guard);
            let _ = tokio::task::spawn_blocking(move || keys.revoke(&credential)).await;
            return Ok(());
        }
        // A credential of a scheme this version cannot use is replaced where
        // its key is; entries of other computers stay for those computers.
        let scheme = self.keys.scheme().to_owned();
        let pruned = tokio::task::spawn_blocking({
            let keys = Arc::clone(&keys);
            let entries = std::mem::take(&mut metadata.system_unlocks);
            move || {
                entries
                    .into_iter()
                    .filter(|entry| {
                        entry.scheme == keys.scheme() || keys.revoke(&entry.credential).is_err()
                    })
                    .collect()
            }
        })
        .await
        .context("pruning stale system unlock credentials");
        metadata.system_unlocks = match pruned {
            Ok(entries) => entries,
            Err(error) => {
                drop(state);
                drop(meta_guard);
                let _ = tokio::task::spawn_blocking(move || keys.revoke(&credential)).await;
                return Err(error);
            }
        };
        if metadata.system_unlocks.len() >= MAX_SYSTEM_UNLOCKS {
            metadata.system_unlocks.remove(0);
        }
        metadata.system_unlocks.push(SystemUnlockMetadata {
            scheme,
            credential: credential.clone(),
            wrapped_key: BASE64.encode(wrapped),
        });
        let encoded = match serde_json::to_vec_pretty(&metadata) {
            Ok(bytes) => bytes,
            Err(error) => {
                drop(state);
                drop(meta_guard);
                let _ = tokio::task::spawn_blocking(move || keys.revoke(&credential)).await;
                return Err(error.into());
            }
        };
        if let Err(error) = Self::atomic_write(&self.metadata_path(), &encoded).await {
            drop(state);
            drop(meta_guard);
            let _ = tokio::task::spawn_blocking(move || keys.revoke(&credential)).await;
            return Err(error);
        }
        drop(state);
        drop(meta_guard);
        Ok(())
    }

    /// The vault key as Windows Hello hands it back; this shows the prompt.
    async fn system_key(&self, hwnd: isize) -> Result<Zeroizing<Vec<u8>>> {
        let metadata = self.read_metadata().await?;
        let keys = Arc::clone(&self.keys);
        let system = tokio::task::spawn_blocking({
            let keys = Arc::clone(&keys);
            move || metadata.system_unlock_here(&*keys).cloned()
        })
        .await
        .context("checking system unlock credential")?
        .context("system unlock is not enabled on this computer; use the master password")?;
        let wrapped = BASE64
            .decode(&system.wrapped_key)
            .context("invalid system credential")?;
        let plain =
            tokio::task::spawn_blocking(move || keys.unwrap(&system.credential, &wrapped, hwnd))
                .await
                .context("system unlock task failed")??;
        Ok(Zeroizing::new(plain))
    }

    pub async fn unlock_system(&self, hwnd: isize) -> Result<()> {
        let key = self.system_key(hwnd).await?;
        self.unlock_with_data_key(key).await
    }

    /// Windows Hello in place of the master password: an open vault checks the
    /// key Hello returns against its own, a locked one is opened by it.
    pub async fn verify_system(&self, hwnd: isize) -> Result<()> {
        if !self.is_unlocked().await {
            return self.unlock_system(hwnd).await;
        }
        let key = self.system_key(hwnd).await?;
        let state = self.state.lock().await;
        let unlocked = state.as_ref().ok_or_else(crate::ipc::vault_locked)?;
        anyhow::ensure!(
            key.as_slice() == unlocked.data_key.as_slice(),
            "the system credential does not open this vault"
        );
        Ok(())
    }

    /// Removes this computer's credentials and their keys. What other
    /// computers registered stays: their keys cannot be reached from here.
    pub async fn disable_system_unlock(&self) -> Result<()> {
        let _meta_guard = self.metadata_lock.lock().await;
        let mut metadata = self.read_metadata().await?;
        let (here, elsewhere): (Vec<_>, Vec<_>) =
            metadata.system_unlocks.into_iter().partition(|entry| {
                entry.scheme == self.keys.scheme() && self.keys.exists(&entry.credential)
            });
        if here.is_empty() {
            return Ok(());
        }
        for entry in &here {
            self.keys.revoke(&entry.credential)?;
        }
        metadata.system_unlocks = elsewhere;
        Self::atomic_write(
            &self.metadata_path(),
            &serde_json::to_vec_pretty(&metadata)?,
        )
        .await
    }

    pub async fn lock(&self) {
        self.lock_epoch.fetch_add(1, Ordering::SeqCst);
        // Every secret and the key are Zeroizing: dropping them wipes them.
        drop(self.state.lock().await.take());
    }

    pub async fn change_password(&self, old_password: &str, new_password: &str) -> Result<()> {
        Self::validate_new_password(new_password)?;
        let old = self.read_metadata().await?;
        let data_key = Self::unwrap_data_key(old_password, &old).await?;
        let mut new = Self::make_metadata(new_password, &data_key).await?;
        let _meta_guard = self.metadata_lock.lock().await;
        let latest = self.read_metadata().await?;
        if latest.kdf.salt != old.kdf.salt || latest.wrapped_key != old.wrapped_key {
            return Err(refused());
        }
        new.system_unlocks = latest.system_unlocks;
        Self::atomic_write(&self.metadata_path(), &serde_json::to_vec_pretty(&new)?).await?;
        self.lock_epoch.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    pub async fn reset(&self) -> Result<()> {
        self.lock().await;
        self.remove_files().await
    }

    pub async fn remove_unlocked(&self) -> Result<()> {
        if !self.is_unlocked().await {
            return Err(crate::ipc::vault_locked());
        }
        self.lock().await;
        self.remove_files().await
    }

    async fn remove_files(&self) -> Result<()> {
        let _meta_guard = self.metadata_lock.lock().await;
        if self.is_damaged() {
            // The other half may still turn up in a backup, so the file is
            // set aside rather than deleted; one such copy is kept.
            // A backup of an earlier version's snapshot stays: with vault.json
            // gone it is what is left to recover from.
            for path in [self.data_path(), self.legacy_path(), self.metadata_path()] {
                if path.is_file() {
                    let mut aside = path.as_os_str().to_owned();
                    aside.push(".damaged");
                    Self::replace_file_with_retry(&path, Path::new(&aside))
                        .await
                        .context("setting the damaged vault aside")?;
                }
            }
            return Ok(());
        }
        // Best effort, and only this computer's keys can be reached at all.
        if let Ok(metadata) = self.read_metadata().await {
            for system in metadata.system_unlocks {
                let _ = self.keys.revoke(&system.credential);
            }
        }
        for path in [
            self.data_path(),
            self.legacy_path(),
            self.legacy_backup_path(),
            self.metadata_path(),
        ] {
            match tokio::fs::remove_file(path).await {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e).context("removing vault"),
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "vault_tests.rs"]
mod tests;
