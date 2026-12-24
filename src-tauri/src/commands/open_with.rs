use crate::ipc::{CommandError, CommandResult, ErrorCode, NO_SESSION};
use crate::local_fs::edit_recovery;
use crate::local_fs::local_open::{ApprovedLocalPaths, OpenKind};
use crate::local_fs::open_with::{self, OpenWithSession, OpenWithWatchers};
use crate::security::open_with_intent::{LocalOpenWithIntent, OpenWithIntent};
use crate::session::Sessions;
use crate::transfer::transfer_pool::TaskFn;
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

// Admission includes the download and registration, so concurrent opens
// cannot all pass the same remaining storage budget.
static OPEN_ADMISSION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Opens a listed local file with an authorized application or the native chooser.
#[tauri::command]
pub async fn fs_open_with<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    authorization: State<'_, crate::security::sensitive::AuthorizationState>,
    approved: State<'_, ApprovedLocalPaths>,
    authorization_token: String,
    local_path: String,
    application: Option<String>,
    choose: bool,
) -> CommandResult<()> {
    let intent = LocalOpenWithIntent::resolve(
        &approved,
        Path::new(&local_path),
        application.as_deref().map(Path::new),
    )?;
    crate::security::sensitive::consume(
        &window,
        &authorization,
        &authorization_token,
        crate::security::sensitive::SensitiveOperation::FsOpenWith,
        &intent.grant_target(),
    )?;
    intent.recheck(&approved)?;
    open_in(
        window.app_handle(),
        &window,
        &intent.local_path,
        intent.application,
        choose,
    )
    .await
}

/// Where the copy an editor was opened on lives.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenWithStarted {
    /// The watched copy's id: the caller's own, or that of the copy already
    /// open for this file, which is reused.
    id: String,
    local_path: String,
}

impl OpenWithStarted {
    fn new(id: String, local_path: &Path) -> Self {
        Self {
            id,
            // Canonical paths carry Windows' `\\?\` prefix, which transfer_upload's
            // device-path preflight rejects when the renderer uploads edits back.
            local_path: crate::local_fs::local_open::shell_path(local_path),
        }
    }
}

