use crate::local_fs::{portable, roots};
use crate::runtime::file_dialog::{dialog_builder, picked};
use std::path::{Path, PathBuf};
use tauri::AppHandle;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectedSshKey {
    path: String,
    is_rsa: bool,
}

fn prefix_identifies_rsa_private_key(prefix: &str) -> bool {
    prefix.contains("BEGIN RSA PRIVATE KEY")
        || prefix.lines().next().is_some_and(|line| {
            line.starts_with("PuTTY-User-Key-File-") && line.contains("ssh-rsa")
        })
}

fn is_rsa_private_key(path: &std::path::Path) -> bool {
    use russh::keys::ssh_key::{Algorithm, PrivateKey};
    use std::io::Read;

    if let Ok(key) = PrivateKey::read_openssh_file(path) {
        return matches!(key.algorithm(), Algorithm::Rsa { .. });
    }

    // OpenSSH's parser does not handle legacy PKCS#1 PEM. PuTTY files expose
    // the algorithm in their first line, so a small bounded prefix is enough.
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    let mut prefix = String::new();
    let _ = file.take(4096).read_to_string(&mut prefix);
    prefix_identifies_rsa_private_key(&prefix)
}

#[tauri::command]
pub async fn dialog_select_local_dir(
    app: AppHandle,
    approved: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
) -> Result<Option<String>, crate::ipc::CommandError> {
    let selected = picked(|tx| {
        dialog_builder(&app).pick_folder(move |path| {
            let _ = tx.send(path);
        })
    })
    .await;
    if let Some(path) = selected.as_deref() {
        approved.approve_from_dialog(std::path::Path::new(path));
    }
    Ok(selected)
}

#[tauri::command]
pub async fn dialog_select_key_file(
    app: AppHandle,
    approved: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
) -> Result<Option<SelectedSshKey>, crate::ipc::CommandError> {
    let selected = picked(|tx| {
        let mut builder = dialog_builder(&app);
        if let Some(dir) = key_file_start_dir(portable::root(), roots::home().as_deref()) {
            builder = builder.set_directory(dir);
        }
        builder
            .add_filter("All files", &["*"])
            .add_filter("SSH keys", &["pem", "ppk", "key"])
            .pick_file(move |path| {
                let _ = tx.send(path);
            })
    })
    .await;
    Ok(selected.map(|path| {
        approved.approve_from_dialog(std::path::Path::new(&path));
        SelectedSshKey {
            is_rsa: is_rsa_private_key(std::path::Path::new(&path)),
            path: portable::stored_path(&path, portable::root()),
        }
    }))
}

/// Folders a portable copy ships for keys and certificates, so they travel
/// with it and are stored as paths relative to it.
const PORTABLE_KEYS: &str = "keys";
const PORTABLE_CERTIFICATES: &str = "certificates";

/// Prefers a portable copy's `keys/` folder when it exists, otherwise falls
/// back to the user's `~/.ssh` folder so standard SSH keys are one click away.
fn key_file_start_dir(portable_root: Option<&Path>, home: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = portable_root.map(|root| root.join(PORTABLE_KEYS))
        && dir.is_dir()
    {
        return Some(dir);
    }
    home.map(|dir| dir.join(".ssh")).filter(|dir| dir.is_dir())
}

/// Opens the picker in that folder of a portable copy, when it is there.
fn in_portable_folder<R: tauri::Runtime>(
    dialog: tauri_plugin_dialog::FileDialogBuilder<R>,
    folder: &str,
) -> tauri_plugin_dialog::FileDialogBuilder<R> {
    match portable::root().map(|root| root.join(folder)) {
        Some(dir) if dir.is_dir() => dialog.set_directory(dir),
        _ => dialog,
    }
}

#[tauri::command]
pub async fn dialog_select_ca_cert_file(
    app: AppHandle,
    approved: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
) -> Result<Option<String>, crate::ipc::CommandError> {
    let selected = picked(|tx| {
        in_portable_folder(dialog_builder(&app), PORTABLE_CERTIFICATES)
            .add_filter("Certificates", &["pem", "crt", "cer"])
            .add_filter("All files", &["*"])
            .pick_file(move |path| {
                let _ = tx.send(path);
            })
    })
    .await;
    if let Some(path) = selected.as_deref() {
        approved.approve_from_dialog(std::path::Path::new(path));
    }
    Ok(selected.map(|path| portable::stored_path(&path, portable::root())))
}

/// A program picked here is the user's choice, so Open with may use it
/// without asking again; one typed into settings is confirmed on first use.
#[tauri::command]
pub async fn dialog_select_application(
    app: AppHandle,
    approved: tauri::State<'_, crate::local_fs::local_open::ApprovedLocalPaths>,
    store: tauri::State<'_, crate::store::Store>,
) -> Result<Option<String>, crate::ipc::CommandError> {
    if crate::app_config::is_flatpak() {
        return Ok(None);
    }
    let selected = picked(|tx| {
        let mut builder = dialog_builder(&app);
        #[cfg(target_os = "macos")]
        {
            builder = builder
                .set_directory("/Applications")
                .add_filter("Applications", &["app"])
                .add_filter("All files", &["*"]);
        }
        #[cfg(windows)]
        {
            builder = builder
                .add_filter("Applications", &["exe", "com", "bat", "cmd"])
                .add_filter("All files", &["*"]);
        }
        #[cfg(all(not(windows), not(target_os = "macos")))]
        {
            builder = builder
                .add_filter("Applications", &["desktop", "appimage", "sh"])
                .add_filter("All files", &["*"]);
        }
        builder.pick_file(move |path| {
            let _ = tx.send(path);
        })
    })
    .await;
    if let Some(path) = selected.as_deref() {
        approved.approve_from_dialog(std::path::Path::new(path));
        if let Ok(program) = approved.canonical_application(std::path::Path::new(path))
            && let Err(error) = store.trust_application(&program).await
        {
            log::warn!("Could not remember the selected Open with program: {error:#}");
        }
    }
    Ok(selected)
}

#[cfg(test)]
mod tests {
    use super::{key_file_start_dir, prefix_identifies_rsa_private_key};

    #[test]
    fn recognizes_legacy_pem_and_putty_rsa_keys() {
        assert!(prefix_identifies_rsa_private_key(
            "-----BEGIN RSA PRIVATE KEY-----\n..."
        ));
        assert!(prefix_identifies_rsa_private_key(
            "PuTTY-User-Key-File-3: ssh-rsa\nEncryption: none"
        ));
    }

    #[test]
    fn does_not_label_ed25519_as_rsa() {
        assert!(!prefix_identifies_rsa_private_key(
            "PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none"
        ));
        assert!(!prefix_identifies_rsa_private_key(
            "-----BEGIN OPENSSH PRIVATE KEY-----\n..."
        ));
    }

    #[test]
    fn key_picker_prefers_portable_keys_then_home_ssh() {
        let root = std::env::temp_dir().join(format!("ftpeach-key-dir-{}", uuid::Uuid::new_v4()));
        let portable = root.join("portable");
        let home = root.join("home");
        std::fs::create_dir_all(home.join(".ssh")).unwrap();

        assert_eq!(
            key_file_start_dir(Some(&portable), Some(&home)),
            Some(home.join(".ssh"))
        );

        std::fs::create_dir_all(portable.join("keys")).unwrap();
        assert_eq!(
            key_file_start_dir(Some(&portable), Some(&home)),
            Some(portable.join("keys"))
        );
        assert_eq!(key_file_start_dir(None, Some(&root)), None);

        std::fs::remove_dir_all(root).unwrap();
    }
}
