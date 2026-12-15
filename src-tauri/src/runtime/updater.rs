//! Keeping FTPeach current without asking the user to look after it.
//!
//! The check starts with the process rather than with the UI, a found update
//! downloads at once, and the installer then waits in `update_staging` until
//! the next launch installs it -- or until the user asks for it sooner.

use super::shutdown;
use super::update_staging::{self, Package, StagedUpdate};
use crate::local_fs::portable;
use crate::store::Store;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex as AsyncMutex;

const DOWNLOAD_DEADLINE: std::time::Duration = std::time::Duration::from_secs(30 * 60);
#[cfg(windows)]
const WAIT_PARENT_PID_ENV: &str = "FTPEACH_WAIT_PARENT_PID";
#[cfg(windows)]
const WAIT_PARENT_TIMEOUT_MS: u32 = 10_000;

#[cfg(unix)]
#[path = "updater_unix.rs"]
mod unix;

pub struct UpdaterState {
    /// A check or download is running. A second request does not start
    /// another; its caller learns the outcome from the status events.
    busy: AtomicBool,
    /// The last status sent, for a UI that subscribes after it went out.
    status: Mutex<Option<UpdaterStatus>>,
    available: AsyncMutex<Option<Update>>,
    /// The version this session downloaded and staged.
    downloaded: Mutex<Option<String>>,
}

impl Default for UpdaterState {
    fn default() -> Self {
        Self {
            busy: AtomicBool::new(false),
            status: Mutex::new(is_store_managed().then_some(UpdaterStatus::StoreManaged)),
            available: AsyncMutex::new(None),
            downloaded: Mutex::new(None),
        }
    }
}

impl UpdaterState {
    pub fn status(&self) -> Option<UpdaterStatus> {
        self.status.lock().ok().and_then(|status| status.clone())
    }

    fn downloaded(&self) -> Option<String> {
        self.downloaded
            .lock()
            .ok()
            .and_then(|version| version.clone())
    }

    fn set_downloaded(&self, version: Option<String>) {
        if let Ok(mut downloaded) = self.downloaded.lock() {
            *downloaded = version;
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(tag = "state")]
pub enum UpdaterStatus {
    #[serde(rename = "checking")]
    Checking,
    #[serde(rename = "not-available")]
    NotAvailable,
    #[serde(rename = "available", rename_all = "camelCase")]
    Available { version: String },
    #[serde(rename = "downloading", rename_all = "camelCase")]
    Downloading {
        version: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        percent: Option<u32>,
    },
    #[serde(rename = "downloaded", rename_all = "camelCase")]
    Downloaded { version: String },
    #[serde(rename = "error", rename_all = "camelCase")]
    Error { message: String },
    #[serde(rename = "not-packaged")]
    NotPackaged,
    #[serde(rename = "store-managed")]
    StoreManaged,
}

/// Store-distributed packages (Microsoft Store, Flatpak) receive updates from
/// the store itself, so built-in update UI and checks stay disabled.
pub fn is_store_managed() -> bool {
    store_managed(cfg!(feature = "ms-store"), crate::app_config::is_flatpak())
}

fn store_managed(ms_store: bool, flatpak: bool) -> bool {
    ms_store || flatpak
}

/// Updates need a packaged build: a development build has no installer to
/// replace, and a smoke-test instance must not install over the real one.
pub fn updates_enabled() -> bool {
    !cfg!(debug_assertions)
        && !is_store_managed()
        && std::env::var_os("FTPEACH_SMOKE_TEST").is_none()
        && supported_package()
}

fn supported_package() -> bool {
    #[cfg(unix)]
    return unix_package(std::env::consts::OS, tauri::utils::platform::bundle_type()).is_some();
    #[cfg(not(unix))]
    true
}

#[cfg(any(unix, test))]
fn unix_package(os: &str, bundle: Option<tauri::utils::config::BundleType>) -> Option<Package> {
    use tauri::utils::config::BundleType;
    match (os, bundle) {
        ("macos", _) => Some(Package::MacApp),
        ("linux", Some(BundleType::AppImage)) => Some(Package::AppImage),
        ("linux", Some(BundleType::Deb)) => Some(Package::Deb),
        _ => None,
    }
}

fn send<R: tauri::Runtime>(app: &AppHandle<R>, status: UpdaterStatus) {
    if let Ok(mut last) = app.state::<UpdaterState>().status.lock() {
        *last = Some(status.clone());
    }
    let _ = app.emit("updater:status", status);
}

pub fn report_unavailable(app: &AppHandle) {
    send(app, UpdaterStatus::NotPackaged);
}

/// Clears `busy` again however its holder leaves.
struct Busy<'a>(&'a AtomicBool);

impl<'a> Busy<'a> {
    fn acquire(flag: &'a AtomicBool) -> Option<Self> {
        (!flag.swap(true, Ordering::SeqCst)).then_some(Self(flag))
    }
}

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

fn staging_dir(app: &AppHandle) -> anyhow::Result<PathBuf> {
    crate::local_fs::edit_recovery::data_dir(app)
        .map(|dir| dir.join("updates"))
        .ok_or_else(|| anyhow::anyhow!("No local application data directory"))
}

/// Custom feed entries for non-default package types (`windows-x86_64-portable`,
/// `linux-x86_64-deb`), so each copy only reads its own package format.
const PORTABLE_TARGET: &str = "windows-x86_64-portable";
#[cfg(any(unix, test))]
const DEB_TARGET: &str = "linux-x86_64-deb";

fn feed_target(package: Package) -> Option<&'static str> {
    match package {
        Package::PortableZip => Some(PORTABLE_TARGET),
        #[cfg(any(unix, test))]
        Package::Deb => Some(DEB_TARGET),
        _ => None,
    }
}

