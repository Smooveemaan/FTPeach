use crate::ipc::{CommandError, CommandResult, ErrorCode};
use crate::local_fs::local_open::ApprovedLocalPaths;
use crate::security::credential_scope::{
    SecretTransfer, is_site_kind, proxy_transfer, site_request_transfer, site_save_target,
    site_save_transfer,
};
use crate::security::open_with_intent::{LocalOpenWithIntent, OpenWithIntent};
use crate::security::security_policy::{self, Weakening};
use crate::security::vault::Vault;
use crate::security::vault_guard::VaultGuard;
use crate::store::{JsonMap, Store};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    path::Path,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{Manager, State, WindowEvent};
use zeroize::Zeroize;

/// Every operation a sensitive grant can be issued for. The renderer names
/// one by the command it authorizes; a name not listed here is refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SensitiveOperation {
    SitesRevealSecret,
    SettingsRevealProxyPassword,
    VaultReset,
    FsDelete,
    FsDeleteBatch,
    FsRevealPath,
    FsOpenDocument,
    FsExecutePath,
    OpenWithStart,
    FsOpenWith,
    AppExportSettings,
    AppImportPreview,
    AppImportApply,
    AppImportDiscard,
    SettingsSetSecurity,
    VaultUseSystemProtection,
    SitesSave,
    SessionTrustHostKey,
}

use SensitiveOperation as Op;
mod plans;
use self::plans::{
    Plan, plan_host_key, plan_local_open_with, plan_open_with, plan_operation,
    plan_protected_settings, plan_site_save, unlock_before_moving_password,
};
#[cfg(test)]
use self::plans::{confirmation_prompt, open_with_prompt};
pub use self::plans::{host_key_from_request, security_patch_from_request, site_save_transfer_for};

impl SensitiveOperation {
    const ALL: [Self; 18] = [
        Op::SitesRevealSecret,
        Op::SettingsRevealProxyPassword,
        Op::VaultReset,
        Op::FsDelete,
        Op::FsDeleteBatch,
        Op::FsRevealPath,
        Op::FsOpenDocument,
        Op::FsExecutePath,
        Op::OpenWithStart,
        Op::FsOpenWith,
        Op::AppExportSettings,
        Op::AppImportPreview,
        Op::AppImportApply,
        Op::AppImportDiscard,
        Op::SettingsSetSecurity,
        Op::VaultUseSystemProtection,
        Op::SitesSave,
        Op::SessionTrustHostKey,
    ];

    /// The command this operation authorizes, as the renderer names it.
    fn name(self) -> &'static str {
        match self {
            Op::SitesRevealSecret => "sites_reveal_secret",
            Op::SettingsRevealProxyPassword => "settings_reveal_proxy_password",
            Op::VaultReset => "vault_reset",
            Op::FsDelete => "fs_delete",
            Op::FsDeleteBatch => "fs_delete_batch",
            Op::FsRevealPath => "fs_reveal_path",
            Op::FsOpenDocument => "fs_open_document",
            Op::FsExecutePath => "fs_execute_path",
            Op::OpenWithStart => "open_with_start",
            Op::FsOpenWith => "fs_open_with",
            Op::AppExportSettings => "app_export_settings",
            Op::AppImportPreview => "app_import_preview",
            Op::AppImportApply => "app_import_apply",
            Op::AppImportDiscard => "app_import_discard",
            Op::SettingsSetSecurity => "settings_set_security",
            Op::VaultUseSystemProtection => "vault_use_system_protection",
            Op::SitesSave => "sites_save",
            Op::SessionTrustHostKey => "session_trust_host_key",
        }
    }

    fn parse(name: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|operation| operation.name() == name)
    }
}

const TOKEN_TTL: Duration = Duration::from_secs(30);
/// How many unused grants may exist at once.
///
/// A grant expires, but nothing stopped the renderer asking for one after
/// another and keeping every live one in memory. The window that confirms
/// them is modal enough that a person cannot produce more than a handful.
const MAX_GRANTS: usize = 32;
/// How many confirmation windows may be open at once. Each one is a real
/// OS window, so this is a bound on what the renderer can put on screen.
const MAX_PENDING_CONFIRMATIONS: usize = 4;

