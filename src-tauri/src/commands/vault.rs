use crate::ipc::{CommandError, CommandResult, ErrorCode};
use crate::security::auto_lock::AutoLock;
use crate::security::sensitive_string::SensitiveString;
use crate::security::vault::{self, Vault, VaultLockState, VaultStatus};
use crate::security::vault_guard::{AttemptOutcome, VaultGuard};
use crate::store::Store;
use std::future::Future;
use tauri::{Manager, State};

use crate::runtime::confirmation_window::{refocus_main, window_handle};

/// One neutral answer for every way authentication can fail, so the reply
/// never says whether the password was wrong, whether the limiter turned the
/// request away, or how long the wait is.
fn authentication_failed() -> CommandError {
    CommandError::new(
        ErrorCode::VaultAuthFailed,
        "Vault authentication failed or temporarily unavailable",
    )
}

/// Only a refused credential gets the neutral answer; any other failure is
/// reported as itself.
fn answer(error: anyhow::Error) -> CommandError {
    if vault::is_refused(&error) {
        authentication_failed()
    } else {
        vault::failure(&error)
    }
}

/// Everything a vault authentication needs, so the flow can be exercised
/// without a Tauri window behind it.
struct VaultAttempt<'a> {
    vault: &'a Vault,
    guard: &'a VaultGuard,
    store: &'a Store,
    auto_lock: &'a AutoLock,
}

impl VaultAttempt<'_> {
    /// Runs one authentication and records exactly what it proved.
    ///
    /// Inside `authenticate`, only a refused credential is the user's fault
    /// (see [`AttemptOutcome::of`]). Whatever follows it happens on an unlocked vault, so
    /// its failure is reported as itself rather than as a rejected password,
    /// and it neither counts against the rate limit nor clears it.
    async fn run<F, Fut>(self, authenticate: F) -> CommandResult<()>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = anyhow::Result<()>>,
    {
        // A request the limiter turns away never reaches the credential, so
        // it is not an attempt and must not lengthen its own lockout.
        let Ok(permit) = self.guard.acquire().await else {
            return Err(authentication_failed());
        };
        // Record user presence before the vault becomes unlocked, so the
        // background auto-lock ticker cannot lock a freshly unlocked vault
        // while permit bookkeeping or secret migration is still running.
        self.auto_lock.note_activity();
        let authenticated = authenticate().await;
        if authenticated.is_ok() {
            self.auto_lock.note_activity();
        }
        // Held until the outcome is on the books, so the next attempt cannot
        // be judged against a state that predates this one.
        permit.finish(AttemptOutcome::of(&authenticated)).await;
        authenticated.map_err(answer)?;
        // The vault is unlocked; saying "authentication failed" here would
        // describe the wrong thing and hide a storage problem.
        self.store.migrate_secrets_to_vault(self.vault).await?;
        self.auto_lock.note_activity();
        Ok(())
    }
}

/// The vault's state, and whether this copy is portable: the Security page
/// reads both to say where saved passwords can be read.
#[derive(serde::Serialize)]
pub struct VaultStatusAnswer {
    #[serde(flatten)]
    status: VaultStatus,
    portable: bool,
}

#[tauri::command]
pub async fn vault_lock_state(vault: State<'_, Vault>) -> CommandResult<VaultLockState> {
    Ok(vault.lock_state().await)
}

#[tauri::command]
pub async fn vault_status(vault: State<'_, Vault>) -> CommandResult<VaultStatusAnswer> {
    Ok(VaultStatusAnswer {
        status: vault.status().await,
        portable: crate::local_fs::portable::root().is_some(),
    })
}

async fn run_vault_open<F, Fut>(
    app: &tauri::AppHandle,
    vault: &Vault,
    guard: &VaultGuard,
    store: &Store,
    auto_lock: &AutoLock,
    op: F,
) -> CommandResult<()>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<()>>,
{
    let result = VaultAttempt {
        vault,
        guard,
        store,
        auto_lock,
    }
    .run(op)
    .await;
    if result.is_ok() {
        crate::security::sensitive::announce_unlocked(app);
    }
    result
}