fn package() -> Package {
    #[cfg(unix)]
    if let Some(package) = unix_package(std::env::consts::OS, tauri::utils::platform::bundle_type())
    {
        return package;
    }
    if portable::root().is_some() {
        Package::PortableZip
    } else {
        Package::Installer
    }
}

/// Starts the staged update: the installer, or for a portable copy the swap
/// of its own files followed by the new program.
#[cfg(windows)]
fn start_staged(
    app: &AppHandle,
    dir: &Path,
    current: &semver::Version,
    pubkey: &str,
) -> anyhow::Result<String> {
    if portable::root().is_none() {
        return update_staging::install(dir, current, pubkey);
    }
    let exe = std::env::current_exe()?;
    update_staging::install_portable(dir, current, pubkey, &exe, &|program| {
        // The new program would find this one still holding the
        // single-instance lock and leave at once. Should the start then fail,
        // this session goes on without the lock until it is closed.
        tauri_plugin_single_instance::destroy(app);
        let started = std::process::Command::new(program)
            .env(WAIT_PARENT_PID_ENV, std::process::id().to_string())
            .spawn()
            .map(drop);
        if started.is_ok() {
            super::notification::hand_identity_over();
        }
        started
    })
}

fn release_pubkey(app: &AppHandle) -> Option<String> {
    app.config()
        .plugins
        .0
        .get("updater")?
        .get("pubkey")?
        .as_str()
        .map(str::to_owned)
}

/// The "Update automatically" setting: check at startup and once a day, and
/// download whatever is found without waiting for a click.
fn auto_update_enabled_in(settings: &crate::store::JsonMap) -> bool {
    settings
        .get("autoCheckUpdates")
        .and_then(|value| value.as_bool())
        .unwrap_or(true)
}

async fn auto_update_enabled(app: &AppHandle) -> bool {
    auto_update_enabled_in(&app.state::<Store>().get_settings().await)
}

#[cfg(any(windows, test))]
#[derive(Debug, PartialEq, Eq)]
enum StagedStartupOutcome {
    NothingReady,
    SkippedPreviouslyFailed(String),
    StartedInstaller(String),
    StartFailed(String),
}