/// How long a confirmed change to the protected settings stays usable.
///
/// The settings dialog asks for this grant the moment the user relaxes a
/// protection, not when they press Save, so the grant has to outlive the rest
/// of their visit to the dialog. It stays bound to the same window, the same
/// patch and the same vault session as any other, and is still one-time.
const SETTINGS_TOKEN_TTL: Duration = Duration::from_secs(15 * 60);

fn token_ttl(operation: SensitiveOperation) -> Duration {
    if operation == Op::SettingsSetSecurity {
        SETTINGS_TOKEN_TTL
    } else {
        TOKEN_TTL
    }
}

struct Grant {
    window: String,
    operation: SensitiveOperation,
    target: String,
    expires: Instant,
    vault_epoch: u64,
}

struct PendingConfirmation {
    window: String,
    prompt: ConfirmationPrompt,
    response: tokio::sync::oneshot::Sender<bool>,
}

/// Drops a pending confirmation and closes its window if `authorize_sensitive`
/// is cancelled or times out before the user answers.
struct PendingConfirmationGuard<'a, F: FnOnce()> {
    state: &'a AuthorizationState,
    request_id: String,
    close_window: Option<F>,
    active: bool,
}

impl<'a, F: FnOnce()> PendingConfirmationGuard<'a, F> {
    fn new(state: &'a AuthorizationState, request_id: String, close_window: F) -> Self {
        Self {
            state,
            request_id,
            close_window: Some(close_window),
            active: true,
        }
    }

    fn disarm(&mut self) {
        self.active = false;
        self.close_window = None;
    }
}

impl<F: FnOnce()> Drop for PendingConfirmationGuard<'_, F> {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        reject_pending(self.state, &self.request_id);
        if let Some(close_window) = self.close_window.take() {
            close_window();
        }
    }
}

#[derive(Default)]
pub struct AuthorizationState {
    grants: Mutex<HashMap<String, Grant>>,
    pending: Mutex<HashMap<String, PendingConfirmation>>,
    /// A grant dies with the vault session it was issued in.
    vault: Option<Vault>,
}

impl AuthorizationState {
    pub fn new(vault: Vault) -> Self {
        Self {
            vault: Some(vault),
            ..Self::default()
        }
    }

    fn vault_epoch(&self) -> u64 {
        self.vault.as_ref().map_or(0, Vault::lock_epoch)
    }