#[tauri::command]
pub async fn vault_setup(
    app: tauri::AppHandle,
    vault: State<'_, Vault>,
    guard: State<'_, VaultGuard>,
    store: State<'_, Store>,
    auto_lock: State<'_, AutoLock>,
    master_password: SensitiveString,
) -> CommandResult<()> {
    // A vault that was just set up is open.
    run_vault_open(&app, &vault, &guard, &store, &auto_lock, || async {
        vault.setup(master_password.expose()).await
    })
    .await
}

#[tauri::command]
pub async fn vault_unlock(
    app: tauri::AppHandle,
    vault: State<'_, Vault>,
    guard: State<'_, VaultGuard>,
    store: State<'_, Store>,
    auto_lock: State<'_, AutoLock>,
    master_password: SensitiveString,
) -> CommandResult<()> {
    run_vault_open(&app, &vault, &guard, &store, &auto_lock, || async {
        vault.unlock(master_password.expose()).await
    })
    .await
}

/// Locks at once; already locked, it locks and announces again, which every
/// window takes in its stride.
#[tauri::command]
pub async fn vault_lock<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> CommandResult<()> {
    crate::runtime::vault_auto_lock::lock_now(&app, crate::security::auto_lock::LockReason::User)
        .await;
    Ok(())
}

/// The renderer reporting that it has seen the user. It can only postpone
/// the idle lock, never disable it: the timeout, the clock and the decision
/// all live in the backend, and a renderer that stops reporting simply lets
/// the vault lock sooner.
#[tauri::command]
pub fn vault_note_activity(auto_lock: State<'_, AutoLock>) {
    auto_lock.note_activity();
}

#[tauri::command]
pub async fn vault_enable_system_unlock(
    vault: State<'_, Vault>,
    window: tauri::WebviewWindow,
) -> CommandResult<()> {
    let result = match window_handle(&window) {
        Ok(hwnd) => vault.enable_system_unlock(hwnd).await,
        Err(error) => Err(error),
    };
    refocus_main(window.app_handle());
    Ok(result?)
}

#[tauri::command]
pub async fn vault_unlock_system(
    vault: State<'_, Vault>,
    guard: State<'_, VaultGuard>,
    store: State<'_, Store>,
    auto_lock: State<'_, AutoLock>,
    window: tauri::WebviewWindow,
) -> CommandResult<()> {
    let result = VaultAttempt {
        vault: &vault,
        guard: &guard,
        store: &store,
        auto_lock: &auto_lock,
    }
    // A cancelled Windows Hello prompt is a refusal by Windows, which is
    // what the user asking for the vault back looks like when they change
    // their mind. It counts like any other refused credential.
    .run(|| async {
        let hwnd = window_handle(&window)?;
        vault
            .unlock_system(hwnd)
            .await
            .map_err(|_| vault::refused())
    })
    .await;
    // Unlocked, or refused and the password asked for in the main window.
    refocus_main(window.app_handle());
    if result.is_ok() {
        crate::security::sensitive::announce_unlocked(window.app_handle());
    }
    result
}

#[tauri::command]
pub async fn vault_disable_system_unlock(vault: State<'_, Vault>) -> CommandResult<()> {
    Ok(vault.disable_system_unlock().await?)
}

#[tauri::command]
pub async fn vault_change_password(
    vault: State<'_, Vault>,
    guard: State<'_, VaultGuard>,
    old_password: SensitiveString,
    new_password: SensitiveString,
) -> CommandResult<()> {
    // A new password too short is refused before the old one is tried.
    Vault::validate_new_password(new_password.expose())?;
    let Ok(permit) = guard.acquire().await else {
        return Err(authentication_failed());
    };
    let result = vault
        .change_password(old_password.expose(), new_password.expose())
        .await;
    permit.finish(AttemptOutcome::of(&result)).await;
    result.map_err(answer)
}

