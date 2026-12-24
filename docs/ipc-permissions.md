# IPC permission inventory

Every command the application registers is named in `build.rs`, which gives
Tauri an application manifest for them. Without that manifest Tauri leaves app
commands unpermissioned, and an unpermissioned command is reachable from every
window of the application. With it, each window reaches only what its capability
file grants: the `main` WebView receives the core window/event permissions and one
`allow-` permission per app command in `src-tauri/capabilities/default.json`, while
the confirmation window receives no app commands and only `core:window:allow-set-size`
plus its three confirmation plugin commands in `src-tauri/capabilities/security-confirmation.json`.

The main window also grants `core:webview:allow-set-webview-background-color` so
theme changes can recolor WebView2's default background as well as the host window.
This permission changes presentation only and is not granted to confirmation windows.
`app_set_window_border` also accepts an appearance snapshot from the main window: a
light/dark flag, a named palette enum, and three byte channels for the panel background.
The runtime applies it to new and open confirmations through their existing trusted
webviews. It accepts no script or arbitrary CSS and grants confirmations no new commands.

`allow-app-set-interface-scale` replaces direct WebView zoom permission. The command
accepts only finite factors from 0.8 to 1.5 and only the `main` window. It changes
presentation, keeps the current preference in memory, and applies monitor DPI on the
backend. It cannot change OS scaling or write settings. Confirmation windows have no
permission to call it.

`npm run check:command-acl` compares the registered commands, the `build.rs`
lists and both capability files, so a new command cannot ship until someone
decides which window class may call it. The packaged smoke test then asks a live
confirmation window which commands it can still reach, and fails if it reaches
any. Where native window disabling is supported, it also checks that the
confirmation stays enabled while the main window is disabled, and that closing
the confirmation restores the main window's input. The generated table is the
complete application-command inventory. The notes
that follow explain security behavior rather than repeat command groupings.