#[cfg(any(windows, test))]
fn install_staged_at_startup_with<R: tauri::Runtime>(
    app: &AppHandle<R>,
    dir: &Path,
    current: &semver::Version,
    pubkey: &str,
    pkg: Package,
    start: impl FnOnce(&Path, &semver::Version, &str) -> anyhow::Result<String>,
) -> StagedStartupOutcome {
    let Some(staged) = update_staging::ready_to_install(dir, current, pubkey, pkg) else {
        return StagedStartupOutcome::NothingReady;
    };
    // Downloaded again by hand; it installs from the status bar, not here.
    // Still mark it downloaded in UpdaterState so the status bar offers
    // "Update ready" instead of re-downloading the same version.
    if update_staging::failed_version(dir, current)
        .is_some_and(|failed| failed.to_string() == staged.version)
    {
        report_staged_download(app, staged.version.clone());
        return StagedStartupOutcome::SkippedPreviouslyFailed(staged.version);
    }
    match start(dir, current, pubkey) {
        Ok(version) => StagedStartupOutcome::StartedInstaller(version),
        Err(error) => {
            log::warn!(
                "could not start the installer for {}: {error:#}",
                staged.version
            );
            StagedStartupOutcome::StartFailed(staged.version)
        }
    }
}

/// Runs the installer a previous session downloaded, before this session
/// builds WebView2 or shows anything. When it starts, this process flushes the
/// log and ends here and the installer launches the new version once it is done.
#[cfg(windows)]
pub fn install_staged_at_startup(app: &AppHandle) {
    if !updates_enabled() {
        return;
    }
    if portable::root().is_some()
        && let Ok(exe) = std::env::current_exe()
    {
        update_staging::remove_replaced(&exe);
    }
    let (Ok(dir), Some(pubkey)) = (staging_dir(app), release_pubkey(app)) else {
        return;
    };
    let current = &app.package_info().version;
    if let StagedStartupOutcome::StartedInstaller(_) = install_staged_at_startup_with(
        app,
        &dir,
        current,
        &pubkey,
        package(),
        |dir, current, pubkey| start_staged(app, dir, current, pubkey),
    ) {
        // Flush `ftpeach-app.log` before leaving so the startup trace is not
        // truncated by `process::exit(0)`. Nothing else needs an orderly
        // shutdown yet: there is no WebView2, no tray icon and no connection.
        log::logger().flush();
        std::process::exit(0);
    }
}

/// Starts the startup check without holding up the window.
pub fn check_at_startup(app: &AppHandle, initial_settings: &crate::store::JsonMap) {
    if !updates_enabled() {
        return;
    }
    let auto_update = auto_update_enabled_in(initial_settings);
    #[cfg(not(unix))]
    if !auto_update {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        #[cfg(unix)]
        match unix::resume_at_startup(&app).await {
            Ok(true) => return,
            Ok(false) => {}
            Err(error) => {
                log::warn!("the staged update will wait: {error:#}");
                return;
            }
        }
        if auto_update && let Err(error) = check(&app).await {
            log::warn!("background update check failed: {error:#}");
        }
    });
}

pub async fn check(app: &AppHandle) -> anyhow::Result<()> {
    let state = app.state::<UpdaterState>();
    let Some(_busy) = Busy::acquire(&state.busy) else {
        return Ok(());
    };
    if let Some(version) = state.downloaded() {
        send(app, UpdaterStatus::Downloaded { version });
        return Ok(());
    }
    let version = match find_update(app, &state).await {
        Ok(Some(version)) => version,
        Ok(None) => {
            send(app, UpdaterStatus::NotAvailable);
            return Ok(());
        }
        Err(error) => {
            send(
                app,
                UpdaterStatus::Error {
                    message: error.to_string(),
                },
            );
            return Err(error);
        }
    };
    let failed = failed_before(app, &version);
    send(app, UpdaterStatus::Available { version });
    if auto_update_enabled(app).await && !failed {
        download_available(app, &state).await?;
    }
    Ok(())
}

