fn hash_fnv1a(state: &mut u64, bytes: &[u8]) {
    for &byte in bytes {
        *state ^= u64::from(byte);
        *state = state.wrapping_mul(0x0000_0100_0000_01b3);
    }
}

fn hash_path_tree(state: &mut u64, root: &std::path::Path) {
    let mut stack = vec![root.to_path_buf()];
    let mut files = Vec::new();
    while let Some(dir) = stack.pop() {
        println!("cargo:rerun-if-changed={}", dir.display());
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path.is_file() {
                files.push(path);
            }
        }
    }
    files.sort();
    for file in files {
        println!("cargo:rerun-if-changed={}", file.display());
        hash_fnv1a(state, file.to_string_lossy().as_bytes());
        hash_fnv1a(state, b"\0");
        if let Ok(bytes) = std::fs::read(&file) {
            hash_fnv1a(state, &bytes);
        }
        hash_fnv1a(state, b"\0");
    }
}

fn emit_sccache_embed_cfg() {
    // `app_lib` builds as an `rlib`, so sccache caches it from rustc args and
    // Rust source files alone and misses proc-macro inputs (`TAURI_CONFIG`,
    // `tauri*.conf.json`, `capabilities/`, `icons/`, and embedded `../dist/`).
    // Passing their hash via `--cfg` binds the sccache key to every embedded input.
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    if let Ok(config) = std::env::var("TAURI_CONFIG") {
        hash_fnv1a(&mut hash, config.as_bytes());
    }
    hash_fnv1a(&mut hash, b"\0");
    for name in [
        "tauri.conf.json",
        "tauri.macos.conf.json",
        "tauri.linux.conf.json",
        "tauri.flatpak.conf.json",
    ] {
        let path = std::path::Path::new(name);
        if path.is_file() {
            println!("cargo:rerun-if-changed={name}");
            hash_fnv1a(&mut hash, name.as_bytes());
            if let Ok(bytes) = std::fs::read(path) {
                hash_fnv1a(&mut hash, &bytes);
            }
            hash_fnv1a(&mut hash, b"\0");
        }
    }
    for dir in ["capabilities", "icons", "../dist"] {
        let path = std::path::Path::new(dir);
        if path.is_dir() {
            hash_path_tree(&mut hash, path);
        }
    }
    println!("cargo:rustc-check-cfg=cfg(ftpeach_embed_hash, values(any()))");
    println!("cargo:rustc-cfg=ftpeach_embed_hash=\"{hash:016x}\"");
}

fn main() {
    emit_sccache_embed_cfg();
    // The AppImage updater reads this resource from the signed filesystem.
    std::fs::create_dir_all("gen").expect("create generated resources directory");
    let version = env!("CARGO_PKG_VERSION").as_bytes();
    if std::fs::read("gen/ftpeach-update-version").ok().as_deref() != Some(version) {
        std::fs::write("gen/ftpeach-update-version", version)
            .expect("write updater version resource");
    }
    // Commands the sensitive plugin registers. They are permissioned per
    // window through the `sensitive:` prefix.
    const SENSITIVE_COMMANDS: &[&str] = &[
        "authorize_sensitive",
        "sensitive_confirmation_prompt",
        "sensitive_confirmation_ready",
        "respond_sensitive_confirmation",
        "sites_reveal_secret",
        "sites_save",
        "settings_reveal_proxy_password",
        "vault_reset",
        "fs_delete",
        "fs_delete_batch",
        "fs_reveal_path",
        "fs_open_document",
        "fs_execute_path",
        "open_with_start",
        "fs_open_with",
        "session_trust_host_key",
        "app_export_settings",
        "app_import_preview",
        "app_import_apply",
        "app_import_discard",
        "settings_set_security",
        "vault_use_system_protection",
    ];
    // Every command registered by `invoke_handler` in `lib.rs`. Without this
    // manifest Tauri leaves app commands unpermissioned, which makes them
    // callable from any window of the application, including the isolated
    // confirmation window. Declaring them turns on the ACL check for all of
    // them, so each window only reaches what its capability file grants.
    // `scripts/checks/check-command-acl.ts` fails the build when this list,
    // the registered commands and the capability files drift apart.
    //
    // The three `smoke_*` entries are only registered under the `smoke-test`
    // feature. Their permissions are always defined so that one capability
    // file stays valid for both builds; a production binary simply has no
    // such command to reach.
    const APP_COMMANDS: &[&str] = &[
        "fs_list",
        "fs_watch_directories",
        "fs_cancel_list",
        "fs_folder_stats",
        "fs_cancel_folder_stats",
        "fs_homedir",
        "fs_drives",
        "fs_mkdir",
        "fs_rename",
        "fs_copy_file",
        "fs_validate_copy",
        "fs_create_file",
        "fs_is_dir",
        "fs_is_executable",
        "dialog_select_local_dir",
        "dialog_select_key_file",
        "dialog_select_ca_cert_file",
        "dialog_select_application",
        "sites_list",
        "sites_has_legacy_secret",
        "sites_has_plaintext_secret",
        "sites_delete",
        "sites_save_folder",
        "sites_delete_folder",
        "sites_apply_layout",
        "settings_get",
        "settings_set",
        "tabs_get",
        "tabs_set",
        "tabs_clear",
        "proxy_test",
        "vault_lock_state",
        "vault_status",
        "vault_setup",
        "vault_unlock",
        "vault_lock",
        "vault_enable_system_unlock",
        "vault_unlock_system",
        "vault_disable_system_unlock",
        "vault_change_password",
        "vault_note_activity",
        "app_version",
        "app_is_flatpak",
        "app_window_ready",
        "app_write_clipboard_text",
        "app_read_clipboard_text",
        "app_quit",
        "app_state_flushed",
        "app_double_click_time",
        "app_system_hour_cycle",
        "app_system_theme",
        "app_open_external",
        "app_set_window_border",
        "app_show_system_menu",
        "app_set_drop_allowed",
        "app_set_interface_scale",
        "debug_open_devtools",
        "app_reset_layout",
        "log_recent",
        "log_save",
        "log_export_diagnostics",
        "log_open_folder",
        "notifications_transfers_complete",
        "session_connect",
        "session_cancel_connect",
        "session_disconnect",
        "session_list",
        "session_file_mtime",
        "session_folder_stats",
        "session_cancel_folder_stats",
        "session_mkdir",
        "session_create_file",
        "session_delete",
        "session_rename",
        "session_chmod",
        "terminal_open",
        "terminal_write",
        "terminal_resize",
        "terminal_ack",
        "terminal_close",
        "transfer_upload",
        "transfer_recursive",
        "transfer_cancel_recursive",
        "transfer_discard_recursive",
        "transfer_download",
        "transfer_cancel",
        "transfer_remote_copy",
        "transfer_validate_remote_copy",
        "transfer_check_resumable",
        "transfer_cancel_remote_copy",
        "open_with_stop",
        "open_with_mark_synced",
        "open_with_recovered_edits",
        "open_with_reveal_recovered_edits",
        "open_with_discard_recovered_edits",
        "open_with_applications",
        "drag_out_start",
        "drag_out_start_local",
        "updater_status",
        "updater_check",
        "updater_download",
        "updater_install",
        "tray_set_model",
        "tray_hide_window",
        "app_menu_set_model",
        "smoke_backend_checks",
        "smoke_finish",
        "smoke_probe_confirmation_acl",
    ];
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(APP_COMMANDS))
            .plugin(
                "sensitive",
                tauri_build::InlinedPlugin::new().commands(SENSITIVE_COMMANDS),
            ),
    )
    .expect("failed to build Tauri application");
}