    /// Withdraws every unused grant, after a security policy changed.
    pub fn revoke_all(&self) {
        if let Ok(mut grants) = self.grants.lock() {
            grants.clear();
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizationToken {
    token: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConfirmationKind {
    RevealSiteSecret,
    RevealProxyPassword,
    VaultReset,
    VaultStartOver,
    ExecuteLocalFile,
    ExecuteRemoteFile,
    OpenWithApplication,
    WeakenSecuritySettings,
    UseSystemProtection,
    TransferSecret,
    TrustHostKey,
    ExportSecrets,
}

/// The two fingerprints a host-key decision is about.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyFingerprints {
    /// The pinned fingerprint, absent on a first connection.
    pub expected: Option<String>,
    pub actual: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmationPrompt {
    kind: ConfirmationKind,
    locale: String,
    target: Option<String>,
    /// The name a downloaded file is saved under, when it differs.
    local_name: Option<String>,
    /// The program that opens the file, when one is configured.
    application: Option<String>,
    /// The protection a settings change would turn off or relax.
    security_changes: Option<Weakening>,
    /// A saved password that would be kept for a new recipient.
    secret_transfer: Option<SecretTransfer>,
    /// The SSH host key the user is being asked to trust.
    host_key: Option<HostKeyFingerprints>,
    confirmation_phrase: Option<String>,
    requires_reauthentication: bool,
    /// Windows Hello can stand in for the master password the prompt asks for.
    system_unlock: bool,
}

fn denied(message: &str) -> CommandError {
    CommandError::new(ErrorCode::PermissionDenied, message)
}

fn normalize_batch_delete_target(target: &str) -> CommandResult<String> {
    let paths: Vec<String> =
        serde_json::from_str(target).map_err(|_| denied("Invalid delete batch request"))?;
    if paths.is_empty() {
        return Err(denied("The selected path is unavailable"));
    }
    let mut normalized = Vec::with_capacity(paths.len());
    for raw in &paths {
        let path = Path::new(raw);
        let is_link = std::fs::symlink_metadata(path)
            .map(|meta| crate::local_fs::filesystem_safety::is_reparse_point(&meta))
            .unwrap_or(false);
        let canonical = if !is_link {
            match std::fs::canonicalize(path) {
                Ok(p) => p,
                Err(_) => canonicalize_parent_with_name(path)?,
            }
        } else {
            canonicalize_parent_with_name(path)?
        };
        normalized.push(canonical.to_string_lossy().into_owned());
    }
    serde_json::to_string(&normalized).map_err(|_| denied("Invalid delete batch request"))
}

fn canonicalize_parent_with_name(path: &Path) -> CommandResult<std::path::PathBuf> {
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return Err(denied("The selected path is unavailable"));
    };
    std::fs::canonicalize(parent)
        .map(|p| p.join(name))
        .map_err(|_| denied("The selected path is unavailable"))
}

fn normalized_target(operation: SensitiveOperation, target: &str) -> CommandResult<String> {
    if operation == Op::FsDeleteBatch {
        return normalize_batch_delete_target(target);
    }
    if matches!(
        operation,
        Op::FsDelete | Op::FsRevealPath | Op::FsOpenDocument | Op::FsExecutePath
    ) {
        return std::fs::canonicalize(Path::new(target))
            .map(|p| p.to_string_lossy().into_owned())
            .map_err(|_| denied("The selected path is unavailable"));
    }
    Ok(target.to_owned())
}

fn requires_confirmation(operation: SensitiveOperation) -> bool {
    matches!(
        operation,
        Op::SitesRevealSecret
            | Op::SettingsRevealProxyPassword
            | Op::VaultReset
            | Op::VaultUseSystemProtection
            | Op::FsExecutePath
            | Op::SessionTrustHostKey
    )
}

/// Launching a program or script needs a confirmation, and so does handing
/// even a document to a program the user has not chosen before.
fn open_with_requires_confirmation(intent: &OpenWithIntent, application_trusted: bool) -> bool {
    intent.executable || (intent.application.is_some() && !application_trusted)
}

/// Removing or downgrading the vault, and weakening the settings that
/// decide about prompts, are confirmed whatever those settings say.
fn should_show_confirmation(operation: SensitiveOperation, required: bool, enabled: bool) -> bool {
    required
        && (matches!(
            operation,
            Op::VaultReset
                | Op::VaultUseSystemProtection
                | Op::SettingsSetSecurity
                | Op::SitesSave
                | Op::SessionTrustHostKey
        ) || enabled)
}

fn should_prompt(
    operation: SensitiveOperation,
    required: bool,
    confirmations_enabled: bool,
    requires_reauthentication: bool,
) -> bool {
    requires_reauthentication
        || should_show_confirmation(operation, required, confirmations_enabled)
}

fn issue_token(
    state: &AuthorizationState,
    window: &tauri::WebviewWindow,
    operation: SensitiveOperation,
    target: String,
) -> CommandResult<AuthorizationToken> {
    issue_token_for_label(state, window.label(), operation, target, Instant::now())
}

fn issue_token_for_label(
    state: &AuthorizationState,
    window_label: &str,
    operation: SensitiveOperation,
    target: String,
    now: Instant,
) -> CommandResult<AuthorizationToken> {
    let ttl = token_ttl(operation);
    let token = uuid::Uuid::new_v4().to_string();
    let mut grants = state
        .grants
        .lock()
        .map_err(|_| denied("Authorization state unavailable"))?;
    grants.retain(|_, grant| grant.expires > now);
    if grants.len() >= MAX_GRANTS {
        return Err(CommandError::new(
            ErrorCode::ResourceLimit,
            "Too many authorizations are waiting to be used",
        ));
    }
    grants.insert(
        token.clone(),
        Grant {
            window: window_label.to_owned(),
            operation,
            target,
            expires: now + ttl,
            vault_epoch: state.vault_epoch(),
        },
    );
    Ok(AuthorizationToken { token })
}

/// The language the confirmation window is written in.
///
/// The main window passes the language it is showing right now, which is not
/// always the saved one: the settings dialog previews a language change long
/// before it is saved, and a confirmation raised from that dialog has to speak
/// the language the user is reading. Only the shape of a language tag is
/// trusted from there; the window itself falls back to English for a tag it
/// has no translations for.
fn prompt_locale(requested: Option<&str>, settings: &JsonMap) -> String {
    let well_formed = |tag: &&str| {
        (2..=16).contains(&tag.len())
            && tag
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || character == '-')
    };
    requested
        .filter(well_formed)
        .or_else(|| {
            settings
                .get("language")
                .and_then(Value::as_str)
                .filter(well_formed)
        })
        .unwrap_or("en")
        .to_owned()
}

/// The question a waiting confirmation asks, for the one window built to
/// answer it. Any other window, the main one included, is refused.
fn pending_prompt(
    state: &AuthorizationState,
    window_label: &str,
    request_id: &str,
) -> CommandResult<ConfirmationPrompt> {
    state
        .pending
        .lock()
        .map_err(|_| denied("PermissionDenied"))?
        .get(request_id)
        .filter(|request| request.window == window_label)
        .map(|request| request.prompt.clone())
        .ok_or_else(|| denied("PermissionDenied"))
}

/// Records a confirmation about to be shown. Each one is a real OS window
/// and the renderer decides how many to ask for, so their number is capped.
fn add_pending(
    state: &AuthorizationState,
    request_id: &str,
    confirmation: PendingConfirmation,
) -> CommandResult<()> {
    let mut pending = state
        .pending
        .lock()
        .map_err(|_| denied("Authorization state unavailable"))?;
    if pending.len() >= MAX_PENDING_CONFIRMATIONS {
        return Err(CommandError::new(
            ErrorCode::ResourceLimit,
            "Too many security confirmations are already open",
        ));
    }
    pending.insert(request_id.to_owned(), confirmation);
    Ok(())
}

fn reject_pending(state: &AuthorizationState, request_id: &str) {
    if let Some(pending) = state
        .pending
        .lock()
        .ok()
        .and_then(|mut map| map.remove(request_id))
    {
        let _ = pending.response.send(false);
    }
}

/// Confirmation content with the scale applied to its native WebView.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScaledConfirmationPrompt {
    #[serde(flatten)]
    prompt: ConfirmationPrompt,
    interface_scale: f64,
    scale_factor: f64,
}

fn is_own_confirmation_window(window_label: &str, request_id: &str) -> bool {
    !request_id.is_empty()
        && window_label.strip_prefix(crate::runtime::confirmation_window::LABEL_PREFIX)
            == Some(request_id)
}

fn close_if_own_request(window: &tauri::WebviewWindow, request_id: &str) {
    if is_own_confirmation_window(window.label(), request_id) {
        let _ = window.close();
    }
}

#[tauri::command]
pub async fn sensitive_confirmation_prompt(
    window: tauri::WebviewWindow,
    state: State<'_, AuthorizationState>,
    request_id: String,
) -> CommandResult<ScaledConfirmationPrompt> {
    let prompt = match pending_prompt(&state, window.label(), &request_id) {
        Ok(prompt) => prompt,
        Err(error) => {
            close_if_own_request(&window, &request_id);
            return Err(error);
        }
    };
    // At the interface scale before the page measures its question, which
    // it does once it has the prompt.
    crate::runtime::confirmation_window::scale_to_interface(&window).await;
    Ok(ScaledConfirmationPrompt {
        prompt,
        interface_scale: crate::runtime::confirmation_window::interface_scale(&window),
        scale_factor: window.scale_factor().unwrap_or(1.0),
    })
}

#[tauri::command]
pub async fn sensitive_confirmation_ready(
    window: tauri::WebviewWindow,
    state: State<'_, AuthorizationState>,
    request_id: String,
) -> CommandResult<()> {
    if let Err(error) = pending_prompt(&state, window.label(), &request_id) {
        close_if_own_request(&window, &request_id);
        return Err(error);
    }
    #[cfg(target_os = "macos")]
    if let Err(error) = crate::runtime::confirmation_window::wait_until_rendered(&window).await {
        close_if_own_request(&window, &request_id);
        return Err(denied(error));
    }
    if let Err(error) = crate::runtime::confirmation_window::show(&window) {
        close_if_own_request(&window, &request_id);
        return Err(denied(error));
    }
    Ok(())
}

/// Checks the master password a confirmation asked for. A locked vault is
/// opened by it, and that is an unlock like any other: secrets still under
/// system protection move into the vault, the idle period starts over and
/// the windows are told.
pub(crate) async fn reauthenticate<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    vault: &Vault,
    store: &Store,
    password: &str,
) -> anyhow::Result<()> {
    if vault.is_unlocked().await {
        return vault.verify_password(password).await;
    }
    app.state::<crate::security::auto_lock::AutoLock>()
        .note_activity();
    vault.unlock(password).await?;
    app.state::<crate::security::auto_lock::AutoLock>()
        .note_activity();
    // The password was accepted; what it was asked for goes ahead even if
    // a leftover secret could not be moved. The next unlock tries again.
    if let Err(error) = store.migrate_secrets_to_vault(vault).await {
        log::warn!("Could not move saved secrets into the vault after unlocking: {error:#}");
    }
    announce_unlocked(app);
    Ok(())
}