#[tauri::command]
pub async fn vault_reset(
    window: tauri::WebviewWindow,
    authorization: State<'_, crate::security::sensitive::AuthorizationState>,
    authorization_token: String,
    vault: State<'_, Vault>,
    guard: State<'_, VaultGuard>,
    store: State<'_, Store>,
) -> CommandResult<()> {
    crate::security::sensitive::consume(
        &window,
        &authorization,
        &authorization_token,
        crate::security::sensitive::SensitiveOperation::VaultReset,
        "vault",
    )?;
    authorized_reset(window.app_handle(), &vault, &guard, &store).await
}

/// The reset itself, once it is authorized. The windows are told when it is
/// over, however it ended: the vault is locked before its files go, so a
/// reset that fails halfway has still closed it. Not between the two steps,
/// where a window reading the state again would find flags for secrets that
/// are gone.
pub(crate) async fn authorized_reset<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    vault: &Vault,
    guard: &VaultGuard,
    store: &Store,
) -> CommandResult<()> {
    let Ok(permit) = guard.acquire_for_reset().await else {
        return Err(authentication_failed());
    };
    let result = store.reset_vault(vault).await;
    crate::runtime::vault_auto_lock::announce(app, crate::security::auto_lock::LockReason::User);
    // A reset is authorized by the confirmation window, not by a password,
    // so it proves nothing about one. Completing it does clear the history,
    // since there is no longer a vault to guess at.
    permit
        .finish(if result.is_ok() {
            AttemptOutcome::Accepted
        } else {
            AttemptOutcome::Inconclusive
        })
        .await;
    Ok(result?)
}

/// Turns enhanced protection off. The grant for it is issued only after
/// the backend's own confirmation window approved the switch and
/// authenticated the user with the master password.
#[tauri::command]
pub async fn vault_use_system_protection(
    window: tauri::WebviewWindow,
    authorization: State<'_, crate::security::sensitive::AuthorizationState>,
    authorization_token: String,
    vault: State<'_, Vault>,
    store: State<'_, Store>,
) -> CommandResult<()> {
    crate::security::sensitive::consume(
        &window,
        &authorization,
        &authorization_token,
        crate::security::sensitive::SensitiveOperation::VaultUseSystemProtection,
        "vault",
    )?;
    authorized_system_protection(window.app_handle(), &vault, &store).await
}

/// The switch itself, once it is authorized. It removes the vault, and the
/// saved secrets stay usable under system protection; the windows are told
/// when it is over, however it ended.
pub(crate) async fn authorized_system_protection<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    vault: &Vault,
    store: &Store,
) -> CommandResult<()> {
    let result = store.downgrade_to_system_protection(vault).await;
    crate::runtime::vault_auto_lock::announce(app, crate::security::auto_lock::LockReason::User);
    Ok(result?)
}

#[cfg(test)]
mod attempt_tests {
    use super::*;

    /// Argon2id is deliberately expensive, so these use one vault and reuse
    /// it rather than setting one up per case.
    struct Fixture {
        _root: std::path::PathBuf,
        vault: Vault,
        store: Store,
        guard: VaultGuard,
        auto_lock: AutoLock,
    }

    impl Fixture {
        async fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("ftpeach-attempt-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&root).unwrap();
            let vault = Vault::new(root.clone());
            vault.setup("correct horse battery staple").await.unwrap();
            Self {
                store: Store::new_at(root.clone()),
                vault,
                guard: VaultGuard::default(),
                auto_lock: AutoLock::default(),
                _root: root,
            }
        }

        fn attempt(&self) -> VaultAttempt<'_> {
            VaultAttempt {
                vault: &self.vault,
                guard: &self.guard,
                store: &self.store,
                auto_lock: &self.auto_lock,
            }
        }

