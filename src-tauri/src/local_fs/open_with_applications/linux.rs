use super::ApplicationCandidate;
use gio_unix::DesktopAppInfo;
use gtk::{gio, prelude::*};
use std::path::{Path, PathBuf};

/// Lists desktop applications for the name's MIME type, with the default first.
pub fn query_applications(file_name: &str) -> Vec<ApplicationCandidate> {
    if crate::app_config::is_flatpak() {
        // Host desktop entries cannot be launched directly from inside Flatpak;
        // opening goes through org.freedesktop.portal.OpenURI instead.
        return Vec::new();
    }
    let (content_type, _) = gio::content_type_guess(Some(file_name), None);
    let default = gio::AppInfo::default_for_type(&content_type, false);
    let mut apps = gio::AppInfo::all_for_type(&content_type);
    if let Some(default) = &default {
        apps.insert(0, default.clone());
    }
    let mut result = Vec::<ApplicationCandidate>::new();
    for app in apps {
        let Some(desktop) = app.downcast_ref::<DesktopAppInfo>() else {
            continue;
        };
        let Some(path) = desktop.filename() else {
            continue;
        };
        let path = path.to_string_lossy().into_owned();
        if !app.should_show() || result.iter().any(|candidate| candidate.path == path) {
            continue;
        }
        result.push(ApplicationCandidate {
            name: app.display_name().into(),
            path,
            is_default: default.as_ref().is_some_and(|default| app.equal(default)),
        });
    }
    result.sort_by_key(|app| (!app.is_default, app.name.to_lowercase()));
    result
}

/// Launches a validated desktop entry using GIO's Exec field expansion.
pub fn launch(application: &Path, file: &Path) -> anyhow::Result<()> {
    let app = DesktopAppInfo::from_filename(application)
        .ok_or_else(|| anyhow::anyhow!("The desktop application is unavailable"))?;
    app.launch(&[gio::File::for_path(file)], None::<&gio::AppLaunchContext>)?;
    Ok(())
}

fn launch_chosen(
    app: &gio::AppInfo,
    file: &Path,
    context: Option<&gio::AppLaunchContext>,
) -> anyhow::Result<PathBuf> {
    let desktop = app
        .downcast_ref::<DesktopAppInfo>()
        .and_then(|app| app.filename())
        .ok_or_else(|| anyhow::anyhow!("The desktop application is unavailable"))?;
    let application =
        super::super::local_open::ApprovedLocalPaths::default().canonical_application(&desktop)?;
    let app = DesktopAppInfo::from_filename(&application)
        .ok_or_else(|| anyhow::anyhow!("The desktop application is unavailable"))?;
    app.launch(&[gio::File::for_path(file)], context)?;
    Ok(application)
}

/// Opens `path` via `org.freedesktop.portal.OpenURI` (`OpenFile`), requesting
/// the system application chooser when `ask` is true.
pub fn open_via_portal(path: &Path, ask: bool) -> anyhow::Result<()> {
    use std::collections::HashMap;
    use std::os::unix::fs::OpenOptionsExt;
    use zbus::zvariant::{Fd, Value};

    // xdg-desktop-portal grants write access to sandboxed editors only when
    // the caller holds an O_RDWR descriptor; fall back to read-only otherwise.
    let (file, writable) = match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
    {
        Ok(file) => (file, true),
        Err(_) => (
            std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(path)?,
            false,
        ),
    };
    let connection = zbus::blocking::Connection::session()?;
    let options = HashMap::from([
        ("ask", Value::from(ask)),
        ("writable", Value::from(writable)),
    ]);
    connection.call_method(
        Some("org.freedesktop.portal.Desktop"),
        "/org/freedesktop/portal/desktop",
        Some("org.freedesktop.portal.OpenURI"),
        "OpenFile",
        &("", Fd::from(&file), options),
    )?;
    Ok(())
}

/// Reveals `path` in the host file manager via `org.freedesktop.portal.OpenURI`
/// (`OpenDirectory`), which selects the item inside its parent folder.
pub fn reveal_via_portal(path: &Path) -> anyhow::Result<()> {
    use std::collections::HashMap;
    use std::os::unix::fs::OpenOptionsExt;
    use zbus::zvariant::{Fd, Value};

    // xdg-desktop-portal rejects O_PATH descriptors; O_RDONLY works for both files and directories.
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)?;
    let connection = zbus::blocking::Connection::session()?;
    let options: HashMap<&str, Value<'_>> = HashMap::new();
    connection.call_method(
        Some("org.freedesktop.portal.Desktop"),
        "/org/freedesktop/portal/desktop",
        Some("org.freedesktop.portal.OpenURI"),
        "OpenDirectory",
        &("", Fd::from(&file), options),
    )?;
    Ok(())
}

/// Opens a modal system chooser without changing the default application.
pub async fn choose<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    path: &Path,
) -> anyhow::Result<Option<PathBuf>> {
    if crate::app_config::is_flatpak() {
        let target = path.to_path_buf();
        tokio::task::spawn_blocking(move || open_via_portal(&target, true)).await??;
        return Ok(None);
    }
    let owner = window.clone();
    let path = path.to_path_buf();
    let (tx, rx) = tokio::sync::oneshot::channel();
    window.run_on_main_thread(move || {
        let parent = match owner.gtk_window() {
            Ok(parent) => parent,
            Err(error) => {
                let _ = tx.send(Err(error.into()));
                return;
            }
        };
        let file = gio::File::for_path(&path);
        let dialog = gtk::AppChooserDialog::new(
            Some(&parent),
            gtk::DialogFlags::MODAL | gtk::DialogFlags::DESTROY_WITH_PARENT,
            &file,
        );
        let tx = std::cell::RefCell::new(Some(tx));
        dialog.connect_response(move |dialog, response| {
            let Some(tx) = tx.borrow_mut().take() else {
                return;
            };
            let result = if response == gtk::ResponseType::Ok {
                dialog
                    .app_info()
                    .ok_or_else(|| anyhow::anyhow!("No application selected"))
                    .and_then(|app| {
                        let context = dialog.display().app_launch_context();
                        launch_chosen(&app, &path, context.as_ref().map(|ctx| ctx.upcast_ref()))
                            .map(Some)
                    })
            } else {
                Ok(None)
            };
            dialog.close();
            let _ = tx.send(result);
        });
        dialog.show();
    })?;
    rx.await?
}

#[cfg(test)]
mod tests;