/// Windows Hello in place of the master password, alone over the main
/// window. Opening a locked vault this way is an unlock like any other.
async fn reauthenticate_with_system(
    window: &tauri::WebviewWindow,
    vault: &Vault,
    store: &Store,
) -> bool {
    let was_locked = !vault.is_unlocked().await;
    let Ok((hwnd, shown)) = crate::runtime::confirmation_window::hello_owner(window) else {
        return false;
    };
    if vault.verify_system(hwnd).await.is_err() {
        if shown {
            let _ = crate::runtime::confirmation_window::show(window);
        }
        return false;
    }
    crate::runtime::confirmation_window::refocus_main(window.app_handle());
    if was_locked {
        window
            .state::<crate::security::auto_lock::AutoLock>()
            .note_activity();
        if let Err(error) = store.migrate_secrets_to_vault(vault).await {
            log::warn!("Could not move saved secrets into the vault after unlocking: {error:#}");
        }
        announce_unlocked(window.app_handle());
    }
    true
}

/// Tells every window that the vault was opened, so each reads the vault
/// state again, and starts the idle period here: unlocking is the user being
/// present, whenever the renderer last reported activity. Said once by
/// whoever unlocked it: the vault commands, and the confirmation above.
pub(crate) fn announce_unlocked<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::Emitter;
    app.state::<crate::security::auto_lock::AutoLock>()
        .note_activity();
    let _ = app.emit("vault:unlocked", ());
}

