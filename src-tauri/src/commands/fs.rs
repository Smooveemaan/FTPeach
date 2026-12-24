use crate::ipc::{CommandError, CommandResult, ErrorCode};
use crate::local_fs::filesystem_safety::{
    ensure_path_no_reparse_points_now, validate_copy_relationship, validate_read_source,
    validate_write_destination, validated_rename_source,
};
use crate::local_fs::fs_listing::{self, FsEntry};
use crate::local_fs::mutations::guard as mutation_guard;
use crate::local_fs::roots::{self, Drive};
use crate::runtime::startup_prefetch::StartupPrefetch;
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::Manager;

#[tauri::command]
pub async fn fs_watch_directories(window: tauri::Window, paths: Vec<String>) -> CommandResult<()> {
    #[cfg(target_os = "linux")]
    crate::local_fs::directory_watch::replace(window, paths).await?;
    #[cfg(not(target_os = "linux"))]
    let _ = (window, paths);
    Ok(())
}

// Resolving a path is the first thing that can reach the network: a UNC
// address makes Windows contact the server before any later check runs. The
// thin wrappers below refuse an unconfirmed share from the path's text, then
// hand the work to the unchanged body.
#[tauri::command]
pub async fn fs_validate_copy(
    approved_paths: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
    source_path: String,
    dest_path: String,
) -> CommandResult<()> {
    approved_paths.preflight(Path::new(&source_path))?;
    approved_paths.preflight(Path::new(&dest_path))?;
    Ok(validate_copy_relationship(
        Path::new(&source_path),
        Path::new(&dest_path),
    )?)
}

/// A local folder's entries, the path they were listed under, and volume IDs
/// used to tell same-volume moves from cross-volume copies.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsList {
    path: String,
    entries: Vec<FsEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    volume_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ancestor_volumes: Option<std::collections::HashMap<String, String>>,
}

#[tauri::command]
pub async fn fs_list(
    approved_paths: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
    prefetch: tauri::State<'_, StartupPrefetch>,
    local_path: Option<String>,
    request_key: Option<String>,
) -> CommandResult<FsList> {
    let scope = request_key
        .as_deref()
        .and_then(|key| key.rsplit_once(':'))
        .map(|(scope, _)| scope.to_string())
        .filter(|scope| !scope.is_empty());
    let request = fs_listing::ListingRequest::start(request_key).map_err(CommandError::from)?;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    let listing = async {
        static REQUEST_SLOTS: std::sync::LazyLock<std::sync::Arc<tokio::sync::Semaphore>> =
            std::sync::LazyLock::new(|| std::sync::Arc::new(tokio::sync::Semaphore::new(4)));
        let permit = REQUEST_SLOTS
            .clone()
            .acquire_owned()
            .await
            .map_err(|error| CommandError::new(ErrorCode::Internal, error.to_string()))?;
        let target = match local_path.filter(|s| !s.is_empty()) {
            Some(p) => PathBuf::from(p),
            None => match roots::home() {
                Some(h) => h,
                None => {
                    return Err(CommandError::new(
                        ErrorCode::NotFound,
                        "Home directory not found",
                    ));
                }
            },
        };
        approved_paths.preflight(&target)?;
        validate_read_source(&target)
            .await
            .map_err(CommandError::from)?;
        let entries_result = match prefetch.take_listing(&target, &request.token).await {
            Some(entries) => Ok(entries),
            None => fs_listing::list_directory(&target, &request.token).await,
        };
        match entries_result {
            Ok(entries) => {
                // Canonicalization may block on SMB. Bound blocking workers and
                // keep their permit until the OS call actually returns.
                let approvals = approved_paths.inner().clone();
                let approval_target = target.clone();
                let token = request.token.clone();
                let scope_for_approval = scope.clone();
                let (entries, volume_id, ancestor_volumes) =
                    tokio::task::spawn_blocking(move || {
                        let _permit = permit;
                        approvals.approve_listed_for_scope(
                            scope_for_approval.as_deref(),
                            &approval_target,
                            entries
                                .iter()
                                .map(|entry| (entry.name.as_str(), entry.is_reparse_point)),
                            || token.is_cancelled(),
                        );
                        let (volume_id, ancestor_volumes) =
                            fs_listing::directory_volumes(&approval_target);
                        (entries, volume_id, ancestor_volumes)
                    })
                    .await
                    .map_err(|error| CommandError::new(ErrorCode::Internal, error.to_string()))?;
                Ok(FsList {
                    path: target.to_string_lossy().into_owned(),
                    entries,
                    volume_id,
                    ancestor_volumes,
                })
            }
            Err(e) => Err(CommandError::from(e)),
        }
    };
    tokio::select! {
        biased;
        _ = request.token.cancelled() => Err(CommandError::new(ErrorCode::Cancelled, "Local listing cancelled")),
        result = tokio::time::timeout_at(deadline, listing) => result.unwrap_or_else(|_| Err(CommandError::new(ErrorCode::TimedOut, "Local listing deadline exceeded"))),
    }
}

#[tauri::command]
pub fn fs_cancel_list(request_key: String) {
    fs_listing::ListingRequest::cancel(&request_key);
}

#[tauri::command]
pub async fn fs_folder_stats(
    app: tauri::AppHandle,
    approved_paths: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
    sessions: tauri::State<'_, crate::session::Sessions>,
    request_id: String,
    local_path: String,
) -> CommandResult<crate::application::folder_stats::FolderStats> {
    let target = PathBuf::from(&local_path);
    approved_paths.preflight(&target)?;
    crate::application::folder_stats::count_local(&app, &sessions, &request_id, &target).await
}

#[tauri::command]
pub fn fs_cancel_folder_stats(request_id: String) {
    crate::application::folder_stats::cancel(&request_id);
}

#[tauri::command]
pub fn fs_homedir() -> String {
    roots::home()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default()
}

#[tauri::command]
pub async fn fs_drives() -> Vec<Drive> {
    roots::drives().await
}

#[tauri::command]
pub async fn fs_mkdir(
    approved_paths: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
    prefetch: tauri::State<'_, StartupPrefetch>,
    local_path: String,
) -> CommandResult<()> {
    prefetch.invalidate_listings();
    approved_paths.preflight(Path::new(&local_path))?;
    fs_mkdir_checked(local_path).await
}

async fn fs_mkdir_checked(local_path: String) -> CommandResult<()> {
    Ok(crate::local_fs::local_create::create_dir(Path::new(&local_path)).await?)
}

#[tauri::command]
pub async fn fs_rename(
    approved_paths: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
    prefetch: tauri::State<'_, StartupPrefetch>,
    old_path: String,
    new_path: String,
    overwrite: Option<bool>,
) -> CommandResult<()> {
    prefetch.invalidate_listings();
    approved_paths.preflight(Path::new(&old_path))?;
    approved_paths.preflight(Path::new(&new_path))?;
    fs_rename_checked(old_path, new_path, overwrite).await
}

