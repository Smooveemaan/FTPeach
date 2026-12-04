//! The native file dialogs: the Save dialog, for the commands that write a
//! file the user names, and the pickers that let the user choose one.
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

/// Only one native file/folder dialog may be open at a time so rapid clicks
/// never stack duplicate OS pickers.
static NATIVE_DIALOG_OPEN: AtomicBool = AtomicBool::new(false);

struct NativeDialogGuard;

impl NativeDialogGuard {
    fn try_acquire() -> Option<Self> {
        NATIVE_DIALOG_OPEN
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self)
    }
}

impl Drop for NativeDialogGuard {
    fn drop(&mut self) {
        NATIVE_DIALOG_OPEN.store(false, Ordering::Release);
    }
}

/// Builds a native file dialog owned by the main window when it exists, so the
/// OS keeps the picker modal above FTPeach instead of letting clicks behind it
/// bury the dialog.
pub(crate) fn dialog_builder(
    app: &AppHandle,
) -> tauri_plugin_dialog::FileDialogBuilder<tauri::Wry> {
    let builder = app.dialog().file();
    if let Some(window) = app.get_webview_window("main") {
        builder.set_parent(&window)
    } else {
        builder
    }
}

/// Asks where to save a file, offering `file_name`; `None` when the user
/// cancels or another native picker is already open. The desktop tests answer
/// for the user: a test build saves into the folder they name, since nothing
/// can drive the native dialog.
pub(crate) async fn save_path(
    app: &AppHandle,
    title: &str,
    file_name: String,
    filter: (&str, &[&str]),
) -> Option<String> {
    #[cfg(feature = "smoke-test")]
    if let Some(folder) = super::e2e_browser::save_folder() {
        return Some(folder.join(file_name).to_string_lossy().into_owned());
    }
    let _guard = NativeDialogGuard::try_acquire()?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog_builder(app)
        .set_title(title)
        .set_file_name(file_name)
        .add_filter(filter.0, filter.1)
        .save_file(move |path| {
            let _ = tx.send(path);
        });
    rx.await.ok().flatten().map(|path| path.to_string())
}

pub(crate) type Picked = tokio::sync::oneshot::Sender<Option<tauri_plugin_dialog::FilePath>>;

/// The path the user picks in the dialog `show` opens, `None` if cancelled or
/// if another native picker is already open.
pub(crate) async fn picked(show: impl FnOnce(Picked)) -> Option<String> {
    // The desktop tests answer for the user, since nothing can drive the native dialog.
    #[cfg(feature = "smoke-test")]
    if let Some(answer) = super::e2e_browser::picked_path() {
        return answer;
    }
    let _guard = NativeDialogGuard::try_acquire()?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    show(tx);
    rx.await.ok().flatten().map(|p| p.to_string())
}

#[cfg(test)]
mod tests {
    use super::picked;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn concurrent_picked_opens_only_one_dialog_and_releases_on_finish() {
        let opens = Arc::new(AtomicUsize::new(0));
        let (hold_tx, hold_rx) = tokio::sync::oneshot::channel::<()>();
        let (opened_tx, opened_rx) = tokio::sync::oneshot::channel::<()>();

        let opens_first = Arc::clone(&opens);
        let first = tokio::spawn(async move {
            picked(move |tx| {
                opens_first.fetch_add(1, Ordering::SeqCst);
                let _ = opened_tx.send(());
                tokio::spawn(async move {
                    let _ = hold_rx.await;
                    let _ = tx.send(Some(tauri_plugin_dialog::FilePath::Path(PathBuf::from(
                        "/chosen",
                    ))));
                });
            })
            .await
        });

        opened_rx.await.unwrap();

        let opens_second = Arc::clone(&opens);
        let second = picked(move |tx| {
            opens_second.fetch_add(1, Ordering::SeqCst);
            let _ = tx.send(None);
        })
        .await;
        assert_eq!(second, None);
        assert_eq!(opens.load(Ordering::SeqCst), 1);

        let _ = hold_tx.send(());
        assert_eq!(first.await.unwrap().as_deref(), Some("/chosen"));

        let opens_third = Arc::clone(&opens);
        let third = picked(move |tx| {
            opens_third.fetch_add(1, Ordering::SeqCst);
            let _ = tx.send(Some(tauri_plugin_dialog::FilePath::Path(PathBuf::from(
                "/next",
            ))));
        })
        .await;
        assert_eq!(third.as_deref(), Some("/next"));
        assert_eq!(opens.load(Ordering::SeqCst), 2);
    }
}