#[tauri::command]
// Four of these are managed state Tauri injects; the window sends four.
#[allow(clippy::too_many_arguments)]
pub async fn respond_sensitive_confirmation(
    window: tauri::WebviewWindow,
    state: State<'_, AuthorizationState>,
    vault: State<'_, Vault>,
    guard: State<'_, VaultGuard>,
    request_id: String,
    approved: bool,
    master_password: Option<String>,
    use_system_unlock: Option<bool>,
) -> CommandResult<()> {
    let (requires_reauthentication, system_unlock_allowed) =
        match pending_prompt(&state, window.label(), &request_id) {
            Ok(prompt) => (prompt.requires_reauthentication, prompt.system_unlock),
            Err(error) => {
                close_if_own_request(&window, &request_id);
                return Err(error);
            }
        };
    if approved && requires_reauthentication {
        let mut password = master_password.unwrap_or_default();
        let permit = guard
            .acquire()
            .await
            .map_err(|_| denied("Authentication failed"))?;
        let verified = if use_system_unlock == Some(true) {
            if !system_unlock_allowed {
                Err(crate::security::vault::refused())
            } else {
                reauthenticate_with_system(&window, &vault, &window.state::<Store>())
                    .await
                    .then_some(())
                    .ok_or_else(crate::security::vault::refused)
            }
        } else {
            reauthenticate(
                window.app_handle(),
                &vault,
                &window.state::<Store>(),
                &password,
            )
            .await
        };
        password.zeroize();
        permit
            .finish(crate::security::vault_guard::AttemptOutcome::of(&verified))
            .await;
        // A vault that could not be read is said as such, not as a wrong password.
        if let Err(error) = verified {
            return Err(if crate::security::vault::is_refused(&error) {
                denied("Authentication failed")
            } else {
                crate::security::vault::failure(&error)
            });
        }
    }
    let request = match state
        .pending
        .lock()
        .map_err(|_| denied("PermissionDenied"))?
        .remove(&request_id)
    {
        Some(request) => request,
        None => {
            close_if_own_request(&window, &request_id);
            return Err(denied("PermissionDenied"));
        }
    };
    let _ = request.response.send(approved);
    let _ = window.close();
    Ok(())
}