/// Whether an installer of `version` already failed to install it; such a
/// version is only offered, and the user decides whether to try again.
fn failed_before(app: &AppHandle, version: &str) -> bool {
    staging_dir(app)
        .ok()
        .and_then(|dir| update_staging::failed_version(&dir, &app.package_info().version))
        .is_some_and(|failed| {
            semver::Version::parse(version).is_ok_and(|offered| offered == failed)
        })
}

fn missing_target(error: &tauri_plugin_updater::Error) -> bool {
    matches!(
        error,
        tauri_plugin_updater::Error::TargetNotFound(_)
            | tauri_plugin_updater::Error::TargetsNotFound(_)
    )
}

async fn find_update(app: &AppHandle, state: &UpdaterState) -> anyhow::Result<Option<String>> {
    let mut available = state.available.lock().await;
    if available.is_none() {
        send(app, UpdaterStatus::Checking);
        let pkg = package();
        let mut updater = app.updater_builder();
        if let Some(target) = feed_target(pkg) {
            updater = updater.target(target);
        }
        *available = match updater.build()?.check().await {
            Err(error) if pkg == Package::PortableZip && missing_target(&error) => {
                // Releases before 0.4.0 publish no portable package: there is
                // nothing a portable copy could update to.
                log::info!("The update feed has no portable package: {error}");
                None
            }
            result => result?,
        };
    }
    Ok(available.as_ref().map(|update| update.version.clone()))
}

pub async fn download(app: &AppHandle) -> anyhow::Result<()> {
    if is_store_managed() {
        return Ok(());
    }
    let state = app.state::<UpdaterState>();
    let Some(_busy) = Busy::acquire(&state.busy) else {
        return Ok(());
    };
    download_available(app, &state).await
}

async fn download_available(app: &AppHandle, state: &UpdaterState) -> anyhow::Result<()> {
    let mut available = state.available.lock().await;
    let update = available
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("No available update"))?;
    let version = update.version.clone();
    send(
        app,
        UpdaterStatus::Downloading {
            version: version.clone(),
            percent: None,
        },
    );
    match download_and_stage(app, update).await {
        Ok(staged) => {
            *available = None;
            state.set_downloaded(Some(staged.version));
            send(app, UpdaterStatus::Downloaded { version });
            Ok(())
        }
        Err(error) => {
            // Keep the offer, so a failed download can be retried from the
            // status bar.
            send(app, UpdaterStatus::Available { version });
            Err(error)
        }
    }
}

async fn download_and_stage(app: &AppHandle, update: &Update) -> anyhow::Result<StagedUpdate> {
    let mut received = 0u64;
    let mut last_percent = None;
    let download = update.download(
        |chunk, total| {
            received += chunk as u64;
            let Some(total) = total.filter(|&total| total > 0) else {
                return;
            };
            let percent = ((received as f64 / total as f64) * 100.0)
                .round()
                .min(100.0) as u32;
            if last_percent != Some(percent) {
                last_percent = Some(percent);
                send(
                    app,
                    UpdaterStatus::Downloading {
                        version: update.version.clone(),
                        percent: Some(percent),
                    },
                );
            }
        },
        || {},
    );
    // A stalled or endless download must not keep the updater busy forever;
    // the size is bounded again when the bytes are staged.
    let bytes = tokio::time::timeout(DOWNLOAD_DEADLINE, download)
        .await
        .map_err(|_| anyhow::anyhow!("The update download took too long"))??;
    if bytes.len() as u64 > update_staging::MAX_INSTALLER_BYTES {
        anyhow::bail!("The downloaded update is larger than any FTPeach installer");
    }
    let dir = staging_dir(app)?;
    let (version, signature) = (update.version.clone(), update.signature.clone());
    tokio::task::spawn_blocking(move || {
        update_staging::stage(&dir, &version, &signature, &bytes, package())
    })
    .await?
}

/// Installs the downloaded update after the orderly shutdown closing the window does.
pub async fn install_now(app: &AppHandle) -> anyhow::Result<()> {
    if is_store_managed() {
        return Ok(());
    }
    #[cfg(unix)]
    return unix::install_now(app).await;
    #[cfg(not(unix))]
    install_windows_now(app).await
}