<!-- generated:ipc-command-inventory -->
| Command | Kind | Main | Confirmation |
| --- | --- | --- | --- |
| `app_double_click_time` | app | Yes | No |
| `app_export_settings` | sensitive | Yes | No |
| `app_import_apply` | sensitive | Yes | No |
| `app_import_discard` | sensitive | Yes | No |
| `app_import_preview` | sensitive | Yes | No |
| `app_is_flatpak` | app | Yes | No |
| `app_menu_set_model` | app | Yes | No |
| `app_open_external` | app | Yes | No |
| `app_quit` | app | Yes | No |
| `app_read_clipboard_text` | app | Yes | No |
| `app_reset_layout` | app | Yes | No |
| `app_set_drop_allowed` | app | Yes | No |
| `app_set_interface_scale` | app | Yes | No |
| `app_set_window_border` | app | Yes | No |
| `app_show_system_menu` | app | Yes | No |
| `app_state_flushed` | app | Yes | No |
| `app_system_hour_cycle` | app | Yes | No |
| `app_system_theme` | app | Yes | No |
| `app_version` | app | Yes | No |
| `app_window_ready` | app | Yes | No |
| `app_write_clipboard_text` | app | Yes | No |
| `authorize_sensitive` | sensitive | Yes | No |
| `debug_open_devtools` | app | Yes | No |
| `dialog_select_application` | app | Yes | No |
| `dialog_select_ca_cert_file` | app | Yes | No |
| `dialog_select_key_file` | app | Yes | No |
| `dialog_select_local_dir` | app | Yes | No |
| `drag_out_start` | app | Yes | No |
| `drag_out_start_local` | app | Yes | No |
| `fs_cancel_folder_stats` | app | Yes | No |
| `fs_cancel_list` | app | Yes | No |
| `fs_copy_file` | app | Yes | No |
| `fs_create_file` | app | Yes | No |
| `fs_delete` | sensitive | Yes | No |
| `fs_delete_batch` | sensitive | Yes | No |
| `fs_drives` | app | Yes | No |
| `fs_execute_path` | sensitive | Yes | No |
| `fs_folder_stats` | app | Yes | No |
| `fs_homedir` | app | Yes | No |
| `fs_is_dir` | app | Yes | No |
| `fs_is_executable` | app | Yes | No |
| `fs_list` | app | Yes | No |
| `fs_mkdir` | app | Yes | No |
| `fs_open_document` | sensitive | Yes | No |
| `fs_open_with` | sensitive | Yes | No |
| `fs_rename` | app | Yes | No |
| `fs_reveal_path` | sensitive | Yes | No |
| `fs_validate_copy` | app | Yes | No |
| `fs_watch_directories` | app | Yes | No |
| `log_export_diagnostics` | app | Yes | No |
| `log_open_folder` | app | Yes | No |
| `log_recent` | app | Yes | No |
| `log_save` | app | Yes | No |
| `notifications_transfers_complete` | app | Yes | No |
| `open_with_applications` | app | Yes | No |
| `open_with_discard_recovered_edits` | app | Yes | No |
| `open_with_mark_synced` | app | Yes | No |
| `open_with_recovered_edits` | app | Yes | No |
| `open_with_reveal_recovered_edits` | app | Yes | No |
| `open_with_start` | sensitive | Yes | No |
| `open_with_stop` | app | Yes | No |
| `proxy_test` | app | Yes | No |
| `respond_sensitive_confirmation` | sensitive | No | Yes |
| `sensitive_confirmation_prompt` | sensitive | No | Yes |
| `sensitive_confirmation_ready` | sensitive | No | Yes |
| `session_cancel_connect` | app | Yes | No |
| `session_cancel_folder_stats` | app | Yes | No |
| `session_chmod` | app | Yes | No |
| `session_connect` | app | Yes | No |
| `session_create_file` | app | Yes | No |
| `session_delete` | app | Yes | No |
| `session_disconnect` | app | Yes | No |
| `session_file_mtime` | app | Yes | No |
| `session_folder_stats` | app | Yes | No |
| `session_list` | app | Yes | No |
| `session_mkdir` | app | Yes | No |
| `session_rename` | app | Yes | No |
| `session_trust_host_key` | sensitive | Yes | No |
| `settings_get` | app | Yes | No |
| `settings_reveal_proxy_password` | sensitive | Yes | No |
| `settings_set` | app | Yes | No |
| `settings_set_security` | sensitive | Yes | No |
| `sites_apply_layout` | app | Yes | No |
| `sites_delete` | app | Yes | No |
| `sites_delete_folder` | app | Yes | No |
| `sites_has_legacy_secret` | app | Yes | No |
| `sites_has_plaintext_secret` | app | Yes | No |
| `sites_list` | app | Yes | No |
| `sites_reveal_secret` | sensitive | Yes | No |
| `sites_save` | sensitive | Yes | No |
| `sites_save_folder` | app | Yes | No |
| `smoke_backend_checks` | app | Yes | No |
| `smoke_finish` | app | Yes | No |
| `smoke_probe_confirmation_acl` | app | Yes | No |
| `tabs_clear` | app | Yes | No |
| `tabs_get` | app | Yes | No |
| `tabs_set` | app | Yes | No |
| `terminal_ack` | app | Yes | No |
| `terminal_close` | app | Yes | No |
| `terminal_open` | app | Yes | No |
| `terminal_resize` | app | Yes | No |
| `terminal_write` | app | Yes | No |
| `transfer_cancel` | app | Yes | No |
| `transfer_cancel_recursive` | app | Yes | No |
| `transfer_cancel_remote_copy` | app | Yes | No |
| `transfer_check_resumable` | app | Yes | No |
| `transfer_discard_recursive` | app | Yes | No |
| `transfer_download` | app | Yes | No |
| `transfer_recursive` | app | Yes | No |
| `transfer_remote_copy` | app | Yes | No |
| `transfer_upload` | app | Yes | No |
| `transfer_validate_remote_copy` | app | Yes | No |
| `tray_hide_window` | app | Yes | No |
| `tray_set_model` | app | Yes | No |
| `updater_check` | app | Yes | No |
| `updater_download` | app | Yes | No |
| `updater_install` | app | Yes | No |
| `updater_status` | app | Yes | No |
| `vault_change_password` | app | Yes | No |
| `vault_disable_system_unlock` | app | Yes | No |
| `vault_enable_system_unlock` | app | Yes | No |
| `vault_lock` | app | Yes | No |
| `vault_lock_state` | app | Yes | No |
| `vault_note_activity` | app | Yes | No |
| `vault_reset` | sensitive | Yes | No |
| `vault_setup` | app | Yes | No |
| `vault_status` | app | Yes | No |
| `vault_unlock` | app | Yes | No |
| `vault_unlock_system` | app | Yes | No |
| `vault_use_system_protection` | sensitive | Yes | No |
<!-- /generated:ipc-command-inventory -->

