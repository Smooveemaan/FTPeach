use crate::ipc::{CommandError, CommandResult, ErrorCode};
use crate::runtime::updater::{self, UpdaterState, UpdaterStatus};
use tauri::{AppHandle, Manager, State};

/// What the updater last reported. The startup check begins with the
/// process, so it has often said something before the UI subscribed.
#[tauri::command]
pub fn updater_status(state: State<'_, UpdaterState>) -> Option<UpdaterStatus> {
    state.status()
}

#[tauri::command]
pub async fn updater_check(app: AppHandle) -> CommandResult<()> {
    if updater::is_store_managed() {
        return Ok(());
    }
    if !updater::updates_enabled() {
        updater::report_unavailable(&app);
        return Err(CommandError::new(
            ErrorCode::Internal,
            "Updater unavailable in development",
        ));
    }
    Ok(updater::check(&app).await?)
}

#[tauri::command]
pub async fn updater_download(app: AppHandle) -> CommandResult<()> {
    if updater::is_store_managed() {
        return Ok(());
    }
    Ok(updater::download(&app).await?)
}

fn unsynced_edits_requiring_consent<R: tauri::Runtime>(
    app: &AppHandle<R>,
    preserve_edits: Option<bool>,
) -> Option<usize> {
    if preserve_edits == Some(true) {
        return None;
    }
    let count = app
        .state::<crate::local_fs::open_with::OpenWithWatchers>()
        .unsynced_count();
    (count > 0).then_some(count)
}

/// Shuts FTPeach down and hands over to the installer. Re-checks unsynced
/// external-editor edits first, matching `app_quit`. It answers only when
/// there is no verified download to install or when edits still need consent.
#[tauri::command]
pub async fn updater_install(app: AppHandle, preserve_edits: Option<bool>) -> CommandResult<()> {
    if updater::is_store_managed() {
        return Ok(());
    }
    if let Some(count) = unsynced_edits_requiring_consent(&app, preserve_edits) {
        crate::runtime::tray::ask_to_install_update(&app, count);
        return Ok(());
    }
    Ok(updater::install_now(&app).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_fs::open_with::OpenWithWatchers;

    #[test]
    fn updater_install_requires_consent_when_unsynced_edits_exist() {
        let dir = std::env::temp_dir().join(format!("ftpeach-upd-edits-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("notes.txt");
        std::fs::write(&file, b"before").unwrap();

        let app = tauri::test::mock_app();
        app.manage(OpenWithWatchers::new(dir.clone()));
        assert_eq!(unsynced_edits_requiring_consent(app.handle(), None), None);

        app.state::<OpenWithWatchers>().register(
            "conn-1",
            std::fs::canonicalize(&file).unwrap(),
            "/notes.txt".into(),
        );
        std::fs::write(&file, b"edited locally").unwrap();

        assert_eq!(
            unsynced_edits_requiring_consent(app.handle(), None),
            Some(1)
        );
        assert_eq!(
            unsynced_edits_requiring_consent(app.handle(), Some(false)),
            Some(1)
        );
        assert_eq!(
            unsynced_edits_requiring_consent(app.handle(), Some(true)),
            None
        );

        app.state::<OpenWithWatchers>().stop_all();
        let _ = std::fs::remove_dir_all(dir);
    }
}