#[tauri::command]
// A Tauri command takes its managed state as parameters, so four of these are
// injected rather than passed by the caller, which sends only three.
#[allow(clippy::too_many_arguments)]
pub async fn authorize_sensitive(
    window: tauri::WebviewWindow,
    state: State<'_, AuthorizationState>,
    store: State<'_, Store>,
    vault: State<'_, Vault>,
    approved_paths: State<'_, ApprovedLocalPaths>,
    operation: String,
    target: String,
    locale: Option<String>,
) -> CommandResult<AuthorizationToken> {
    let operation = SensitiveOperation::parse(&operation)
        .filter(|_| window.label() == "main")
        .ok_or_else(|| denied("Sensitive operation is not permitted for this window"))?;
    if operation == Op::FsDeleteBatch {
        let paths: Vec<String> =
            serde_json::from_str(&target).map_err(|_| denied("Invalid delete batch request"))?;
        for path in &paths {
            approved_paths.preflight(Path::new(path))?;
        }
    }
    let settings = store.get_settings().await;
    let confirmations_enabled = settings
        .get(security_policy::CONFIRMATIONS)
        .and_then(|value| value.as_bool())
        .unwrap_or(true);
    let locale = prompt_locale(locale.as_deref(), &settings);
    let plan = match operation {
        Op::OpenWithStart => plan_open_with(&store, &approved_paths, &target, locale).await?,
        Op::FsOpenWith => plan_local_open_with(&store, &approved_paths, &target, locale).await?,
        Op::SettingsSetSecurity => {
            plan_protected_settings(&settings, vault.is_configured(), &target, locale)?
        }
        Op::SitesSave => {
            let plan = plan_site_save(&store, &target, locale).await?;
            unlock_before_moving_password(
                plan.required,
                vault.is_configured() && !vault.is_unlocked().await,
            )?;
            plan
        }
        Op::SessionTrustHostKey => plan_host_key(&target, locale)?,
        _ => plan_operation(
            operation,
            &target,
            vault.is_configured(),
            vault.is_damaged(),
            vault.is_unlocked().await,
            locale,
        )?,
    };
    let requires_reauthentication = plan
        .prompt
        .as_ref()
        .is_some_and(|prompt| prompt.requires_reauthentication);
    if !should_prompt(
        operation,
        plan.required,
        confirmations_enabled,
        requires_reauthentication,
    ) {
        return issue_token(&state, &window, operation, plan.target);
    }
    let Plan {
        target,
        prompt,
        trusts_application,
        ..
    } = plan;
    let mut prompt = prompt.ok_or_else(|| denied("Unsupported confirmation operation"))?;
    resolve_prompt_system_unlock(&mut prompt, &vault).await;
    let app = window.app_handle().clone();
    let request_id = uuid::Uuid::new_v4().to_string();
    let confirmation_label = format!(
        "{}{request_id}",
        crate::runtime::confirmation_window::LABEL_PREFIX
    );
    let (tx, rx) = tokio::sync::oneshot::channel();
    // Refused before the window is built rather than after.
    add_pending(
        &state,
        &request_id,
        PendingConfirmation {
            window: confirmation_label.clone(),
            prompt: prompt.clone(),
            response: tx,
        },
    )?;
    let mut pending_guard = PendingConfirmationGuard::new(&state, request_id.clone(), {
        let app = app.clone();
        let label = confirmation_label.clone();
        move || crate::runtime::confirmation_window::close(&app, &label)
    });
    let confirmation =
        match crate::runtime::confirmation_window::create(&app, &confirmation_label, &request_id) {
            Ok(window) => window,
            Err(_) => {
                return Err(denied("Confirmation could not be displayed"));
            }
        };
    let close_app = app.clone();
    let close_request_id = request_id.clone();
    confirmation.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            reject_pending(&close_app.state::<AuthorizationState>(), &close_request_id);
        }
    });
    let confirmed = match tokio::time::timeout(Duration::from_secs(300), rx).await {
        Ok(Ok(value)) => {
            pending_guard.disarm();
            value
        }
        _ => false,
    };
    drop(pending_guard);
    if !confirmed {
        return Err(CommandError::new(
            ErrorCode::Cancelled,
            "Operation was cancelled",
        ));
    }
    if let Some(application) = trusts_application
        && let Err(error) = store.trust_application(&application).await
    {
        log::warn!("Could not remember the approved Open with program: {error:#}");
    }
    issue_token(&state, &window, operation, target)
}