async fn fs_rename_checked(
    old_path: String,
    new_path: String,
    overwrite: Option<bool>,
) -> CommandResult<()> {
    let _lease0 = match crate::local_fs::target_reservation::Reservation::acquire(&old_path) {
        Ok(lease) => lease,
        Err(error) => return Err(error.into()),
    };
    // One lease already protects both names when their reservation keys match.
    let same_key = crate::local_fs::target_reservation::key(None, &old_path)
        == crate::local_fs::target_reservation::key(None, &new_path);
    let _lease1 = match if same_key {
        Ok(None)
    } else {
        crate::local_fs::target_reservation::Reservation::acquire(&new_path).map(Some)
    } {
        Ok(lease) => lease,
        Err(error) => return Err(error.into()),
    };
    let mutation = mutation_guard().write().await;
    let case_only =
        cfg!(windows) && old_path != new_path && old_path.to_lowercase() == new_path.to_lowercase();
    if !case_only
        && let Err(error) = validate_copy_relationship(Path::new(&old_path), Path::new(&new_path))
    {
        return Err(error.into());
    }
    let old_path = match validated_rename_source(Path::new(&old_path)).await {
        Ok(Some((path, _))) => path,
        Ok(None) => return Err(anyhow::anyhow!("Source does not exist").into()),
        Err(error) => return Err(error.into()),
    };
    if let Err(error) = validate_write_destination(Path::new(&new_path)).await {
        return Err(error.into());
    }
    if let Err(error) = ensure_path_no_reparse_points_now(&old_path) {
        return Err(error.into());
    }
    if let Err(error) = ensure_path_no_reparse_points_now(Path::new(&new_path)) {
        return Err(error.into());
    }
    // Only an explicit `true` may replace: a caller that omits the flag has
    // not resolved a conflict, so an existing target must survive.
    let overwrite = overwrite == Some(true);
    let result = if overwrite {
        tokio::fs::rename(&old_path, &new_path)
            .await
            .map_err(anyhow::Error::from)
    } else {
        crate::protocol::transfer_file::rename_no_replace(&old_path, Path::new(&new_path)).await
    };
    let result = match result {
        Err(error) if crate::local_fs::verified_move::is_cross_volume(&error) => {
            // Atomically downgrade the exclusive write lock to a shared read lock during
            // the slow cross-volume copy+verify phase (+ source/target reservations) so
            // concurrent downloads can start and commit while ancestor moves/deletes stay blocked.
            let read_guard = mutation.downgrade();
            let old_for_stage = old_path.clone();
            let new_for_stage = PathBuf::from(&new_path);
            let staged = tokio::task::spawn_blocking(move || {
                crate::local_fs::verified_move::StagedMove::copy_and_verify(
                    old_for_stage,
                    new_for_stage,
                )
            })
            .await
            .unwrap_or_else(|error| Err(error.into()));
            drop(read_guard);
            match staged {
                Ok(staged) => {
                    let _write_guard = mutation_guard().write().await;
                    tokio::task::spawn_blocking(move || staged.commit_and_delete_source(overwrite))
                        .await
                        .unwrap_or_else(|error| Err(error.into()))
                }
                Err(error) => Err(error),
            }
        }
        other => other,
    };
    Ok(result?)
}

#[tauri::command]
pub async fn fs_copy_file(
    approved_paths: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
    prefetch: tauri::State<'_, StartupPrefetch>,
    source_path: String,
    dest_path: String,
    overwrite: Option<bool>,
) -> CommandResult<()> {
    prefetch.invalidate_listings();
    approved_paths.preflight(Path::new(&source_path))?;
    approved_paths.preflight(Path::new(&dest_path))?;
    fs_copy_file_checked(source_path, dest_path, overwrite).await
}

async fn fs_copy_file_checked(
    source_path: String,
    dest_path: String,
    overwrite: Option<bool>,
) -> CommandResult<()> {
    let _lease0 = match crate::local_fs::target_reservation::Reservation::acquire(&dest_path) {
        Ok(lease) => lease,
        Err(error) => return Err(error.into()),
    };
    let _mutation = mutation_guard().read().await;
    if let Err(error) = validate_copy_relationship(Path::new(&source_path), Path::new(&dest_path)) {
        return Err(error.into());
    }
    if let Err(error) = validate_read_source(Path::new(&source_path)).await {
        return Err(error.into());
    }
    if let Err(error) = validate_write_destination(Path::new(&dest_path)).await {
        return Err(error.into());
    }
    if let Err(error) = ensure_path_no_reparse_points_now(Path::new(&source_path)) {
        return Err(error.into());
    }
    if let Err(error) = ensure_path_no_reparse_points_now(Path::new(&dest_path)) {
        return Err(error.into());
    }
    Ok(crate::local_fs::staged_copy::copy_file(
        Path::new(&source_path),
        Path::new(&dest_path),
        overwrite == Some(true),
        &tokio_util::sync::CancellationToken::new(),
    )
    .await?)
}

#[tauri::command]
pub async fn fs_delete<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    authorization: tauri::State<'_, crate::security::sensitive::AuthorizationState>,
    approved_paths: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
    authorization_token: String,
    local_path: String,
    permanent: bool,
) -> CommandResult<()> {
    // Before anything resolves, stats or opens the path: resolving a UNC
    // path is itself network access, and even a rejected token would have
    // canonicalized it first.
    approved_paths.preflight(Path::new(&local_path))?;
    crate::security::sensitive::consume(
        &window,
        &authorization,
        &authorization_token,
        crate::security::sensitive::SensitiveOperation::FsDelete,
        &local_path,
    )?;
    if let Some(prefetch) = window.try_state::<StartupPrefetch>() {
        prefetch.invalidate_listings();
    }
    fs_delete_authorized(local_path, permanent).await
}

async fn fs_delete_authorized(local_path: String, permanent: bool) -> CommandResult<()> {
    let _lease0 = match crate::local_fs::target_reservation::Reservation::acquire(&local_path) {
        Ok(lease) => lease,
        Err(error) => return Err(error.into()),
    };
    let _mutation = mutation_guard().write().await;
    if permanent {
        return crate::local_fs::fs_delete::fs_delete_permanently(local_path).await;
    }

    crate::local_fs::recycle_bin::fs_move_to_recycle_bin(local_path).await
}

/// Per-item result of a batch local delete (`fs_delete_batch`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsDeleteBatchItem {
    pub path: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<ErrorCode>,
}

#[tauri::command]
pub async fn fs_delete_batch<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    authorization: tauri::State<'_, crate::security::sensitive::AuthorizationState>,
    approved_paths: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
    authorization_token: String,
    local_paths: Vec<String>,
    permanent: bool,
) -> CommandResult<Vec<FsDeleteBatchItem>> {
    for path in &local_paths {
        approved_paths.preflight(Path::new(path))?;
    }
    let raw_target = serde_json::to_string(&local_paths)
        .map_err(|error| CommandError::new(ErrorCode::InvalidInput, error.to_string()))?;
    crate::security::sensitive::consume(
        &window,
        &authorization,
        &authorization_token,
        crate::security::sensitive::SensitiveOperation::FsDeleteBatch,
        &raw_target,
    )?;
    if let Some(prefetch) = window.try_state::<StartupPrefetch>() {
        prefetch.invalidate_listings();
    }
    Ok(fs_delete_batch_authorized(local_paths, permanent).await)
}