#[cfg(not(unix))]
async fn install_windows_now(app: &AppHandle) -> anyhow::Result<()> {
    let dir = staging_dir(app)?;
    let pubkey = release_pubkey(app)
        .ok_or_else(|| anyhow::anyhow!("Updater public key is not configured"))?;
    let current = app.package_info().version.clone();
    let (lookup, lookup_current, lookup_pubkey) = (dir.clone(), current.clone(), pubkey.clone());
    let staged = tokio::task::spawn_blocking(move || {
        update_staging::ready_to_install(&lookup, &lookup_current, &lookup_pubkey, package())
    })
    .await?;
    let Some(staged) = staged else {
        // Whatever was staged failed its checks and is gone; stop offering it.
        state_after_lost_download(app);
        return Err(
            std::io::Error::new(std::io::ErrorKind::NotFound, "No downloaded update").into(),
        );
    };
    if !shutdown::begin_shutdown(app) {
        // Already closing; the next launch installs it.
        return Ok(());
    }
    if let Some(window) = app.get_webview_window("main") {
        if let Some(persister) = app.try_state::<super::window_bounds::BoundsPersister>() {
            persister.cancel();
        }
        let snapshot = super::window_bounds::capture_window_snapshot(&window);
        let _ = window.hide();
        shutdown::wind_down_with_snapshot(app.clone(), window, snapshot).await;
    }
    // Connections are closed and the vault is locked by now, so a failed
    // start has no session left to return to; the next launch discards it.
    // The installer is checked again here, held open until it has started:
    // the check above came before the wind-down, which can take a while.
    if let Err(error) = start_staged(app, &dir, &current, &pubkey) {
        log::warn!(
            "could not start the installer for {}: {error:#}",
            staged.version
        );
    }
    app.exit(0);
    shutdown::spawn_exit_watchdog();
    Ok(())
}

#[cfg(any(windows, test))]
fn report_staged_download<R: tauri::Runtime>(app: &AppHandle<R>, version: String) {
    app.state::<UpdaterState>()
        .set_downloaded(Some(version.clone()));
    send(app, UpdaterStatus::Downloaded { version });
}

#[cfg(any(windows, test))]
fn parse_parent_pid(raw: Option<&str>, self_pid: u32) -> Option<u32> {
    let pid = raw?.trim().parse::<u32>().ok()?;
    (pid > 0 && pid != self_pid).then_some(pid)
}

#[cfg(windows)]
fn wait_for_pid(pid: u32, timeout_ms: u32) -> bool {
    use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };

    // SAFETY: `OpenProcess` with `PROCESS_SYNCHRONIZE` requests wait-only access
    // to the given PID; the returned handle is closed unconditionally below.
    let Ok(handle) = (unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }) else {
        return true;
    };
    // SAFETY: `handle` is a valid process handle opened above.
    let status = unsafe {
        let status = WaitForSingleObject(handle, timeout_ms);
        let _ = CloseHandle(handle);
        status
    };
    status == WAIT_OBJECT_0
}

/// Waits briefly for the replaced portable parent process to finish exiting
/// before opening the shared WebView2 profile or deleting `FTPeach.exe.old`.
#[cfg(windows)]
pub fn wait_for_replaced_parent() {
    let raw = std::env::var(WAIT_PARENT_PID_ENV).ok();
    let Some(pid) = parse_parent_pid(raw.as_deref(), std::process::id()) else {
        return;
    };
    log::debug!("updater: waiting for replaced parent pid={pid} to exit");
    let _ = wait_for_pid(pid, WAIT_PARENT_TIMEOUT_MS);
}

fn state_after_lost_download(app: &AppHandle) {
    app.state::<UpdaterState>().set_downloaded(None);
    send(
        app,
        UpdaterStatus::Error {
            message: "The downloaded update could not be verified".into(),
        },
    );
}

#[cfg(test)]
mod serde_field_casing {
    use super::*;

