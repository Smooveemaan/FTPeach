#[cfg(not(windows))]
mod app_config;
#[cfg(not(feature = "test-utils"))]
mod application;
#[cfg(feature = "test-utils")]
pub mod application;
mod commands;
#[cfg(not(feature = "test-utils"))]
mod domain;
#[cfg(feature = "test-utils")]
pub mod domain;
mod ipc;
mod local_fs;
mod native_drag;
#[cfg(not(feature = "test-utils"))]
mod protocol;
#[cfg(feature = "test-utils")]
pub mod protocol;
mod runtime;
mod security;
#[cfg(not(feature = "test-utils"))]
mod session;
#[cfg(feature = "test-utils")]
pub mod session;
#[cfg(not(feature = "test-utils"))]
mod store;
#[cfg(feature = "test-utils")]
pub mod store;
#[cfg(not(feature = "test-utils"))]
mod terminal;
#[cfg(feature = "test-utils")]
pub mod terminal;
#[cfg(test)]
mod test_inputs;
mod transfer;

// Expose the backends, the store, the pool, the server-to-server relay, and the
// sessions and transfers over them only for protocol integration tests.
#[cfg(all(windows, feature = "test-utils"))]
pub use native_drag::{DragOutFile, manifest as drag_manifest};
#[cfg(feature = "test-utils")]
pub use transfer::{progress, relay, transfer_pool};
// The server matrix asserts failure categories, not message text.
#[cfg(feature = "test-utils")]
pub use ipc::{CommandError, ErrorCode};

use local_fs::local_open::ApprovedLocalPaths;
use runtime::updater::UpdaterState;
use runtime::{sensitive_plugin, shutdown};
use security::auto_lock::AutoLock;
use security::sensitive::AuthorizationState;
use security::{vault, vault_guard};
use session::{ConnectingClients, Sessions};
use store::Store;
use tauri::Manager;