async fn cleanup_failed_session_dir(dir: &Path) {
    // Removes `.ftpeach-*.part` and `.ftpeach-resume.json` left by a failed or
    // cancelled download so abandoned temp files do not eat the 1 GiB quota.
    let _ = tokio::fs::remove_dir_all(dir).await;
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn open_with_start(
    app: AppHandle,
    window: tauri::WebviewWindow,
    authorization: State<'_, crate::security::sensitive::AuthorizationState>,
    approved_paths: State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
    authorization_token: String,
    sessions: State<'_, Sessions>,
    paths: State<'_, OpenWithSession>,
    watchers: State<'_, OpenWithWatchers>,
    connection_id: String,
    remote_path: String,
    id: String,
    application: Option<String>,
    // The native chooser picks the program when none was supplied.
    choose: bool,
) -> CommandResult<OpenWithStarted> {
    if let Some(program) = application.as_deref() {
        approved_paths.preflight(std::path::Path::new(program))?;
    }
    let intent = OpenWithIntent::resolve(
        &connection_id,
        &remote_path,
        application.as_deref(),
        &approved_paths,
    )?;
    crate::security::sensitive::consume(
        &window,
        &authorization,
        &authorization_token,
        crate::security::sensitive::SensitiveOperation::OpenWithStart,
        &intent.grant_target(),
    )?;
    let _admission = OPEN_ADMISSION.lock().await;
    // A second copy of the same file would race the first back to the
    // server, and whichever saved last would silently win.
    let server = sessions.server_for(&connection_id).await;
    if let Some((watched, local_path)) = watchers.watched_copy(&server, &remote_path) {
        let (local_path, application) = reauthorized_launch(&approved_paths, &intent, &local_path)?;
        open_in(&app, &window, &local_path, application, choose).await?;
        return Ok(OpenWithStarted::new(watched, &local_path));
    }
    let recovery = recovery_root(&app)?;
    let session = paths.dir.clone();
    let check_session = session.clone();
    let check_recovery = recovery.clone();
    tokio::task::spawn_blocking(move || {
        edit_recovery::check_admission(&check_session, &check_recovery)
    })
    .await
    .map_err(|error| CommandError::new(ErrorCode::Internal, error.to_string()))?
    .map_err(|error| CommandError::from_anyhow(&error))?;
    let Some(pool) = sessions.pool_for(&connection_id).await else {
        return Err(CommandError::new(ErrorCode::ConnectionLost, NO_SESSION));
    };
    let dir = paths.dir.join(uuid::Uuid::new_v4().to_string());
    if let Err(err) = tokio::fs::create_dir_all(&dir).await {
        return Err(CommandError::from(err));
    }
    let local_path = dir.join(&intent.local_name);

    let sink = open_with::progress_sink(app.clone(), connection_id.clone(), id.clone());
    let remote_path_task = remote_path.clone();
    let local_path_task = local_path.clone();
    let task: TaskFn = Box::new(move |backend| {
        Box::pin(async move {
            // Scratch copies live under edit-sessions and are checked against
            // edit_recovery's 30-day retention budget right after download, so
            // they must keep their fresh local write time rather than a
            // historical server mtime.
            crate::protocol::PRESERVE_TIMESTAMPS_OVERRIDE
                .scope(
                    false,
                    backend.download(&remote_path_task, &local_path_task, false, sink),
                )
                .await
        })
    });
    if let Err(err) = pool.run(id.clone(), task).await {
        cleanup_failed_session_dir(&dir).await;
        return Err(CommandError::from_anyhow(&err));
    }

    // Unknown remote sizes cannot bypass admission. This downloaded copy
    // has not reached an editor, so rejecting and removing it loses no edits.
    let admitted =
        tokio::task::spawn_blocking(move || edit_recovery::check_admission(&session, &recovery))
            .await
            .map_err(|error| CommandError::new(ErrorCode::Internal, error.to_string()))?;
    if let Err(error) = admitted {
        cleanup_failed_session_dir(&dir).await;
        return Err(CommandError::from_anyhow(&error));
    }

    approved_paths.approve_from_listing(&local_path);
    let (local_path, application) = match authorized_launch(&approved_paths, &intent, &local_path) {
        Ok(launch) => launch,
        Err(error) => {
            cleanup_failed_session_dir(&dir).await;
            return Err(error);
        }
    };
    // Recorded before the editor can touch the copy, so a save made straight
    // after opening already differs from the recorded signature.
    watchers.register(&id, local_path.clone(), remote_path.clone());
    if let Err(error) = open_in(&app, &window, &local_path, application, choose).await {
        watchers.forget(&id);
        cleanup_failed_session_dir(&dir).await;
        return Err(error);
    }

    watchers.start(app, id.clone(), server);
    Ok(OpenWithStarted::new(id, &local_path))
}

async fn open_in<R: tauri::Runtime>(
    app: &AppHandle<R>,
    window: &tauri::WebviewWindow<R>,
    local_path: &Path,
    application: Option<PathBuf>,
    choose: bool,
) -> CommandResult<()> {
    // The desktop tests start a program of their own; Windows' default for
    // the file, or its chooser, would come up on the screen.
    #[cfg(feature = "smoke-test")]
    if application.is_none()
        && crate::runtime::e2e_browser::hold_back_opening(&local_path.to_string_lossy())
    {
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    if crate::app_config::is_flatpak() {
        let target = local_path.to_path_buf();
        return tokio::task::spawn_blocking(move || {
            crate::local_fs::open_with_applications::linux::open_via_portal(&target, choose)
        })
        .await
        .map_err(|err| CommandError::new(ErrorCode::Internal, err.to_string()))?
        .map_err(|err| CommandError::from_anyhow(&err));
    }
    if choose && application.is_none() {
        return open_with_chooser(window, local_path)
            .await
            .map_err(|err| CommandError::from_anyhow(&err));
    }
    #[cfg(target_os = "linux")]
    if let Some(application) = application.as_deref()
        && application.extension().is_some_and(|ext| ext == "desktop")
    {
        return crate::local_fs::open_with_applications::linux::launch(application, local_path)
            .map_err(|err| CommandError::from_anyhow(&err));
    }
    // Both as people read them: many programs cannot open a `\\?\` path.
    let file = crate::local_fs::local_open::shell_path(local_path);
    let application = application.map(|path| crate::local_fs::local_open::shell_path(&path));
    app.opener()
        .open_path(file, application)
        .map_err(|err| CommandError::from_anyhow(&anyhow::anyhow!(err.to_string())))
}

#[cfg(target_os = "macos")]
async fn open_with_chooser<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    path: &Path,
) -> anyhow::Result<()> {
    use tauri_plugin_dialog::DialogExt;
    let app = window.app_handle();
    let chosen = crate::runtime::file_dialog::picked(|tx| {
        app.dialog()
            .file()
            .set_parent(window)
            .set_directory("/Applications")
            .add_filter("Applications", &["app"])
            .add_filter("All files", &["*"])
            .pick_file(move |picked| {
                let _ = tx.send(picked);
            });
    })
    .await;
    if let Some(app_str) = chosen {
        let file = crate::local_fs::local_open::shell_path(path);
        let approved = window.state::<crate::local_fs::local_open::ApprovedLocalPaths>();
        approved.approve_from_dialog(std::path::Path::new(&app_str));
        let store = window.state::<crate::store::Store>();
        if let Ok(program) = approved.canonical_application(std::path::Path::new(&app_str)) {
            let _ = store.trust_application(&program).await;
        }
        app.opener()
            .open_path(file, Some(app_str))
            .map_err(|err| anyhow::anyhow!(err.to_string()))?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
async fn open_with_chooser<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    path: &Path,
) -> anyhow::Result<()> {
    if let Some(program) =
        crate::local_fs::open_with_applications::linux::choose(window, path).await?
        && let Err(error) = window
            .state::<crate::store::Store>()
            .trust_application(&program)
            .await
    {
        log::warn!("could not remember the chosen application: {error}");
    }
    Ok(())
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
async fn open_with_chooser<R: tauri::Runtime>(
    _window: &tauri::WebviewWindow<R>,
    _path: &Path,
) -> anyhow::Result<()> {
    anyhow::bail!("the Open with chooser is unavailable on this platform")
}

/// Opens `path` in a program the user picks in Windows' own Open with
/// chooser, the one Explorer shows for "Choose another app". Its "Always use
/// this app" box is hidden: a pick here must not change the program Windows
/// opens this type of file with. Closing the chooser opens nothing.
#[cfg(windows)]
async fn open_with_chooser<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    path: &Path,
) -> anyhow::Result<()> {
    use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
    use windows::Win32::UI::Shell::{
        OAIF_EXEC, OAIF_HIDE_REGISTRATION, OPENASINFO, SHOpenWithDialog,
    };
    use windows::core::{HRESULT, PCWSTR};

    // HWND is not Send, so its value crosses to the main thread instead.
    let owner = crate::runtime::confirmation_window::window_handle(window)?;
    let file: Vec<u16> = crate::local_fs::local_open::shell_path(path)
        .encode_utf16()
        .chain([0])
        .collect();
    let (tx, rx) = tokio::sync::oneshot::channel();
    window.run_on_main_thread(move || {
        let info = OPENASINFO {
            pcszFile: PCWSTR(file.as_ptr()),
            pcszClass: PCWSTR::null(),
            oaifInFlags: OAIF_EXEC | OAIF_HIDE_REGISTRATION,
        };
        let shown = unsafe { SHOpenWithDialog(Some(HWND(owner as *mut _)), &info) };
        let _ = tx.send(match shown {
            Err(error) if error.code() == HRESULT::from_win32(ERROR_CANCELLED.0) => Ok(()),
            other => other,
        });
    })?;
    Ok(rx.await??)
}

/// The grant covered this class of file and this program. The final path is
/// checked again right before launch: a document that became a program on
/// disk, or a program swapped since authorization, is refused.
fn authorized_launch(
    approved_paths: &ApprovedLocalPaths,
    intent: &OpenWithIntent,
    local_path: &Path,
) -> CommandResult<(PathBuf, Option<PathBuf>)> {
    let open_kind = if intent.executable {
        OpenKind::Execute
    } else {
        OpenKind::Document
    };
    let local_path = approved_paths.validate(local_path, open_kind)?;
    let application = match intent.application.as_deref() {
        Some(authorized) if approved_paths.recheck_application(authorized)? != authorized => {
            return Err(CommandError::new(
                ErrorCode::PermissionDenied,
                "PermissionDenied",
            ));
        }
        authorized => authorized.map(Path::to_path_buf),
    };
    Ok((local_path, application))
}

/// [`authorized_launch`] again for a copy already launched. Its recorded path
/// is the canonical `\\?\` form, which the path check refuses as typed text.
fn reauthorized_launch(
    approved_paths: &ApprovedLocalPaths,
    intent: &OpenWithIntent,
    recorded: &Path,
) -> CommandResult<(PathBuf, Option<PathBuf>)> {
    let recorded = PathBuf::from(crate::local_fs::local_open::shell_path(recorded));
    authorized_launch(approved_paths, intent, &recorded)
}

#[tauri::command]
pub fn open_with_stop(watchers: State<'_, OpenWithWatchers>, id: String) -> CommandResult<()> {
    watchers.stop(&id);
    Ok(())
}

/// Called once `revision` of the copy has been uploaded, and only then.
#[tauri::command]
pub fn open_with_mark_synced(
    watchers: State<'_, OpenWithWatchers>,
    id: String,
    revision: String,
) -> CommandResult<()> {
    if watchers.mark_synced(&id, &revision) {
        Ok(())
    } else {
        Err(CommandError::new(
            ErrorCode::NotFound,
            "No such open-with copy",
        ))
    }
}

fn recovery_root(app: &AppHandle) -> Result<std::path::PathBuf, CommandError> {
    edit_recovery::root(app)
        .ok_or_else(|| CommandError::new(ErrorCode::NotFound, "No local data directory"))
}

/// Edits earlier runs could not upload. Collects sessions they left first,
/// so a crash is recovered as well as a normal exit.
#[tauri::command]
pub async fn open_with_recovered_edits(
    app: AppHandle,
    paths: State<'_, OpenWithSession>,
) -> Result<Vec<edit_recovery::RecoveredEdit>, CommandError> {
    let root = recovery_root(&app)?;
    let current = paths.dir.clone();
    tokio::task::spawn_blocking(move || {
        edit_recovery::collect_abandoned(&current, &root);
        // Versions before persistent editor sessions used the OS temp dir.
        // Recover those copies too.
        let legacy = std::env::temp_dir()
            .join("ftpeach-openwith")
            .join("current-placeholder");
        edit_recovery::collect_abandoned(&legacy, &root);
        edit_recovery::list(&root)
    })
    .await
    .map_err(|error| CommandError::new(ErrorCode::Internal, error.to_string()))
}

/// Opens the recovery folder itself; the renderer never names a path here.
#[tauri::command]
pub async fn open_with_reveal_recovered_edits(app: AppHandle) -> CommandResult<()> {
    let root = recovery_root(&app)?;
    #[cfg(feature = "smoke-test")]
    if crate::runtime::e2e_browser::hold_back_opening(&root.to_string_lossy()) {
        return Ok(());
    }
    let dir = root.clone();
    tokio::task::spawn_blocking(move || std::fs::create_dir_all(&dir))
        .await
        .map_err(|error| CommandError::new(ErrorCode::Internal, error.to_string()))?
        .map_err(CommandError::from)?;
    #[cfg(target_os = "linux")]
    if crate::app_config::is_flatpak() {
        return tokio::task::spawn_blocking(move || {
            crate::local_fs::open_with_applications::linux::open_via_portal(&root, false)
        })
        .await
        .map_err(|error| CommandError::new(ErrorCode::Internal, error.to_string()))?
        .map_err(|error| CommandError::from_anyhow(&error));
    }
    let app_handle = app.clone();
    tokio::task::spawn_blocking(move || {
        app_handle
            .opener()
            .open_path(
                crate::local_fs::local_open::external_path(&root),
                None::<String>,
            )
            .map_err(|error| CommandError::from_anyhow(&anyhow::anyhow!(error.to_string())))
    })
    .await
    .map_err(|error| CommandError::new(ErrorCode::Internal, error.to_string()))?
}

#[tauri::command]
pub async fn open_with_discard_recovered_edits(app: AppHandle) -> CommandResult<()> {
    let root = recovery_root(&app)?;
    match tokio::task::spawn_blocking(move || edit_recovery::discard(&root)).await {
        Ok(result) => Ok(result?),
        Err(error) => Err(CommandError::new(ErrorCode::Internal, error.to_string())),
    }
}

/// Returns application candidates capable of opening a file with the given name or extension.
#[tauri::command]
pub async fn open_with_applications(
    file_name: String,
) -> CommandResult<Vec<crate::local_fs::open_with_applications::ApplicationCandidate>> {
    tokio::task::spawn_blocking(move || {
        Ok(crate::local_fs::open_with_applications::query_applications(
            &file_name,
        ))
    })
    .await
    .map_err(|error| CommandError::new(ErrorCode::Internal, error.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn local_open_with_cannot_launch_without_its_grant() {
        let app = tauri::test::mock_app();
        app.manage(ApprovedLocalPaths::default());
        app.manage(crate::security::sensitive::AuthorizationState::default());
        let window = tauri::WebviewWindowBuilder::new(
            &app,
            "main",
            tauri::WebviewUrl::App("index.html".into()),
        )
        .build()
        .unwrap();
        let root = workspace();
        let file = root.join("notes.txt");
        std::fs::write(&file, b"test").unwrap();
        app.state::<ApprovedLocalPaths>()
            .approve_from_listing(&file);
        let error = fs_open_with(
            window,
            app.state(),
            app.state(),
            "no grant".into(),
            file.to_string_lossy().into_owned(),
            None,
            true,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::PermissionDenied);
        std::fs::remove_dir_all(root).unwrap();
    }

    fn workspace() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ftpeach-launch-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Mirrors open_with_start: resolve, download under the resolved name,
    /// approve the copy, then check the launch. Nothing is executed.
    fn prepare(dir: &Path, remote: &str, application: Option<&Path>) -> (OpenWithIntent, PathBuf) {
        let approved = ApprovedLocalPaths::default();
        let intent = OpenWithIntent::resolve(
            "c1",
            remote,
            application.map(|path| path.to_str().unwrap()),
            &approved,
        )
        .unwrap();
        let local = dir.join(&intent.local_name);
        std::fs::write(&local, b"payload").unwrap();
        (intent, local)
    }

    #[test]
    fn names_that_turn_into_scripts_are_launched_only_as_programs() {
        let dir = workspace();
        let approved = ApprovedLocalPaths::default();
        for remote in ["/srv/report.cmd.", "/srv/report.cmd ", "/srv/Report.Ps1."] {
            let (intent, local) = prepare(&dir, remote, None);
            assert!(intent.executable, "{remote:?}");
            approved.approve_from_listing(&local);
            assert!(authorized_launch(&approved, &intent, &local).is_ok());
            let mut as_document = intent;
            as_document.executable = false;
            assert_eq!(
                authorized_launch(&approved, &as_document, &local)
                    .unwrap_err()
                    .code,
                ErrorCode::PermissionDenied,
                "{remote:?}"
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_launched_copy_can_be_launched_again_from_its_recorded_path() {
        let dir = workspace();
        let approved = ApprovedLocalPaths::default();
        let (intent, local) = prepare(&dir, "/srv/two.txt", None);
        approved.approve_from_listing(&local);
        let (recorded, _) = authorized_launch(&approved, &intent, &local).unwrap();
        let (again, _) = reauthorized_launch(&approved, &intent, &recorded).unwrap();
        assert_eq!(again, recorded);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn started_copy_path_passes_upload_preflight() {
        let dir = workspace();
        let approved = ApprovedLocalPaths::default();
        let (intent, local) = prepare(&dir, "/srv/notes.txt", None);
        approved.approve_from_listing(&local);
        let (canonical, _) = authorized_launch(&approved, &intent, &local).unwrap();
        let started = OpenWithStarted::new("w1".into(), &canonical);
        assert!(
            approved.preflight(Path::new(&started.local_path)).is_ok(),
            "returned localPath must pass preflight: {}",
            started.local_path
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_program_replaced_after_authorization_is_refused() {
        let dir = workspace();
        let editor = dir.join("editor.exe");
        let other = dir.join("other.exe");
        std::fs::write(&editor, b"MZ").unwrap();
        std::fs::write(&other, b"MZ").unwrap();
        let approved = ApprovedLocalPaths::default();
        let (mut intent, local) = prepare(&dir, "/srv/notes.txt", Some(&editor));
        approved.approve_from_listing(&local);
        let (_, application) = authorized_launch(&approved, &intent, &local).unwrap();
        assert_eq!(application, Some(std::fs::canonicalize(&editor).unwrap()));

        std::fs::remove_file(&editor).unwrap();
        assert!(authorized_launch(&approved, &intent, &local).is_err());
        intent.application = Some(dir.join("OTHER.exe.").join(".."));
        assert!(authorized_launch(&approved, &intent, &local).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ok_result_local_path_is_camel_case() {
        let value =
            serde_json::to_value(OpenWithStarted::new("a".into(), Path::new("C:\\x"))).unwrap();
        assert!(
            value.get("localPath").is_some(),
            "expected localPath, got {value}"
        );
    }

    #[tokio::test]
    async fn cleanup_failed_session_dir_removes_part_and_resume_sidecar() {
        let dir = workspace();
        std::fs::write(dir.join(".ftpeach-123.part"), b"partial").unwrap();
        std::fs::write(dir.join(".ftpeach-resume.json"), b"{}").unwrap();
        cleanup_failed_session_dir(&dir).await;
        assert!(!dir.exists());
    }
}