async fn resolve_prompt_system_unlock(prompt: &mut ConfirmationPrompt, vault: &Vault) {
    if prompt.requires_reauthentication && prompt.kind != ConfirmationKind::UseSystemProtection {
        let status = vault.status().await;
        prompt.system_unlock = status.system_unlock_available && status.system_unlock_enabled;
    }
}

pub fn consume<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    state: &AuthorizationState,
    token: &str,
    operation: SensitiveOperation,
    target: &str,
) -> CommandResult<()> {
    consume_for_label(window.label(), state, token, operation, target)
}

fn grant_matches(
    grant: &Grant,
    now: Instant,
    vault_epoch: u64,
    window_label: &str,
    operation: SensitiveOperation,
    target: &str,
) -> bool {
    grant.expires > now
        && grant.vault_epoch == vault_epoch
        && grant.window == window_label
        && grant.operation == operation
        && grant.target == target
}

fn consume_for_label(
    window_label: &str,
    state: &AuthorizationState,
    token: &str,
    operation: SensitiveOperation,
    target: &str,
) -> CommandResult<()> {
    if window_label != "main" {
        return Err(denied("PermissionDenied"));
    }
    let target = normalized_target(operation, target)?;
    let grant = state
        .grants
        .lock()
        .map_err(|_| denied("PermissionDenied"))?
        .remove(token)
        .ok_or_else(|| denied("PermissionDenied"))?;
    if !grant_matches(
        &grant,
        Instant::now(),
        state.vault_epoch(),
        window_label,
        operation,
        &target,
    ) {
        return Err(denied("PermissionDenied"));
    }
    Ok(())
}

/// Consumes a set of distinct grants for the same operation atomically.
/// Every expected target must be matched by a valid grant before any is removed.
pub fn consume_all<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    state: &AuthorizationState,
    tokens: &[String],
    operation: SensitiveOperation,
    targets: &[String],
) -> CommandResult<()> {
    consume_all_for_label(window.label(), state, tokens, operation, targets)
}

fn consume_all_for_label(
    window_label: &str,
    state: &AuthorizationState,
    tokens: &[String],
    operation: SensitiveOperation,
    targets: &[String],
) -> CommandResult<()> {
    if window_label != "main" || tokens.is_empty() || tokens.len() != targets.len() {
        return Err(denied("PermissionDenied"));
    }
    let normalized_targets: Vec<String> = targets
        .iter()
        .map(|target| normalized_target(operation, target))
        .collect::<CommandResult<_>>()?;
    let now = Instant::now();
    let vault_epoch = state.vault_epoch();
    let mut grants = state
        .grants
        .lock()
        .map_err(|_| denied("PermissionDenied"))?;
    let mut unmatched: Vec<&str> = normalized_targets.iter().map(String::as_str).collect();
    let mut seen = std::collections::HashSet::with_capacity(tokens.len());
    for token in tokens {
        if !seen.insert(token.as_str()) {
            return Err(denied("PermissionDenied"));
        }
        let Some(grant) = grants.get(token) else {
            return Err(denied("PermissionDenied"));
        };
        let Some(index) = unmatched.iter().position(|target| {
            grant_matches(grant, now, vault_epoch, window_label, operation, target)
        }) else {
            return Err(denied("PermissionDenied"));
        };
        unmatched.swap_remove(index);
    }
    for token in tokens {
        grants.remove(token);
    }
    Ok(())
}

#[cfg(test)]
pub(crate) fn issue_test_token(
    state: &AuthorizationState,
    window_label: &str,
    operation: SensitiveOperation,
    target: &str,
) -> String {
    issue_token_for_label(
        state,
        window_label,
        operation,
        target.to_owned(),
        Instant::now(),
    )
    .unwrap()
    .token
}

#[cfg(test)]
#[path = "sensitive_tests.rs"]
mod tests;