pub fn run() {
    // When relaunched by a portable self-update, wait for the replaced parent
    // process to finish exiting before checking single-instance or opening the
    // shared WebView2 profile.
    #[cfg(windows)]
    runtime::updater::wait_for_replaced_parent();
    rustls::crypto::ring::default_provider()
        .install_default()
        .expect("installing the default rustls CryptoProvider should only run once, at startup");

    let smoke_test = std::env::var_os("FTPEACH_SMOKE_TEST").is_some();
    let builder = tauri::Builder::default().on_page_load(|_webview, _payload| {
        #[cfg(feature = "smoke-test")]
        if std::env::var_os("FTPEACH_SMOKE_TEST").is_some() {
            if let Some((_, result)) = _payload
                .url()
                .query_pairs()
                .find(|(key, _)| key == "ftpeachAclProbe")
            {
                commands::smoke::record_acl_probe(&result);
            } else if let Some((_, result)) = _payload
                .url()
                .query_pairs()
                .find(|(key, _)| key == "ftpeachSmoke")
            {
                commands::smoke::finish(_webview.app_handle(), &result);
            } else if _payload.event() == tauri::webview::PageLoadEvent::Finished
                // Only the main window drives the smoke run. The confirmation
                // window loads the same index.html, and the script would set a
                // second run going there and finish the test from it.
                && _webview.label() == "main"
                && let Err(error) = _webview.eval(include_str!("../assets/smoke_test.js"))
            {
                commands::smoke::finish(_webview.app_handle(), &format!("error: {error}"));
            }
        }
    });
    let builder = if smoke_test {
        // Automated instances use an isolated APPDATA and must not be
        // redirected into an already-running interactive FTPeach process.
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let before_hidden = runtime::tray::is_hidden(app);
            let before = app
                .get_webview_window("main")
                .map(|window| runtime::window_bounds::describe_window_state(&window))
                .unwrap_or_else(|| "window=none".into());
            runtime::tray::restore(app);
            let after_hidden = runtime::tray::is_hidden(app);
            let after = app
                .get_webview_window("main")
                .map(|window| runtime::window_bounds::describe_window_state(&window))
                .unwrap_or_else(|| "window=none".into());
            let msg = format!(
                "single-instance: activated; before=[{before} tray_hidden={before_hidden}]; after=[{after} tray_hidden={after_hidden}]"
            );
            log::info!("{msg}");
            runtime::app_log::record_event("lifecycle", &msg);
        }))
    };
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(
        tauri::plugin::Builder::<tauri::Wry>::new("context-menu")
            .js_init_script_on_all_frames(include_str!("../assets/disable_context_menu.js"))
            .build(),
    );
    let store = open_store();
    protocol::keep_stranded_in(store.data_dir());
    let vault = vault::Vault::new(store.data_dir().to_path_buf());
    builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(sensitive_plugin::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .manage(store)
        .manage(vault.clone())
        .manage(vault_guard::VaultGuard::default())
        .manage(Sessions::default())
        .manage(ConnectingClients::default())
        .manage(terminal::Terminals::default())
        .manage(shutdown::ShutdownCoordinator::default())
        .manage(ApprovedLocalPaths::default())
        .manage(UpdaterState::default())
        // Single-instance callbacks can arrive before setup creates the window.
        .manage(runtime::tray::TrayState::default())
        .manage(runtime::window_scale::InterfaceScale::default())
        .manage(runtime::confirmation_window::AppearanceState::default())
        .manage(AutoLock::default())
        .manage(AuthorizationState::new(vault))
        .manage(commands::app::settings_transfer::StagedImport::default())
        .invoke_handler(tauri::generate_handler![
            commands::fs::fs_list,
            commands::fs::fs_watch_directories,
            commands::fs::fs_cancel_list,
            commands::fs::fs_homedir,
            commands::fs::fs_drives,
            commands::fs::fs_mkdir,
            commands::fs::fs_rename,
            commands::fs::fs_copy_file,
            commands::fs::fs_validate_copy,
            commands::fs::fs_create_file,
            commands::fs::fs_is_dir,
            commands::fs::fs_is_executable,
            commands::dialog::dialog_select_local_dir,
            commands::dialog::dialog_select_key_file,
            commands::dialog::dialog_select_ca_cert_file,
            commands::dialog::dialog_select_application,
            commands::sites::sites_list,
            commands::sites::sites_has_legacy_secret,
            commands::sites::sites_has_plaintext_secret,
            commands::sites::sites_delete,
            commands::sites::sites_save_folder,
            commands::sites::sites_delete_folder,
            commands::sites::sites_apply_layout,
            commands::settings::settings_get,
            commands::settings::settings_set,
            commands::tabs::tabs_get,
            commands::tabs::tabs_set,
            commands::tabs::tabs_clear,
            commands::proxy::proxy_test,
            commands::vault::vault_status,
            commands::vault::vault_setup,
            commands::vault::vault_unlock,
            commands::vault::vault_lock,
            commands::vault::vault_enable_system_unlock,
            commands::vault::vault_unlock_system,
            commands::vault::vault_disable_system_unlock,
            commands::vault::vault_change_password,
            commands::vault::vault_note_activity,
            commands::app::app_version,
            commands::app::clipboard::app_write_clipboard_text,
            commands::app::clipboard::app_read_clipboard_text,
            commands::app::app_quit,
            commands::app::app_state_flushed,
            commands::app::app_double_click_time,
            commands::app::app_system_hour_cycle,
            commands::app::app_system_theme,
            commands::app::app_open_external,
            commands::app::app_set_window_border,
            commands::app::app_show_system_menu,
            commands::app::app_set_drop_allowed,
            commands::app::app_set_interface_scale,
            commands::app::debug_open_devtools,
            commands::app::app_reset_layout,
            commands::log::log_recent,
            commands::log::log_save,
            commands::log::log_export_diagnostics,
            commands::log::log_open_folder,
            commands::notifications::notifications_transfers_complete,
            commands::session::connection::session_connect,
            commands::session::connection::session_cancel_connect,
            commands::session::connection::session_disconnect,
            commands::session::browse::session_list,
            commands::session::browse::session_mkdir,
            commands::session::browse::session_create_file,
            commands::session::browse::session_delete,
            commands::session::browse::session_rename,
            commands::session::browse::session_chmod,
            commands::terminal::terminal_open,
            commands::terminal::terminal_write,
            commands::terminal::terminal_resize,
            commands::terminal::terminal_ack,
            commands::terminal::terminal_close,
            commands::transfer::transfer_upload,
            commands::transfer::transfer_recursive,
            commands::transfer::transfer_cancel_recursive,
            commands::transfer::transfer_discard_recursive,
            commands::transfer::transfer_download,
            commands::transfer::transfer_cancel,
            commands::transfer::transfer_remote_copy,
            commands::transfer::transfer_validate_remote_copy,
            commands::transfer::transfer_cancel_remote_copy,
            commands::open_with::open_with_stop,
            commands::open_with::open_with_mark_synced,
            commands::open_with::open_with_recovered_edits,
            commands::open_with::open_with_reveal_recovered_edits,
            commands::open_with::open_with_discard_recovered_edits,
            commands::open_with::open_with_applications,
            commands::drag_out::drag_out_start,
            commands::drag_out::drag_out_start_local,
            commands::updater::updater_status,
            commands::updater::updater_check,
            commands::updater::updater_download,
            commands::updater::updater_install,
            commands::tray::tray_set_model,
            commands::tray::tray_hide_window,
            commands::app_menu::app_menu_set_model,
            #[cfg(feature = "smoke-test")]
            commands::smoke::smoke_backend_checks,
            #[cfg(feature = "smoke-test")]
            commands::smoke::smoke_finish,
            #[cfg(feature = "smoke-test")]
            commands::smoke::smoke_probe_confirmation_acl,
        ])
        .setup(|app| {
            runtime::startup::setup(app)?;
            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window("main") {
                native_drag::linux::install(&window);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_app, event| match event {
            tauri::RunEvent::Exit => {
                log::debug!(target: "app_lib::runtime::shutdown", "shutdown: event loop exiting");
                #[cfg(target_os = "linux")]
                {
                    crate::native_drag::linux::cleanup(_app);
                    runtime::notification::unregister_identity();
                }
                #[cfg(not(target_os = "linux"))]
                if local_fs::portable::root().is_some() {
                    runtime::notification::unregister_identity();
                }
            }
            tauri::RunEvent::ExitRequested { code, .. } => {
                log::debug!(target: "app_lib::runtime::shutdown", "shutdown: event loop received exit request; code={code:?}");
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows,
                ..
            } => {
                runtime::dock::handle_reopen(_app, has_visible_windows);
            }
            _ => {}
        });
}
/// Where this copy keeps its data: `data\` beside a portable program,
/// `%APPDATA%\FTPeach` otherwise (Tauri's app data folder outside Windows).
/// One or the other, never a fallback: data
/// split between the two would look like lost settings and passwords.
fn open_store() -> Store {
    let Some(root) = local_fs::portable::root() else {
        return Store::new().unwrap_or_else(|error| {
            fatal(&format!("FTPeach cannot find its data folder: {error:#}"))
        });
    };
    let data = local_fs::portable::data_dir(root);
    if let Err(error) = local_fs::portable::prepare(&data) {
        fatal(&format!(
            "This is a portable copy of FTPeach. It keeps its data in\n{}\n\n\
             That folder cannot be written: {error}\n\n\
             Move the FTPeach folder to a place you can write to.",
            data.display()
        ));
    }
    Store::new_at(data)
}

/// Says why FTPeach cannot start, before there is a window to say it in.
fn fatal(message: &str) -> ! {
    #[cfg(feature = "smoke-test")]
    if runtime::e2e_browser::say_instead_of_message_box(message) {
        std::process::exit(1);
    }
    #[cfg(windows)]
    {
        use windows::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};
        use windows::core::HSTRING;
        // SAFETY: both strings outlive the call, which has no owner window.
        unsafe {
            MessageBoxW(
                None,
                &HSTRING::from(message),
                &HSTRING::from("FTPeach"),
                MB_OK | MB_ICONERROR,
            );
        }
    }
    #[cfg(not(windows))]
    eprintln!("{message}");
    std::process::exit(1)
}

// Application-service unit tests can reach native dialogs. Include Tauri's
// generated manifest so Windows activates Common Controls v6 for this binary.
#[cfg(all(test, windows))]
#[link(name = "resource", kind = "static", modifiers = "-bundle")]
unsafe extern "C" {}