    #[test]
    fn unix_packages_follow_the_installed_bundle_and_refuse_bare_linux_binaries() {
        use tauri::utils::config::BundleType;
        assert_eq!(unix_package("macos", None), Some(Package::MacApp));
        assert_eq!(
            unix_package("linux", Some(BundleType::AppImage)),
            Some(Package::AppImage)
        );
        assert_eq!(
            unix_package("linux", Some(BundleType::Deb)),
            Some(Package::Deb)
        );
        assert_eq!(unix_package("linux", None), None);
        assert_eq!(unix_package("linux", Some(BundleType::Rpm)), None);
        assert_eq!(feed_target(Package::PortableZip), Some(PORTABLE_TARGET));
        assert_eq!(feed_target(Package::Deb), Some(DEB_TARGET));
        assert_eq!(feed_target(Package::AppImage), None);
        assert_eq!(feed_target(Package::MacApp), None);
        assert_eq!(feed_target(Package::Installer), None);
    }

    #[test]
    fn only_a_missing_target_reads_as_no_update() {
        use tauri_plugin_updater::Error;
        assert!(missing_target(&Error::TargetNotFound(
            PORTABLE_TARGET.into()
        )));
        assert!(missing_target(&Error::TargetsNotFound(vec![])));
        assert!(!missing_target(&Error::EmptyEndpoints));
    }

    #[test]
    fn downloading_percent_is_camel_case_and_present() {
        let value = serde_json::to_value(UpdaterStatus::Downloading {
            version: "1.2.3".into(),
            percent: Some(50),
        })
        .unwrap();
        assert!(
            value.get("percent").is_some(),
            "expected percent, got {value}"
        );
        assert!(
            value.get("version").is_some(),
            "expected version, got {value}"
        );
        assert_eq!(
            value.get("state").and_then(|v| v.as_str()),
            Some("downloading")
        );
    }

    #[test]
    fn store_managed_status_serializes_and_matches_feature_default() {
        let value = serde_json::to_value(UpdaterStatus::StoreManaged).unwrap();
        assert_eq!(
            value.get("state").and_then(|v| v.as_str()),
            Some("store-managed")
        );
        let initial = UpdaterState::default().status();
        assert_eq!(initial.is_some(), is_store_managed());
    }

    #[test]
    fn auto_update_enabled_in_reads_setting_and_defaults_to_true() {
        let map =
            |v: serde_json::Value| serde_json::from_value::<crate::store::JsonMap>(v).unwrap();
        assert!(auto_update_enabled_in(&crate::store::JsonMap::new()));
        assert!(auto_update_enabled_in(&map(
            serde_json::json!({ "autoCheckUpdates": true })
        )));
        assert!(!auto_update_enabled_in(&map(
            serde_json::json!({ "autoCheckUpdates": false })
        )));
        assert!(auto_update_enabled_in(&map(
            serde_json::json!({ "autoCheckUpdates": "no" })
        )));
    }

    #[test]
    fn parse_parent_pid_rejects_missing_zero_invalid_and_self() {
        assert_eq!(parse_parent_pid(None, 42), None);
        assert_eq!(parse_parent_pid(Some(""), 42), None);
        assert_eq!(parse_parent_pid(Some("0"), 42), None);
        assert_eq!(parse_parent_pid(Some("42"), 42), None);
        assert_eq!(parse_parent_pid(Some("not-a-pid"), 42), None);
        assert_eq!(parse_parent_pid(Some(" 1234 "), 42), Some(1234));
    }

    #[test]
    fn report_staged_download_marks_version_downloaded_and_notifies_ui() {
        let app = tauri::test::mock_app();
        app.manage(UpdaterState::default());
        report_staged_download(app.handle(), "0.7.1".into());
        let state = app.state::<UpdaterState>();
        assert_eq!(state.downloaded().as_deref(), Some("0.7.1"));
        let status = serde_json::to_value(state.status().unwrap()).unwrap();
        assert_eq!(status["state"], "downloaded");
        assert_eq!(status["version"], "0.7.1");
    }