        async fn unlock(&self, password: &str) -> CommandResult<()> {
            self.vault.lock().await;
            self.attempt()
                .run(|| async { self.vault.unlock(password).await })
                .await
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self._root);
        }
    }

    #[tokio::test]
    async fn the_right_password_unlocks_and_the_wrong_one_does_not() {
        let fixture = Fixture::new().await;
        assert!(fixture.unlock("correct horse battery staple").await.is_ok());
        assert!(fixture.vault.is_unlocked().await);
        let refused = fixture.unlock("wrong").await;
        assert!(refused.is_err());
        assert!(!fixture.vault.is_unlocked().await);
    }

    /// Two attempts at once must not both be measured against a rate-limit
    /// state that predates either of them.
    #[tokio::test]
    async fn concurrent_attempts_are_serialized_and_counted_once_each() {
        let fixture = Fixture::new().await;
        fixture.vault.lock().await;
        let (first, second) = tokio::join!(
            fixture
                .attempt()
                .run(|| async { fixture.vault.unlock("wrong").await }),
            fixture
                .attempt()
                .run(|| async { fixture.vault.unlock("wrong").await }),
        );
        // One is refused by the password, the other by the backoff the first
        // one left behind. Either way neither succeeds and neither is lost.
        assert!(first.is_err());
        assert!(second.is_err());
        assert!(!fixture.vault.is_unlocked().await);
    }

    /// Every failure reads the same, whatever it was: a wrong password, a
    /// request the limiter turned away, or a cancelled system prompt.
    #[tokio::test]
    async fn refusals_are_indistinguishable_to_the_caller() {
        let fixture = Fixture::new().await;
        let wrong = fixture.unlock("wrong").await;
        let throttled = fixture.unlock("correct horse battery staple").await;
        let wrong = wrong.unwrap_err();
        assert_eq!(wrong, throttled.unwrap_err());
        // A code of its own, so the renderer can say it in the user's language.
        assert_eq!(wrong.code, crate::ipc::ErrorCode::VaultAuthFailed);
    }

    /// The right password over a vault file that cannot be read is not a
    /// wrong password: it says what broke and leaves no wait behind.
    #[tokio::test]
    async fn a_storage_failure_is_reported_and_not_counted() {
        let fixture = Fixture::new().await;
        let snapshot = fixture._root.join("vault.dat");
        let saved = std::fs::read(&snapshot).unwrap();
        std::fs::write(&snapshot, b"damaged").unwrap();
        let failed = fixture.unlock("correct horse battery staple").await;
        assert_eq!(
            failed.unwrap_err().code,
            crate::ipc::ErrorCode::VaultUnreadable
        );
        std::fs::write(&snapshot, saved).unwrap();
        assert!(fixture.unlock("correct horse battery staple").await.is_ok());
    }

    /// A request the limiter refuses never reaches the password, so it must
    /// not lengthen the wait that refused it.
    #[tokio::test]
    async fn a_throttled_request_does_not_lengthen_its_own_lockout() {
        let fixture = Fixture::new().await;
        assert!(fixture.unlock("wrong").await.is_err());
        for _ in 0..20 {
            assert!(
                fixture
                    .unlock("correct horse battery staple")
                    .await
                    .is_err()
            );
        }
        // One real failure means one backoff step, however many requests
        // bounced off it in the meantime.
        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
        assert!(fixture.unlock("correct horse battery staple").await.is_ok());
    }

    /// Unlocking resets the idle timer before secret migration runs, so the
    /// background auto-lock loop cannot immediately re-lock a freshly opened vault.
    #[tokio::test]
    async fn unlocking_refreshes_auto_lock_before_migration() {
        let fixture = Fixture::new().await;
        fixture.auto_lock.set_idle_minutes(1);
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        let idle_before = fixture.auto_lock.idle_for();
        assert!(fixture.unlock("correct horse battery staple").await.is_ok());
        assert!(
            fixture.auto_lock.idle_for() < idle_before
                || fixture.auto_lock.idle_for() < std::time::Duration::from_millis(20),
            "expected idle timer to reset on unlock"
        );
    }
}