async fn fs_delete_batch_authorized(
    local_paths: Vec<String>,
    permanent: bool,
) -> Vec<FsDeleteBatchItem> {
    let mut outcomes: Vec<CommandResult<()>> = (0..local_paths.len()).map(|_| Ok(())).collect();
    let mut leases = Vec::with_capacity(local_paths.len());
    let mut reserved_keys = std::collections::HashSet::with_capacity(local_paths.len());
    let mut failed_keys: std::collections::HashMap<String, CommandError> =
        std::collections::HashMap::new();
    let mut runnable: Vec<(usize, String)> = Vec::with_capacity(local_paths.len());

    for (idx, path) in local_paths.iter().enumerate() {
        let key = crate::local_fs::target_reservation::key(None, path);
        if let Some(error) = failed_keys.get(&key) {
            outcomes[idx] = Err(error.clone());
            continue;
        }
        if !reserved_keys.contains(&key) {
            match crate::local_fs::target_reservation::Reservation::acquire(path) {
                Ok(lease) => {
                    reserved_keys.insert(key);
                    leases.push(lease);
                }
                Err(error) => {
                    let err: CommandError = error.into();
                    failed_keys.insert(key, err.clone());
                    outcomes[idx] = Err(err);
                    continue;
                }
            }
        }
        runnable.push((idx, path.clone()));
    }

    if !runnable.is_empty() {
        let _mutation = mutation_guard().write().await;
        if permanent {
            for (idx, path) in runnable {
                outcomes[idx] = crate::local_fs::fs_delete::fs_delete_permanently(path).await;
            }
        } else {
            let paths: Vec<String> = runnable.iter().map(|(_, p)| p.clone()).collect();
            let batch_results =
                crate::local_fs::recycle_bin::fs_move_batch_to_recycle_bin(paths).await;
            for ((idx, _), res) in runnable.into_iter().zip(batch_results) {
                outcomes[idx] = res;
            }
        }
    }

    drop(leases);

    local_paths
        .into_iter()
        .zip(outcomes)
        .map(|(path, outcome)| match outcome {
            Ok(()) => FsDeleteBatchItem {
                path,
                ok: true,
                error: None,
                error_code: None,
            },
            Err(err) => FsDeleteBatchItem {
                path,
                ok: false,
                error: Some(err.message),
                error_code: Some(err.code),
            },
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn home_command_uses_the_operating_system_home() {
        let expected = std::env::home_dir().unwrap();
        assert!(expected.is_absolute());
        assert_eq!(fs_homedir(), expected.to_string_lossy().into_owned());
    }

    #[tokio::test]
    async fn drive_command_returns_labeled_navigation_paths() {
        let drives = serde_json::to_value(fs_drives().await).unwrap();
        let drives = drives.as_array().unwrap();
        let current = std::env::current_dir().unwrap();
        assert!(
            drives
                .iter()
                .any(|drive| { current.starts_with(drive["path"].as_str().unwrap()) })
        );
        assert!(drives.iter().all(|drive| {
            Path::new(drive["path"].as_str().unwrap()).is_absolute()
                && !drive["label"].as_str().unwrap().is_empty()
        }));
    }

    #[cfg(windows)]
    #[test]
    fn reveal_in_explorer_shell_rejects_missing_path_without_opening_explorer() {
        let missing =
            std::env::temp_dir().join(format!("ftpeach-missing-reveal-{}", uuid::Uuid::new_v4()));
        let err = std::thread::spawn(move || {
            let mut outcome = None;
            reveal_in_explorer_shell(
                &missing.to_string_lossy(),
                |res| outcome = Some(res),
                || false,
            );
            outcome.unwrap()
        })
        .join()
        .unwrap()
        .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
    }

    #[cfg(windows)]
    #[test]
    fn explorer_selection_confirmation_waits_for_selection_to_stick_after_reset() {
        use std::time::Duration;

        let poll = Duration::from_millis(100);
        let confirm = Duration::from_millis(300);
        let timeout = Duration::from_secs(2);

        // Cold Explorer populates, briefly shows selection, resets it, then holds selection.
        let mut ticks = [
            ExplorerSelectionTick::NotReady,
            ExplorerSelectionTick::Selected,
            ExplorerSelectionTick::Selected,
            ExplorerSelectionTick::Reselected,
            ExplorerSelectionTick::Selected,
            ExplorerSelectionTick::Selected,
            ExplorerSelectionTick::Selected,
            ExplorerSelectionTick::Selected,
        ]
        .into_iter();
        let mut sleeps = 0usize;
        let stuck = confirm_explorer_selection(
            timeout,
            confirm,
            poll,
            || ticks.next().unwrap_or(ExplorerSelectionTick::Selected),
            |d| {
                assert_eq!(d, poll);
                sleeps += 1;
            },
        );
        assert!(stuck);
        // Must not succeed before the post-reset selection has held for `confirm`.
        assert_eq!(sleeps, 7);

        let mut timeout_sleeps = 0usize;
        let timed_out = confirm_explorer_selection(
            Duration::from_millis(300),
            confirm,
            poll,
            || ExplorerSelectionTick::NotReady,
            |_| timeout_sleeps += 1,
        );
        assert!(!timed_out);
        assert_eq!(timeout_sleeps, 3);

        let mut cancel_sleeps = 0usize;
        let mut cancel_ticks = [
            ExplorerSelectionTick::NotReady,
            ExplorerSelectionTick::Cancelled,
        ]
        .into_iter();
        let cancelled = confirm_explorer_selection(
            timeout,
            confirm,
            poll,
            || {
                cancel_ticks
                    .next()
                    .unwrap_or(ExplorerSelectionTick::Cancelled)
            },
            |_| cancel_sleeps += 1,
        );
        assert!(!cancelled);
        assert_eq!(cancel_sleeps, 1);

        assert_eq!(
            reveal_parent_dir(r"C:\work\shown.txt"),
            Some(Path::new(r"C:\work"))
        );
        assert_eq!(
            reveal_parent_dir(r"C:\work\shown-folder"),
            Some(Path::new(r"C:\work"))
        );
        assert_eq!(reveal_parent_dir(r"C:\"), None);
    }
    #[test]
    fn explorer_and_programs_get_the_path_without_the_verbatim_prefix() {
        assert_eq!(
            shell_targets(Path::new(r"\\?\UNC\srv\share\a b.txt")),
            (
                r"\\srv\share\a b.txt".into(),
                r"/select,\\srv\share\a b.txt".into()
            )
        );
    }

    #[tokio::test]
    async fn create_commands_keep_the_service_error_codes() {
        let root =
            std::env::temp_dir().join(format!("ftpeach-create-cmd-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("held.txt").to_string_lossy().into_owned();
        let code = |result: CommandResult<()>| result.err().map(|error| error.code);
        {
            let _held = crate::local_fs::target_reservation::Reservation::acquire(&file).unwrap();
            assert_eq!(
                code(fs_create_file_checked(file.clone()).await),
                Some(ErrorCode::Busy)
            );
            assert_eq!(
                code(fs_mkdir_checked(file.clone()).await),
                Some(ErrorCode::Busy)
            );
        }
        assert_eq!(code(fs_create_file_checked(file.clone()).await), None);
        assert_eq!(
            code(fs_create_file_checked(file.clone()).await),
            Some(ErrorCode::AlreadyExists)
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn protected_app_data_public_commands() {
        const FIXTURE: &str = "FTPEACH_P0_GUARD_FIXTURE";
        if let Some(root) = std::env::var_os(FIXTURE) {
            let root = PathBuf::from(root);
            // The data folder of this OS, under the profile set below.
            let app = crate::store::Store::default_dir().unwrap();
            assert!(app.starts_with(&root), "{}", app.display());
            std::fs::create_dir_all(app.join("nested")).unwrap();
            std::fs::write(app.join("secret"), b"keep").unwrap();
            let outside = root.join("outside.txt");
            let mut directories = vec![
                app.clone(),
                std::fs::canonicalize(&app).unwrap(),
                app.join("nested/.."),
            ];
            // Linux volumes tell names apart by case.
            if !cfg!(target_os = "linux") {
                directories.push(PathBuf::from(app.to_string_lossy().to_uppercase()));
            }
            let text = app.to_string_lossy();
            let unc = PathBuf::from(format!(r"\\localhost\{}${}", &text[..1], &text[2..]));
            if std::env::var_os("FTPEACH_REQUIRE_UNC_FIXTURES").is_some() {
                assert!(
                    unc.exists(),
                    "Required local SMB fixture is unavailable: {}",
                    unc.display()
                );
            }
            if unc.exists() {
                directories.push(std::fs::canonicalize(&unc).unwrap());
                directories.push(unc);
            }
            for directory in directories {
                let secret = directory.join("secret");
                assert!(
                    (fs_copy_file_checked(
                        secret.to_string_lossy().into_owned(),
                        outside.to_string_lossy().into_owned(),
                        None
                    )
                    .await)
                        .is_err()
                );
                assert!(
                    (fs_create_file_checked(
                        directory.join("missing").to_string_lossy().into_owned()
                    )
                    .await)
                        .is_err()
                );
                assert!(
                    (fs_mkdir_checked(
                        directory
                            .join("missing/child")
                            .to_string_lossy()
                            .into_owned()
                    )
                    .await)
                        .is_err()
                );
                assert!(
                    (fs_delete_authorized(secret.to_string_lossy().into_owned(), true).await)
                        .is_err()
                );
                assert!(
                    (fs_delete_authorized(directory.to_string_lossy().into_owned(), true).await)
                        .is_err()
                );
                let sessions = crate::session::Sessions::default();
                let stats_err = crate::application::folder_stats::count_local_for_test(
                    &sessions,
                    &uuid::Uuid::new_v4().to_string(),
                    &directory,
                )
                .await
                .unwrap_err();
                assert_eq!(stats_err.code, ErrorCode::PermissionDenied);
                assert_eq!(std::fs::read(app.join("secret")).unwrap(), b"keep");
            }
            // Counting the parent of FTPeach's data dir skips the protected dir without reading its secrets.
            let sessions = crate::session::Sessions::default();
            let parent_stats = crate::application::folder_stats::count_local_for_test(
                &sessions,
                &uuid::Uuid::new_v4().to_string(),
                app.parent().unwrap(),
            )
            .await
            .unwrap();
            assert!(parent_stats.skipped_unreadable >= 1);
            assert_eq!(parent_stats.files, 0);
            assert!(
                (fs_delete_authorized(app.parent().unwrap().to_string_lossy().into_owned(), true)
                    .await)
                    .is_err()
            );
            assert!(!outside.exists());
            return;
        }
        let root = std::env::temp_dir().join(format!("ftpeach-guard-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "commands::fs::tests::protected_app_data_public_commands",
                "--nocapture",
            ])
            .env(FIXTURE, &root)
            .env("APPDATA", root.join("roaming"))
            .env("USERPROFILE", &root)
            .env("HOME", &root)
            .env_remove("XDG_DATA_HOME")
            .output()
            .unwrap();
        std::fs::remove_dir_all(root).unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[tokio::test]
    async fn public_delete_command_keeps_the_normal_file_manager_scenario() {
        let root = std::env::temp_dir().join(format!("ftpeach-fs-test-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(root.join("folder"))
            .await
            .unwrap();
        tokio::fs::write(root.join("folder").join("file.txt"), b"test")
            .await
            .unwrap();

        let result =
            fs_delete_authorized(root.join("folder").to_string_lossy().into_owned(), false).await;

        assert!(result.is_ok(), "{result:?}");
        assert!(!root.join("folder").exists());
        let _ = tokio::fs::remove_dir_all(root).await;
    }

    #[tokio::test]
    async fn rename_and_copy_without_an_overwrite_decision_keep_the_existing_target() {
        let root = std::env::temp_dir().join(format!("ftpeach-fs-test-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let source = root.join("source.txt");
        let target = root.join("target.txt");
        tokio::fs::write(&source, b"source").await.unwrap();
        tokio::fs::write(&target, b"external").await.unwrap();
        let path = |p: &Path| p.to_string_lossy().into_owned();

        for overwrite in [None, Some(false)] {
            let result = fs_rename_checked(path(&source), path(&target), overwrite).await;
            // The code the pane answers with its replace prompt.
            assert_eq!(
                result.unwrap_err().code,
                crate::ipc::ErrorCode::AlreadyExists,
                "{overwrite:?}"
            );
            let result = fs_copy_file_checked(path(&source), path(&target), overwrite).await;
            assert!(result.is_err(), "{overwrite:?}");
            assert_eq!(std::fs::read(&source).unwrap(), b"source");
            assert_eq!(std::fs::read(&target).unwrap(), b"external");
        }
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2);

        let result = fs_copy_file_checked(path(&source), path(&target), Some(true)).await;
        assert!(result.is_ok(), "{result:?}");
        assert_eq!(std::fs::read(&target).unwrap(), b"source");
        tokio::fs::write(&target, b"external").await.unwrap();
        let result = fs_rename_checked(path(&source), path(&target), Some(true)).await;
        assert!(result.is_ok(), "{result:?}");
        assert!(!source.exists());
        assert_eq!(std::fs::read(&target).unwrap(), b"source");
        let _ = tokio::fs::remove_dir_all(root).await;
    }

    #[tokio::test]
    async fn permanent_delete_bypasses_the_recycle_bin() {
        let root = std::env::temp_dir().join(format!("ftpeach-fs-test-{}", uuid::Uuid::new_v4()));
        let file = root.join("permanent.txt");
        tokio::fs::create_dir_all(&root).await.unwrap();
        tokio::fs::write(&file, b"test").await.unwrap();

        let result = fs_delete_authorized(file.to_string_lossy().into_owned(), true).await;

        assert!(result.is_ok(), "{result:?}");
        assert!(!file.exists());
        let _ = tokio::fs::remove_dir_all(root).await;
    }

    #[tokio::test]
    async fn batch_delete_isolates_busy_items_and_deletes_the_rest() {
        let root = std::env::temp_dir().join(format!("ftpeach-fs-batch-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let busy = root.join("busy.txt");
        let free = root.join("free.txt");
        tokio::fs::write(&busy, b"busy").await.unwrap();
        tokio::fs::write(&free, b"free").await.unwrap();
        let busy_path = busy.to_string_lossy().into_owned();
        let free_path = free.to_string_lossy().into_owned();

        let _held = crate::local_fs::target_reservation::Reservation::acquire(&busy_path).unwrap();
        let items = fs_delete_batch_authorized(
            vec![busy_path.clone(), busy_path.clone(), free_path.clone()],
            true,
        )
        .await;

        assert_eq!(items.len(), 3);
        assert!(!items[0].ok);
        assert_eq!(items[0].error_code, Some(ErrorCode::Busy));
        assert!(!items[1].ok);
        assert_eq!(items[1].error_code, Some(ErrorCode::Busy));
        assert!(items[2].ok);
        assert!(busy.exists());
        assert!(!free.exists());
        let _ = tokio::fs::remove_dir_all(root).await;
    }

    #[tokio::test]
    async fn copy_runs_under_shared_guard_while_rename_and_delete_still_serialize() {
        // Tokio's RwLock is fair: a writer queued by another parallel test in this
        // process would block a second reader while this test holds `download_guard`.
        // Run the lock-semantics assertion in an isolated child process.
        const FIXTURE: &str = "FTPEACH_MUTATION_GUARD_TEST";
        if std::env::var_os(FIXTURE).is_none() {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "commands::fs::tests::copy_runs_under_shared_guard_while_rename_and_delete_still_serialize",
                    "--nocapture",
                ])
                .env(FIXTURE, "1")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        let root = std::env::temp_dir().join(format!("ftpeach-guard-rw-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let src = root.join("src.txt");
        let dst = root.join("dst.txt");
        let ren_src = root.join("ren_src.txt");
        let ren_dst = root.join("ren_dst.txt");
        let del = root.join("del.txt");
        tokio::fs::write(&src, b"hello").await.unwrap();
        tokio::fs::write(&ren_src, b"move").await.unwrap();
        tokio::fs::write(&del, b"bye").await.unwrap();

        // Hold a shared read guard just as DownloadTarget does during a network download.
        let download_guard = mutation_guard().read().await;
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            fs_copy_file_checked(
                src.to_string_lossy().into_owned(),
                dst.to_string_lossy().into_owned(),
                Some(false),
            ),
        )
        .await
        .expect("copy must not block on an active download's shared guard")
        .unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), b"hello");

        // Rename and delete must still wait for the exclusive write guard.
        let ren_task = tokio::spawn(fs_rename_checked(
            ren_src.to_string_lossy().into_owned(),
            ren_dst.to_string_lossy().into_owned(),
            Some(false),
        ));
        let del_task = tokio::spawn(fs_delete_authorized(
            del.to_string_lossy().into_owned(),
            true,
        ));
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        assert!(
            !ren_task.is_finished(),
            "rename must wait for active download guard"
        );
        assert!(
            !del_task.is_finished(),
            "delete must wait for active download guard"
        );

        drop(download_guard);
        ren_task.await.unwrap().unwrap();
        del_task.await.unwrap().unwrap();
        assert!(!ren_src.exists());
        assert_eq!(std::fs::read(&ren_dst).unwrap(), b"move");
        assert!(!del.exists());
        let _ = tokio::fs::remove_dir_all(root).await;
    }
}

#[tauri::command]
pub async fn fs_create_file(
    approved_paths: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
    prefetch: tauri::State<'_, StartupPrefetch>,
    local_path: String,
) -> CommandResult<()> {
    prefetch.invalidate_listings();
    approved_paths.preflight(Path::new(&local_path))?;
    fs_create_file_checked(local_path).await
}

async fn fs_create_file_checked(local_path: String) -> CommandResult<()> {
    Ok(crate::local_fs::local_create::create_file(Path::new(&local_path)).await?)
}

/// How many probes of a network path may be in flight at once.
///
/// A share that stops answering leaves its `metadata` call blocked inside
/// Windows, and a timeout on the future does not take that OS worker back.
/// What can be bounded is how many of them there are, so a wedged share
/// costs a handful of threads rather than one per attempt.
static NETWORK_PROBES: std::sync::LazyLock<tokio::sync::Semaphore> =
    std::sync::LazyLock::new(|| tokio::sync::Semaphore::new(4));

#[tauri::command]
pub async fn fs_is_dir(
    approved_paths: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
    local_path: String,
) -> Result<bool, CommandError> {
    // A `metadata` call is enough to reach a share, so an unconfirmed one is
    // refused rather than answered.
    approved_paths.preflight(Path::new(&local_path))?;
    let probe =
        async {
            let _permit =
                if crate::local_fs::local_open::is_network_path(Path::new(&local_path)) {
                    Some(NETWORK_PROBES.acquire().await.map_err(|error| {
                        CommandError::new(ErrorCode::Internal, error.to_string())
                    })?)
                } else {
                    None
                };
            Ok::<bool, CommandError>(
                tokio::fs::metadata(&local_path)
                    .await
                    .map(|m| m.is_dir())
                    .unwrap_or(false),
            )
        };
    tokio::time::timeout(std::time::Duration::from_secs(10), probe)
        .await
        .unwrap_or(Ok(false))
}

#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExplorerSelectionTick {
    /// Matching Explorer window is not ready or has no enumerated items yet.
    NotReady,
    /// Target item is currently selected in the matching Explorer window.
    Selected,
    /// Target item was unselected and `SelectItem` was re-applied.
    Reselected,
    /// A newer `fs_reveal_path` superseded this confirmation loop.
    Cancelled,
}

#[cfg(windows)]
fn reveal_parent_dir(shell: &str) -> Option<&Path> {
    Path::new(shell)
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
}

#[cfg(windows)]
fn confirm_explorer_selection(
    timeout: std::time::Duration,
    confirm_window: std::time::Duration,
    poll_interval: std::time::Duration,
    mut step: impl FnMut() -> ExplorerSelectionTick,
    mut sleep: impl FnMut(std::time::Duration),
) -> bool {
    let mut elapsed = std::time::Duration::ZERO;
    let mut confirmed_for: Option<std::time::Duration> = None;
    while elapsed < timeout {
        match step() {
            ExplorerSelectionTick::Selected => {
                let held = confirmed_for.map_or(std::time::Duration::ZERO, |d| d + poll_interval);
                if held >= confirm_window {
                    return true;
                }
                confirmed_for = Some(held);
            }
            ExplorerSelectionTick::Reselected | ExplorerSelectionTick::NotReady => {
                confirmed_for = None;
            }
            ExplorerSelectionTick::Cancelled => return false,
        }
        sleep(poll_interval);
        elapsed += poll_interval;
    }
    false
}

#[cfg(windows)]
static REVEAL_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Reveals a canonical shell path in Windows File Explorer via the Shell API.
/// Invokes `on_opened` immediately after `SHOpenFolderAndSelectItems` returns
/// so the IPC response does not wait for cold Explorer selection confirmation,
/// then keeps the selection stuck in the background until superseded or done.
#[cfg(windows)]
fn reveal_in_explorer_shell(
    shell: &str,
    on_opened: impl FnOnce(std::io::Result<()>),
    is_cancelled: impl Fn() -> bool,
) {
    use std::time::Duration;
    use windows::{
        Win32::{
            System::{
                Com::{
                    CLSCTX_ALL, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
                    CoUninitialize, IServiceProvider,
                },
                Variant::VARIANT,
            },
            UI::Shell::{
                Common::ITEMIDLIST, IEnumIDList, IFolderView, ILCombine, ILCreateFromPathW,
                ILFindLastID, ILFree, ILIsEqual, IPersistFolder2, IShellBrowser, IShellView,
                IShellWindows, SHOpenFolderAndSelectItems, SID_STopLevelBrowser, SVGIO_ALLVIEW,
                SVGIO_SELECTION, SVSI_DESELECTOTHERS, SVSI_ENSUREVISIBLE, SVSI_FOCUSED,
                SVSI_SELECT, SVSI_SELECTIONMARK, ShellWindows,
            },
        },
        core::{HSTRING, Interface},
    };

    struct ComGuard;
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    struct PidlGuard(*mut ITEMIDLIST);
    impl Drop for PidlGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { ILFree(Some(self.0)) };
            }
        }
    }

    fn is_item_selected(
        folder_view: &IFolderView,
        parent_pidl: *const ITEMIDLIST,
        item_pidl: *const ITEMIDLIST,
    ) -> bool {
        let Ok(enum_sel) = (unsafe { folder_view.Items::<IEnumIDList>(SVGIO_SELECTION) }) else {
            return false;
        };
        let mut buf = [std::ptr::null_mut(); 1];
        loop {
            buf[0] = std::ptr::null_mut();
            let mut fetched = 0u32;
            let hr = unsafe { enum_sel.Next(&mut buf, Some(&mut fetched)) };
            if hr.is_err() || fetched == 0 || buf[0].is_null() {
                return false;
            }
            let rel = PidlGuard(buf[0]);
            let combined = PidlGuard(unsafe { ILCombine(Some(parent_pidl), Some(rel.0)) });
            if !combined.0.is_null() && unsafe { ILIsEqual(combined.0, item_pidl) }.as_bool() {
                return true;
            }
        }
    }

    fn find_folder_view(parent_pidl: *const ITEMIDLIST) -> Option<(IShellView, IFolderView)> {
        let windows: IShellWindows =
            unsafe { CoCreateInstance(&ShellWindows, None, CLSCTX_ALL) }.ok()?;
        let count = unsafe { windows.Count() }.ok()?;
        for i in (0..count).rev() {
            let index = VARIANT::from(i);
            let Ok(disp) = (unsafe { windows.Item(&index) }) else {
                continue;
            };
            let Ok(sp) = disp.cast::<IServiceProvider>() else {
                continue;
            };
            let Ok(browser) = (unsafe { sp.QueryService::<IShellBrowser>(&SID_STopLevelBrowser) })
            else {
                continue;
            };
            let Ok(shell_view) = (unsafe { browser.QueryActiveShellView() }) else {
                continue;
            };
            let Ok(folder_view) = shell_view.cast::<IFolderView>() else {
                continue;
            };
            let Ok(persist) = (unsafe { folder_view.GetFolder::<IPersistFolder2>() }) else {
                continue;
            };
            let Ok(cur_folder) = (unsafe { persist.GetCurFolder() }) else {
                continue;
            };
            let cur_folder = PidlGuard(cur_folder);
            if !cur_folder.0.is_null() && unsafe { ILIsEqual(cur_folder.0, parent_pidl) }.as_bool()
            {
                return Some((shell_view, folder_view));
            }
        }
        None
    }

    fn ensure_explorer_selection(
        parent_pidl: *const ITEMIDLIST,
        child_pidl: *const ITEMIDLIST,
        item_pidl: *const ITEMIDLIST,
        is_cancelled: &impl Fn() -> bool,
    ) {
        // Cold WinUI 3 Explorer windows can finish initializing their navigation
        // pane after SHOpenFolderAndSelectItems returns and clear the initial
        // selection; re-apply SelectItem until the selection sticks.
        let select_flags = (SVSI_SELECT.0
            | SVSI_DESELECTOTHERS.0
            | SVSI_ENSUREVISIBLE.0
            | SVSI_FOCUSED.0
            | SVSI_SELECTIONMARK.0) as u32;
        confirm_explorer_selection(
            Duration::from_secs(4),
            Duration::from_millis(800),
            Duration::from_millis(100),
            || {
                if is_cancelled() {
                    return ExplorerSelectionTick::Cancelled;
                }
                match find_folder_view(parent_pidl) {
                    Some((sv, fv)) if unsafe { fv.ItemCount(SVGIO_ALLVIEW) }.unwrap_or(0) > 0 => {
                        if is_item_selected(&fv, parent_pidl, item_pidl) {
                            ExplorerSelectionTick::Selected
                        } else {
                            let _ = unsafe { sv.SelectItem(child_pidl, select_flags) };
                            ExplorerSelectionTick::Reselected
                        }
                    }
                    _ => ExplorerSelectionTick::NotReady,
                }
            },
            std::thread::sleep,
        );
    }

    let path = HSTRING::from(shell);
    if let Err(error) = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.ok() {
        on_opened(Err(std::io::Error::other(error.to_string())));
        return;
    }
    let _com = ComGuard;

    let item_pidl = PidlGuard(unsafe { ILCreateFromPathW(&path) });
    if item_pidl.0.is_null() {
        on_opened(Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "could not create shell item ID list for path",
        )));
        return;
    }

    let parent_pidl = reveal_parent_dir(shell)
        .map(|parent| {
            let parent_path = HSTRING::from(parent.as_os_str());
            PidlGuard(unsafe { ILCreateFromPathW(&parent_path) })
        })
        .filter(|guard| !guard.0.is_null());

    if let Some(parent_pidl) = parent_pidl {
        let child_pidl = unsafe { ILFindLastID(item_pidl.0) } as *const ITEMIDLIST;
        let open_result =
            unsafe { SHOpenFolderAndSelectItems(parent_pidl.0, Some(&[child_pidl]), 0) }
                .map_err(|error| std::io::Error::other(error.to_string()));
        let opened = open_result.is_ok();
        on_opened(open_result);
        if opened {
            ensure_explorer_selection(parent_pidl.0, child_pidl, item_pidl.0, &is_cancelled);
        }
    } else {
        let open_result = unsafe { SHOpenFolderAndSelectItems(item_pidl.0, None, 0) }
            .map_err(|error| std::io::Error::other(error.to_string()));
        on_opened(open_result);
    }
}

#[cfg(windows)]
async fn reveal_in_explorer(shell: String, select: String) -> std::io::Result<()> {
    use std::sync::atomic::Ordering;
    let generation = REVEAL_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("ftpeach-reveal-explorer".into())
        .spawn(move || {
            let mut tx = Some(tx);
            reveal_in_explorer_shell(
                &shell,
                |result| {
                    let final_result = result.or_else(|_| {
                        std::process::Command::new("explorer.exe")
                            .arg(&select)
                            .spawn()
                            .map(|_| ())
                    });
                    if let Some(tx) = tx.take() {
                        let _ = tx.send(final_result);
                    }
                },
                || REVEAL_GENERATION.load(Ordering::SeqCst) != generation,
            );
        })?;
    rx.await
        .map_err(|_| std::io::Error::other("Explorer reveal thread terminated unexpectedly"))?
}
/// The path to open, and Explorer's argument to select it. Explorer and the
/// programs it starts do not all take a verbatim path.
fn shell_targets(canonical: &Path) -> (String, String) {
    let shell = crate::local_fs::local_open::shell_path(canonical);
    let select = format!("/select,{shell}");
    (shell, select)
}

/// Classifies a selected path; launch commands recheck it after authorization.
#[tauri::command]
pub async fn fs_is_executable(
    approved_paths: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
    local_path: String,
) -> CommandResult<bool> {
    let approvals = approved_paths.inner().clone();
    tokio::task::spawn_blocking(move || {
        let canonical = approvals.validate(
            Path::new(&local_path),
            crate::local_fs::local_open::OpenKind::Reveal,
        )?;
        Ok(crate::local_fs::local_open::is_executable(&canonical))
    })
    .await
    .map_err(|error| CommandError::new(ErrorCode::Internal, error.to_string()))?
}

async fn open_validated_path<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    approved_paths: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
    local_path: String,
    kind: crate::local_fs::local_open::OpenKind,
) -> CommandResult<()> {
    let canonical = approved_paths.validate(Path::new(&local_path), kind)?;
    let (shell, select) = shell_targets(&canonical);
    #[cfg(feature = "smoke-test")]
    if crate::runtime::e2e_browser::hold_back_opening(&shell) {
        return Ok(());
    }
    if kind == crate::local_fs::local_open::OpenKind::Reveal {
        #[cfg(target_os = "linux")]
        if crate::app_config::is_flatpak() {
            let target = canonical.clone();
            return tokio::task::spawn_blocking(move || {
                crate::local_fs::open_with_applications::linux::reveal_via_portal(&target)
            })
            .await
            .map_err(|error| CommandError::new(ErrorCode::Internal, error.to_string()))?
            .map_err(|error| CommandError::from_anyhow(&error));
        }
        #[cfg(windows)]
        let result = reveal_in_explorer(shell, select).await;
        #[cfg(not(windows))]
        let result = {
            use tauri_plugin_opener::OpenerExt;
            let _ = select;
            let result = app.opener().reveal_item_in_dir(&canonical);
            #[cfg(target_os = "linux")]
            let result = result.or_else(|_| {
                let parent = canonical.parent().unwrap_or(&canonical);
                app.opener()
                    .open_path(parent.to_string_lossy().into_owned(), None::<String>)
            });
            result
        };
        return Ok(result.map_err(anyhow::Error::from)?);
    }
    #[cfg(target_os = "linux")]
    if crate::app_config::is_flatpak() {
        let target = canonical.clone();
        return tokio::task::spawn_blocking(move || {
            crate::local_fs::open_with_applications::linux::open_via_portal(&target, false)
        })
        .await
        .map_err(|error| CommandError::new(ErrorCode::Internal, error.to_string()))?
        .map_err(|error| CommandError::from_anyhow(&error));
    }
    use tauri_plugin_opener::OpenerExt;
    Ok(app
        .opener()
        .open_path(shell, None::<String>)
        .map_err(anyhow::Error::from)?)
}

macro_rules! open_command {
    ($name:ident, $operation:ident, $kind:expr_2021) => {
        #[tauri::command]
        pub async fn $name<R: tauri::Runtime>(
            app: tauri::AppHandle<R>,
            window: tauri::WebviewWindow<R>,
            authorization: tauri::State<'_, crate::security::sensitive::AuthorizationState>,
            approved_paths: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
            authorization_token: String,
            local_path: String,
        ) -> CommandResult<()> {
            approved_paths.preflight(Path::new(&local_path))?;
            crate::security::sensitive::consume(
                &window,
                &authorization,
                &authorization_token,
                crate::security::sensitive::SensitiveOperation::$operation,
                &local_path,
            )?;
            open_validated_path(app, approved_paths, local_path, $kind).await
        }
    };
}

open_command!(
    fs_reveal_path,
    FsRevealPath,
    crate::local_fs::local_open::OpenKind::Reveal
);
open_command!(
    fs_open_document,
    FsOpenDocument,
    crate::local_fs::local_open::OpenKind::Document
);
open_command!(
    fs_execute_path,
    FsExecutePath,
    crate::local_fs::local_open::OpenKind::Execute
);

#[cfg(test)]
mod grant_tests {
    use super::*;
    use tauri::Manager;

    /// A file and a mock main window whose state holds no grant at all.
    fn ungranted() -> (
        tauri::App<tauri::test::MockRuntime>,
        tauri::WebviewWindow<tauri::test::MockRuntime>,
        String,
    ) {
        let app = tauri::test::mock_app();
        app.manage(crate::security::sensitive::AuthorizationState::default());
        app.manage(crate::local_fs::local_open::ApprovedLocalPaths::default());
        app.manage(StartupPrefetch::default());
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let file = std::env::temp_dir().join(format!("ftpeach-grant-{}.txt", uuid::Uuid::new_v4()));
        std::fs::write(&file, b"keep").unwrap();
        (app, window, file.to_string_lossy().into_owned())
    }

    #[tokio::test]
    async fn a_listed_file_can_be_opened_and_one_made_after_cannot() {
        let (app, _window, stray) = ungranted();
        std::fs::remove_file(stray).unwrap();
        let folder = std::env::temp_dir().join(format!("ftpeach-listed-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&folder).unwrap();
        let file = folder.join("shown.txt");
        std::fs::write(&file, b"x").unwrap();
        let listed = fs_list(
            app.state(),
            app.state(),
            Some(folder.to_string_lossy().into_owned()),
            None,
        )
        .await
        .unwrap();
        assert_eq!(listed.entries.len(), 1);
        let approved = app.state::<crate::local_fs::local_open::ApprovedLocalPaths>();
        let open = crate::local_fs::local_open::OpenKind::Document;
        assert!(approved.validate(&file, open).is_ok());
        assert!(
            !fs_is_executable(app.state(), file.to_string_lossy().into_owned())
                .await
                .unwrap()
        );
        let later = folder.join("later.txt");
        std::fs::write(&later, b"x").unwrap();
        assert_eq!(
            fs_is_executable(app.state(), later.to_string_lossy().into_owned())
                .await
                .unwrap_err()
                .code,
            ErrorCode::PermissionDenied
        );
        assert_eq!(
            approved.validate(&later, open).unwrap_err().code,
            ErrorCode::PermissionDenied
        );
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[tokio::test]
    async fn prefetched_fs_list_approves_paths_for_scope_and_is_consume_once() {
        let (app, _window, stray) = ungranted();
        std::fs::remove_file(stray).unwrap();
        let folder =
            std::env::temp_dir().join(format!("ftpeach-prefetched-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&folder).unwrap();
        let file = folder.join("warm.txt");
        std::fs::write(&file, b"warm").unwrap();

        let store_dir =
            std::env::temp_dir().join(format!("ftpeach-prefetch-store-{}", uuid::Uuid::new_v4()));
        let store = crate::store::Store::new_at(store_dir.clone());
        store
            .set_tabs(serde_json::json!({
                "activeTabId": "t1",
                "tabs": [{
                    "id": "t1",
                    "panes": {
                        "a": { "kind": "local", "path": folder.to_string_lossy() },
                        "b": { "kind": "remote", "path": "/" }
                    }
                }]
            }))
            .await
            .unwrap();

        let approved = app
            .state::<crate::local_fs::local_open::ApprovedLocalPaths>()
            .inner()
            .clone();
        app.state::<StartupPrefetch>()
            .start(store, approved.clone(), crate::store::JsonMap::new());

        let listed = fs_list(
            app.state(),
            app.state(),
            Some(folder.to_string_lossy().into_owned()),
            Some("tab-1:a:1".into()),
        )
        .await
        .unwrap();
        assert_eq!(listed.entries.len(), 1);
        assert_eq!(listed.entries[0].name, "warm.txt");
        // Listed file must be approved in ApprovedLocalPaths under the requested scope.
        assert!(
            approved
                .validate(&file, crate::local_fs::local_open::OpenKind::Document)
                .is_ok()
        );

        // Creating a second file and listing again must see it (prefetch was consume-once).
        let added = folder.join("fresh.txt");
        std::fs::write(&added, b"fresh").unwrap();
        let listed_again = fs_list(
            app.state(),
            app.state(),
            Some(folder.to_string_lossy().into_owned()),
            Some("tab-1:a:2".into()),
        )
        .await
        .unwrap();
        assert_eq!(listed_again.entries.len(), 2);

        let _ = std::fs::remove_dir_all(folder);
        let _ = std::fs::remove_dir_all(store_dir);
    }

    #[tokio::test]
    async fn fs_mutation_commands_invalidate_startup_prefetch() {
        let (app, _window, stray) = ungranted();
        std::fs::remove_file(stray).unwrap();
        let root = std::env::temp_dir().join(format!("ftpeach-fs-mut-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();

        let sub = root.join("sub");
        fs_mkdir(app.state(), app.state(), sub.to_string_lossy().into_owned())
            .await
            .unwrap();
        assert!(sub.is_dir());

        let created = root.join("a.txt");
        fs_create_file(
            app.state(),
            app.state(),
            created.to_string_lossy().into_owned(),
        )
        .await
        .unwrap();
        assert!(created.is_file());

        let copied = root.join("b.txt");
        fs_copy_file(
            app.state(),
            app.state(),
            created.to_string_lossy().into_owned(),
            copied.to_string_lossy().into_owned(),
            Some(false),
        )
        .await
        .unwrap();
        assert!(copied.is_file());

        let renamed = root.join("c.txt");
        fs_rename(
            app.state(),
            app.state(),
            copied.to_string_lossy().into_owned(),
            renamed.to_string_lossy().into_owned(),
            Some(false),
        )
        .await
        .unwrap();
        assert!(renamed.is_file());

        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn a_delete_without_its_grant_is_refused_and_the_file_stays() {
        let (app, window, file) = ungranted();
        let error = fs_delete(
            window,
            app.state(),
            app.state(),
            "no grant".into(),
            file.clone(),
            true,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::PermissionDenied);
        assert!(Path::new(&file).exists());
        std::fs::remove_file(file).unwrap();
    }

    #[tokio::test]
    async fn opening_a_file_without_its_grant_is_refused() {
        let (app, window, file) = ungranted();
        let error = fs_open_document(
            app.handle().clone(),
            window,
            app.state(),
            app.state(),
            "no grant".into(),
            file.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::PermissionDenied);
        std::fs::remove_file(file).unwrap();
    }
}

#[cfg(all(test, target_os = "linux"))]
mod reveal_tests;

#[cfg(test)]
mod drag_move_tests {
    use super::*;

    #[cfg(windows)]
    #[tokio::test]
    async fn case_only_rename_keeps_contents_and_respects_other_owners() {
        let dir = std::env::temp_dir().join(format!("ftpeach-case-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let source = dir.join("a.txt");
        let target = dir.join("A.txt");
        std::fs::write(&source, b"keep").unwrap();
        let source = source.to_string_lossy().into_owned();
        let target = target.to_string_lossy().into_owned();
        let lease = crate::local_fs::target_reservation::Reservation::acquire(&source).unwrap();
        assert!(matches!(
            fs_rename_checked(source.clone(), target.clone(), None).await,
            Err(error) if error.code == crate::ipc::ErrorCode::Busy
        ));
        drop(lease);
        assert!(matches!(
            fs_rename_checked(source, target.clone(), None).await,
            Ok(())
        ));
        assert_eq!(std::fs::read(&target).unwrap(), b"keep");
        assert_eq!(
            std::fs::read_dir(&dir)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .file_name(),
            "A.txt"
        );
        std::fs::remove_file(target).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[tokio::test]
    async fn move_without_overwrite_preserves_both_files_and_then_moves_to_free_target() {
        let dir = std::env::temp_dir().join(format!("ftpeach-drag-move-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let source = dir.join("source.txt");
        let target = dir.join("target.txt");
        std::fs::write(&source, b"source").unwrap();
        std::fs::write(&target, b"external").unwrap();
        let result = fs_rename_checked(
            source.to_string_lossy().into(),
            target.to_string_lossy().into(),
            Some(false),
        )
        .await;
        assert!(result.is_err());
        assert_eq!(std::fs::read(&source).unwrap(), b"source");
        assert_eq!(std::fs::read(&target).unwrap(), b"external");
        std::fs::remove_file(&target).unwrap();
        let result = fs_rename_checked(
            source.to_string_lossy().into(),
            target.to_string_lossy().into(),
            Some(false),
        )
        .await;
        assert!(result.is_ok());
        assert!(!source.exists());
        assert_eq!(std::fs::read(&target).unwrap(), b"source");
        std::fs::remove_file(&target).unwrap();
        std::fs::remove_dir(&dir).unwrap();
    }
    #[tokio::test]
    #[ignore = "requires an explicitly configured writable second volume"]
    async fn cross_volume_disk_move() {
        let destination_root =
            std::env::var_os("FTPEACH_MOVE_TEST_VOLUME").expect("Set a second volume path");
        let id = uuid::Uuid::new_v4().to_string();
        let source_dir = std::env::temp_dir().join(format!("ftpeach-move-source-{id}"));
        let target_dir = PathBuf::from(destination_root).join(format!("ftpeach-move-target-{id}"));
        std::fs::create_dir(&source_dir).unwrap();
        std::fs::create_dir(&target_dir).unwrap();
        let probe = source_dir.join("volume-probe");
        std::fs::write(&probe, b"probe").unwrap();
        let error = std::fs::rename(&probe, target_dir.join("volume-probe"))
            .expect_err("the fixture must use two genuinely different volumes");
        assert!(crate::local_fs::verified_move::is_cross_volume_io(&error));
        std::fs::remove_file(probe).unwrap();
        for overwrite in [false, true] {
            let source = source_dir.join("file.bin");
            let target = target_dir.join("file.bin");
            let data = vec![73; 3 * 1024 * 1024 + 19];
            std::fs::write(&source, &data).unwrap();
            if overwrite {
                std::fs::write(&target, b"old").unwrap();
                let refused = fs_rename_checked(
                    source.to_string_lossy().into(),
                    target.to_string_lossy().into(),
                    None,
                )
                .await;
                assert!(refused.is_err());
                assert_eq!(std::fs::read(&source).unwrap(), data);
                assert_eq!(std::fs::read(&target).unwrap(), b"old");
            }
            let result = fs_rename_checked(
                source.to_string_lossy().into(),
                target.to_string_lossy().into(),
                Some(overwrite),
            )
            .await;
            assert!(result.is_ok(), "{result:?}");
            assert!(!source.exists());
            assert_eq!(std::fs::read(&target).unwrap(), data);
            assert_eq!(std::fs::read_dir(&target_dir).unwrap().count(), 1);
            std::fs::remove_file(target).unwrap();
        }
        std::fs::remove_dir(source_dir).unwrap();
        std::fs::remove_dir(target_dir).unwrap();
    }
}