    #[test]
    fn startup_staged_install_starts_ready_update_skips_failed_version_and_handles_launch_error() {
        const PUBKEY: &str = include_str!("../../../test/fixtures/updater/unix/test.key.pub");
        const FIXTURE: &[u8] = include_bytes!("../../../test/fixtures/updater/unix/linux.deb");
        const SIGNATURE: &str = include_str!("../../../test/fixtures/updater/unix/linux.deb.sig");

        let root = std::env::temp_dir().join(format!("ftpeach-updater-{}", uuid::Uuid::new_v4()));
        let dir = root.join("updates");
        let current = semver::Version::new(0, 1, 1);

        // 1. Nothing staged yet: startup proceeds without launching anything.
        let app = tauri::test::mock_app();
        app.manage(UpdaterState::default());
        assert_eq!(
            install_staged_at_startup_with(
                app.handle(),
                &dir,
                &current,
                PUBKEY,
                Package::Deb,
                |_, _, _| panic!("must not launch when nothing is staged"),
            ),
            StagedStartupOutcome::NothingReady
        );

        // 2. Valid staged update: starts installer so process can flush log and exit early.
        update_staging::stage(&dir, "0.2.0", SIGNATURE, FIXTURE, Package::Deb).unwrap();
        let mut launched = false;
        assert_eq!(
            install_staged_at_startup_with(
                app.handle(),
                &dir,
                &current,
                PUBKEY,
                Package::Deb,
                |passed_dir, passed_current, passed_key| {
                    assert_eq!(passed_dir, dir);
                    assert_eq!(passed_current, &current);
                    assert_eq!(passed_key, PUBKEY);
                    launched = true;
                    Ok("0.2.0".into())
                },
            ),
            StagedStartupOutcome::StartedInstaller("0.2.0".into())
        );
        assert!(launched);

        // 3. Previously failed version: skips auto-install and reports Downloaded in UpdaterState.
        let app_failed = tauri::test::mock_app();
        app_failed.manage(UpdaterState::default());
        assert!(update_staging::remember_failed(
            &dir,
            &semver::Version::new(0, 2, 0)
        ));
        assert_eq!(
            install_staged_at_startup_with(
                app_failed.handle(),
                &dir,
                &current,
                PUBKEY,
                Package::Deb,
                |_, _, _| panic!("must not auto-launch a version that failed before"),
            ),
            StagedStartupOutcome::SkippedPreviouslyFailed("0.2.0".into())
        );
        let state = app_failed.state::<UpdaterState>();
        assert_eq!(state.downloaded().as_deref(), Some("0.2.0"));
        let status = serde_json::to_value(state.status().unwrap()).unwrap();
        assert_eq!(status["state"], "downloaded");
        assert_eq!(status["version"], "0.2.0");

        // 4. Launch failure when no prior failure is recorded: logs and continues startup.
        let _ = std::fs::remove_file(dir.with_file_name("update-failed"));
        let app_err = tauri::test::mock_app();
        app_err.manage(UpdaterState::default());
        assert_eq!(
            install_staged_at_startup_with(
                app_err.handle(),
                &dir,
                &current,
                PUBKEY,
                Package::Deb,
                |_, _, _| anyhow::bail!("spawn denied"),
            ),
            StagedStartupOutcome::StartFailed("0.2.0".into())
        );
        assert_eq!(app_err.state::<UpdaterState>().downloaded(), None);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn ms_store_and_flatpak_are_store_managed() {
        assert!(!store_managed(false, false));
        assert!(store_managed(true, false));
        assert!(store_managed(false, true));
        assert!(store_managed(true, true));
    }

    #[cfg(windows)]
    #[test]
    fn wait_for_pid_waits_for_a_running_process_to_exit() {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let mut child = Command::new("cmd")
            .args(["/C", "findstr", "^$"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .unwrap();
        let pid = child.id();
        let stdin = child.stdin.take();
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(120));
            drop(stdin);
        });
        let started = std::time::Instant::now();
        assert!(wait_for_pid(pid, 5_000));
        assert!(started.elapsed() >= std::time::Duration::from_millis(80));
        releaser.join().unwrap();
        let _ = child.wait().unwrap();
        assert!(wait_for_pid(u32::MAX, 50));
    }
}