- Window and shell: `app_set_interface_scale`, `app_set_window_border`, `app_show_system_menu`, which opens the window's own Windows system menu at the pointer, `app_set_drop_allowed`, which only sets the cursor shown over the window during a file drag from another app, `app_reset_layout`, `app_open_external`, which
  opens only an `https://` URL, `log_open_folder`, which opens the log folder typed in Settings (FTPeach's own when it is empty), a folder that saving the setting could point the log at anyway, and `debug_open_devtools`, which does nothing in a release build. `app_quit` quits without asking about running transfers and without hiding to the tray; the window calls it for File > Exit when nothing is running, or once it has asked.
- Native pickers: `dialog_select_local_dir`, `dialog_select_key_file`,
  `dialog_select_ca_cert_file` and `dialog_select_application`. A network share or a program picked
  there is approved for later commands.
- Drag-out: `drag_out_start` and `drag_out_start_local` start a native drag to Explorer while
  the mouse button is still down.
- Updater: `updater_download` and `updater_install`; the staged installer is verified again
  before it runs, as described in [security](security.md#updater-endpoint-and-application).
- Events to the renderer: `tray:action` goes only to the `main` window when a tray menu item
  is clicked. The backend maps the item ID to an action through its copy of the last
  `tray_set_model` model, so the payload never carries text read from the menu; the renderer
  runs the action through the same functions as the window's own controls. A speed limit
  comes from the model's presets and a connection names a saved site by the ID the model
  gave it; the renderer connects only to a site it still has. The backend
  also sends `quitRequested` when a quit from the tray or the window close button finds
  transfers running; if no model saying the question is open arrives within 10 seconds,
  it quits anyway, so a renderer that cannot answer never makes quitting impossible.
- Vault management: `vault_setup`, `vault_unlock`, `vault_lock`, system-unlock commands,
  `vault_change_password`. `vault_use_system_protection` lives in the `sensitive` plugin and
  needs a token issued only after the confirmation window verified the master password.
  `vault_note_activity` takes no argument and only records that the window has seen the
  user; it can postpone the backend's idle lock but cannot disable it, and it has no effect
  on the lock that follows a desktop session lock or a hidden window.
- Ordinary list/edit IPC returns only secret-presence flags. The reveal commands,
  `sites_reveal_secret` and `settings_reveal_proxy_password`, require a one-use confirmation token; enhanced protection additionally requires reauthentication with the master password or Windows Hello where enabled before the token is issued.
- Local path operations: `fs_reveal_path`, `fs_open_document`,
  `fs_execute_path`, `open_with_start`.
- Network paths: every command that resolves, stats or opens a local path refuses a
  `\\server\share` address from its text before any filesystem call, unless a native
  dialog confirmed that share. That check runs ahead of the authorization token, because
  normalizing a token's target canonicalizes the path, which is already network access.
- Open-with bookkeeping: `open_with_stop` and `open_with_mark_synced` (which records that the
  named revision of an open-with copy was uploaded) take only the ID the copy was opened
  under; an unknown ID or malformed revision changes nothing.
  `open_with_recovered_edits`, `open_with_reveal_recovered_edits` and
  `open_with_discard_recovered_edits` act only on the backend-owned recovery folder and
  accept no path from the renderer.
- Import/export: `app_export_settings`, `app_import_preview`, `app_import_apply`,
  `app_import_discard`. An export that carries the saved passwords asks for a grant with
  the target `secrets`, which the backend confirmation window grants only after the master
  password or Windows Hello when the vault is set up. The passwords are read and sealed in
  Rust; only the export password comes from the renderer. The preview chooses and checks a file and
  keeps it in the backend for the window that chose it, for 15 minutes; apply and discard act
  only on that file, and apply holds it through a whole import, so two never run at once.
- SSH host keys: `session_trust_host_key` lives in the `sensitive` plugin. Its token names
  the host, the port, the fingerprint trusted until now and the one being trusted, and the
  backend writes the new pin only if the stored one is still what the token named. There is
  no command that deletes a pin.
- Security settings: `settings_set_security` is the command that can confirm weakening of
  `showSecurityConfirmations`, `vaultAutoLockMinutes` and `strictHostKeyCheck`, and it also carries the proxy's
  switch, type, host, port, account and password, so an address is checked against the switch it
  is saved with; `settings_set` rejects a patch that would relax
  any of those protections or move the saved proxy password. Ordinary saves and imports
  may strengthen protection; imports discard weakening changes and preserve the proxy recipient.
- Bookmarks: `sites_save` lives in the `sensitive` plugin. Its token names the bookmark and
  any move of its saved password to a new server, port, account or TLS policy; such a move
  is confirmed in the backend window first.

The main window asks for a token with `authorize_sensitive`. A confirmation window uses
`sensitive_confirmation_prompt`, `sensitive_confirmation_ready`,
`respond_sensitive_confirmation` and `core:window:allow-set-size`, and nothing else. The `smoke_*` commands exist only in the
`smoke-test` build that the packaged smoke test runs.

Shutdown sends `app:flush-state` only to `main`. The acknowledgement command
`app_state_flushed` checks the invoking window label and the currently pending UUID;
it cannot initiate shutdown or change settings. Missing/failed replies are logged
after a three-second deadline when quitting, or a 400 ms one before hiding to the
tray, where nothing is lost by giving up on the handshake. The handler is installed before the main UI mounts.

The highest-risk commands (secret reveal, `vault_reset`, `fs_delete`, local
path operations, and settings import/export) live in the inlined `sensitive`
plugin. Its ACL is generated from `build.rs`; the main window has only the
individual command permissions. Every call requires a one-use backend token
bound to the `main` window, exact operation, and canonical local path (or exact
logical target). A token lives 30 seconds, except a `settings_set_security`
token, which lives 15 minutes: the settings dialog confirms a relaxed
protection when the user makes the change and applies it only on Save.

Secret reveal, vault reset, and executable content use an isolated backend-owned
confirmation window when required. Vault reset and relaxing security settings are
always confirmed; secret reveal and relaxing security settings also reauthenticate a
configured vault, with the master password or, where Windows Hello is enabled
on this computer, with Hello: the key Hello returns must be the vault's own. An Open with token names the connection, remote path, local
name and program, and a program not chosen before is confirmed on first use. Unused
tokens are withdrawn when the security policy changes, and tokens issued before the
vault was last locked are refused. Delete,
reveal-in-Explorer, ordinary document open, and import/export do not always
show a confirmation, so the token is a binding/replay control rather than proof
of user presence for those operations. Their path, schema, protected-target,
and native-dialog invariants are enforced independently in Rust.

Confirmation windows match `security-confirmation-*` and receive a separate capability
that can only read their own pending prompt, answer it and resize the confirmation
window. They cannot invoke the sensitive operation, any application command or any
other plugin command, and the main window cannot invoke their approve command.

Calling an old top-level command cannot reach these handlers. Calling the plugin
without a valid token, from another window, for another target, after expiry, or a
second time returns `permissionDenied`.
