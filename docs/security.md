# FTPeach threat model

This document describes the trust boundaries and defensive decisions of the current FTPeach desktop client. It is an engineering threat model, not a promise of absolute security or a release guide.

## Scope

The model covers the React/WebView renderer, Tauri IPC commands, the Rust backend, the local filesystem, the installed or portable data folder, remote FTP/FTPS/SFTP/WebDAV servers, the updater endpoint, and applications that receive files through **Open with**.

The security of the operating system and the user's account, vulnerabilities in the system WebView or an external editor after it receives a file, and compromise of the FTPeach process with full memory access are outside the model.

## Protected data

- saved site passwords, SSH-key passphrases, and the proxy password;
- private SSH keys and their paths;
- local and remote file contents;
- saved sites, settings, and SFTP host-key fingerprints;
- updater artifacts and application code;
- diagnostic and protocol logs.

## Trust boundaries

### Renderer and Tauri/Rust

The renderer is less trusted, but it is not a sandboxed security principal. `build.rs` declares an application manifest for every registered command, which is what makes the ACL apply to them at all; `default.json` then grants the main window the event/window `allow-*` permissions and the app commands it needs; updater, dialog, notification, and opener capabilities are exposed through narrow Rust commands rather than directly to JavaScript. Ordinary browsing, connection, transfer, and settings commands remain available to the main renderer and validate their inputs in Rust.

Sensitive file, reset, secret-reveal, and import/export operations are registered in the `sensitive` Tauri plugin and are available only to the `main` window through explicit permissions. Every call requires a one-use token bound to the requesting window, exact operation, canonical path or logical target, and the vault session it was issued in. A token lives 30 seconds, except a `settings_set_security` token, which lives 15 minutes because the settings dialog confirms a relaxed protection the moment the user makes the change and saves it only when the dialog is saved. The backend itself opens a separate confirmation window for secret reveal, vault reset, and executable content when required. Only that window can answer its request, and only for itself; a confirmation closed instead of answered, or still open when the main window goes to the tray, refuses it. Delete, reveal-in-Explorer, ordinary document open, and import/export do not always show a backend confirmation; a compromise of the authorized main renderer can request their tokens. Canonical paths, protected targets, native-dialog provenance, and reparse-point checks remain enforced in Rust.

The production CSP is defined only in `tauri.conf.json`. Scripts are restricted to `self`, without `unsafe-inline`, `unsafe-eval`, or external script sources. Styles allow `self` and `unsafe-inline` without external sources because `@xterm/xterm`'s DOM renderer injects runtime `<style>` sheets and inline style attributes for selection highlights, ANSI/RGB colors, and cursor styling; external network origins remain blocked by `default-src`, `style-src`, `img-src`, and `connect-src`. `npm run check:release-config` rejects broad `*:default` permissions, a duplicate HTML CSP, a weakened script policy, or external style sources.

Confirmation windows require the main window as their native parent (an owner
on Windows, a sheet parent on macOS, a transient parent on Linux). On Windows,
the backend disables the main window's input through Tauri's `set_enabled`
before showing a confirmation and restores it when the last confirmation closes
or is destroyed. On macOS, the backend attaches the confirmation directly as a
native AppKit sheet (`beginSheet_completionHandler` / `endSheet`), which blocks
main-window input until dismissed. On Linux, the backend calls `set_enabled`
and applies a DOM overlay (`native-confirmation-visible`), though Tao's Linux
backend does not enforce `set_enabled` at the native-window level.
This controls native interaction, not IPC authorization: the main renderer's
permissions remain as described above.

`sites_list` does not return saved passwords. The renderer sees only `hasPassword` and `hasKeyPassphrase` and supplies a `siteId` when connecting. The backend loads the associated configuration, preventing the renderer from redirecting one site's password to an arbitrary host.

The embedded SSH terminal commands (`terminal_open`, `terminal_write`, `terminal_resize`, `terminal_ack`, `terminal_close`) are granted only to the `main` window in `default.json` and excluded from `security-confirmation.json`. A terminal multiplexes a PTY/shell channel over an already authenticated SFTP session after host-key verification and backend credential resolution; terminal input and output never enter `LogEmitter`, protocol logs, application logs, the flight recorder, or diagnostic bundles. In the renderer, `@xterm/xterm` runs with `allowProposedApi: false` and no OSC 52 clipboard-write handler, so remote escape sequences cannot overwrite the local clipboard.

Normal listing and editing IPC returns only presence flags. An explicit reveal uses a short-lived one-use token; the vault additionally requires reauthentication before that token is issued: the master password, or Windows Hello where it is enabled on this computer, whose returned key must match the open vault's. The renderer clears a revealed value on blur, hide, vault lock, dialog close, and unmount.

### Rust and the local filesystem

FTPeach is intentionally a full local file manager, so it does not impose a selected-folder allowlist. Destructive commands canonicalize paths in the backend and reject drive roots, the user profile, the application directory, `%APPDATA%\FTPeach`, and their parents. On macOS and Linux the same applies to `/`, `$HOME`, the data folder, the `.app` bundle or program folder, and the system folders `/System`, `/usr`, `/bin`, `/etc`, `/var`, `/Library`, `/proc`, `/sys` and `/dev`; macOS paths are compared without regard to case.

Recursive deletion does not use `remove_dir_all`. It walks bottom-up and rejects symlinks, junctions, and all Windows reparse points. Checks are repeated before every deletion and retry. A narrow TOCTOU risk remains against a local process that can replace filesystem entries concurrently. Renaming or moving a folder within a volume checks only the folder and the path to it: a junction inside moves along with the folder, and what it points to is not touched. Outside Windows, the path to an entry may cross a link the system itself keeps, such as macOS's `/var` → `/private/var`: one owned by root, in a folder only root can change. Every other link on the path is refused.

### Rust and remote servers

Remote listing names are untrusted. Empty names, `.` and `..`, and names containing path separators are rejected before reaching UI or path operations. WebDAV URLs use percent-encoded segments. Recursive FTP and SFTP operations have depth limits.

FTPS and WebDAV verify TLS certificates by default. SFTP pins the server's key in `known_hosts.json`. With `strictHostKeyCheck`, which is on by default, a first sighting is refused rather than pinned: the connection stops before any credential is offered, the backend's own confirmation window shows the fingerprint, and only `session_trust_host_key` writes it. Turning that setting off restores trust on first use and is a weakening, so it goes through `settings_set_security` like the others. A changed key blocks the connection either way.

A downloaded file is marked with where it came from: Windows' `Zone.Identifier` alternate data stream, the Mark of the Web, which SmartScreen, Office Protected View and the script hosts read. FTPeach's own extension checks decide whether to hand a file to a program; this decides how that program then treats it. The mark is written to the download artifact the moment it exists, so committing it under its final name carries the stream along and a resumed download keeps the one it has. It records the scheme, host and remote path and never a user name, a password or a query string, because it is a file attribute any program can read and it travels with the file. A host that cannot be routed off the local network — a private or loopback address, or a single-label name — is marked as the intranet; everything else, including a name FTPeach cannot classify, as the internet.

On macOS, FTPeach marks downloaded artifacts with
`com.apple.quarantine` before writing their contents. Recursive downloads mark
their directories too, including the root of a downloaded `.app` bundle.
The attribute records a download flag, timestamp and FTPeach as the agent;
it contains no server address
or credentials. A resume preserves an existing attribute, and a same-volume
rename carries it to the final name. Marking is best effort: an unsupported
filesystem or a write failure is logged without failing the transfer. This is
metadata for macOS security policy, not an antivirus scan or a guarantee that
Gatekeeper will refuse every unsafe file. Linux has no equivalent download mark
in this implementation.

Two limits are real rather than theoretical. The stream needs NTFS: on FAT32, exFAT or a share that does not carry alternate data streams there is nowhere to put it, and nothing is promised. And a virtual-file drag-out never passes through FTPeach's filesystem at all — the drop target writes the file, so only it can mark one. The data object offers the `ZoneIdentifier` clipboard format, which is how the shell is told what mark to write; a target that ignores it writes an unmarked file and nothing on this side can change that. `IAttachmentExecute`, which would also run the configured antivirus, is deliberately not used: that scan blocks once per file on a path that already carries a transfer's latency, and its policy hooks belong to the shell at open time.

Before any of that, a path is checked for the network namespace from its text alone. Resolving a UNC path is itself network access: `canonicalize` and `metadata` make Windows contact the server, and on a default configuration that hands it an authentication attempt, so a check that runs after resolution runs too late. `ApprovedLocalPaths::preflight` compares the requested spelling against the shares a native dialog confirmed, normalizing `\\?\UNC\server\share` and `\\server\share` to the same key, and refuses an unconfirmed one before any syscall. It runs first in `fs_list`, `fs_is_dir`, `fs_mkdir`, `fs_rename`, `fs_copy_file`, `fs_create_file`, `fs_validate_copy`, the reveal/open/execute trio and `fs_delete` — ahead of the authorization token, whose target normalization would otherwise canonicalize the path — and in `session_connect` for a private key or CA bundle the protocol backend would otherwise open itself. The canonical check stays behind it for a path that only becomes a share once resolved, such as a local symlink pointing at one. A wedged share leaves its call blocked inside Windows and a timeout does not take that OS worker back, so what is bounded is how many such probes may be in flight: four, in `fs_list` and in `fs_is_dir`.

`session_trust_host_key` replaced an unconditional "forget the pinned key". That command let a renderer delete a pin and reconnect, after which whatever key it was offered became the new first sighting. The new one is in the `sensitive` plugin, so it needs a grant the backend issues only after its confirmation window has shown both fingerprints; the grant is bound to the host, the port, the expected fingerprint and the actual one, so it cannot be spent on another server or another pair of keys. The write is a compare-and-swap under the trust store's lock: if the stored key moved on while the user was deciding, the confirmation was about a different pair of keys, and the write is refused rather than applied. A damaged trust store still fails closed and is never silently replaced.

A WebDAV password is only ever put on the wire from an address that has earned it. An `http://` address is probed unauthenticated: if the server redirects to `https://` on the same host and path, the address is upgraded and only the retry carries credentials; a redirect anywhere else is refused, and the upgrade never runs the other way. If the server asks for a password while the connection is still in the clear, the connection fails and says so rather than authenticating or falling back to an anonymous session. Signing in over plain HTTP needs the per-connection `allowCleartextAuth` opt-in, which is offered only for an `http://` address. A server that wants no password is still browsable over plain HTTP. A WebDAV address may not contain URL userinfo, a query string or a fragment, so a bookmark, a log line or a settings export has no second place to carry a secret.

A connection configured without a proxy states that: the HTTP client is built with `no_proxy()`, so `HTTP_PROXY` and `HTTPS_PROXY` in the environment cannot reroute a connection the settings describe as direct. `tests/webdav_proxy_policy.rs` asserts this in its own process.

### Updater endpoint and application

The production endpoint must use HTTPS, cannot target loopback, and is checked automatically. Tauri also verifies artifact signatures with the configured public key. The private signing key must never be included in the repository or user builds.

A downloaded update waits in `%LOCALAPPDATA%\com.smooveemaan.ftpeach\updates` until the next launch or an explicit **Install update**. The installer is verified against the same public key again immediately before it runs, so a file changed or truncated on disk is discarded rather than executed. For that check the installer is opened so that nothing can write, replace, rename or delete it, and the staging folder and its parent are held so they cannot be renamed; reparse points are refused, the bytes are read through that handle, and the process is started before the handles close, so what runs is what was verified, even after a long shutdown. The unsigned `pending.json` may name only `FTPeach-<version>-setup.exe` for its own version, and both files are size-limited before they are read. Anti-rollback relies on the signed bytes: the product version Tauri's NSIS installer embeds (`VS_FIXEDFILEINFO`) must equal the announced version and be newer than the running build, and an installer without it is refused. File-manager commands cannot read or write the staging folder. The download itself has a 30-minute deadline; its size is checked once the updater plugin has received it, since the plugin keeps the whole download in memory. An install that does not complete is not retried from the same download, so a broken installer cannot turn every launch into another failed install.

A portable copy asks the feed for its own entry, `windows-x86_64-portable`, so neither kind of copy can take the other's artifact, and `pending.json` may name only `FTPeach-<version>-portable.zip`. The zip waits in `data\local\updates` under the same checks: the release key signed it, it is pinned while it is checked and unpacked, and the `FTPeach.exe` inside it carries the announced version, newer than the running build. In addition every entry must stay inside the program's folder and outside `data\`, links are refused, and the unpacked size is bounded by what actually comes out, not by what the zip declares. The files are unpacked into the staging folder first and moved into place with the program last; a new program that cannot be put in place or started gives way to the old one.

The macOS and Linux updater accepts Mac app tarballs, AppImages and Debian
packages, selected by the installed bundle type. It rechecks the release
signature and reads the version inside those signed bytes before handing that
same memory buffer to the plugin's installer. A file changed after the read
cannot change what is installed. Symbolic links and non-regular staged files
are refused. A fresh server offer must still name the saved version and
signature; an unavailable server leaves the download waiting. This is an
availability check, not a cryptographic revocation protocol: the embedded
public key remains the trust anchor. Package formats and bounds are described in [updater signing](updater-signing.md#macos-and-linux-packages).

A portable copy's `data\` folder holds what `%APPDATA%\FTPeach` holds, so whoever can copy the folder gets the same files. Under system protection that includes DPAPI blobs only the saving Windows account can open; no key file is written beside them to make them travel, since it would be the passwords in plain text for anyone holding the folder.

### FTPeach and external applications

**Open with** downloads an untrusted remote file to a persistent per-run edit directory and passes it to the OS-registered or user-selected application. FTPeach removes its unchanged temporary copies on a best-effort basis but cannot control editor vulnerabilities, recent-file history, backups, or cloud synchronization. A file modified by the external application may be offered for upload to the server; a modified copy that was never uploaded is moved to the recovery folder described in [storage](storage.md) instead of being deleted.

## Secret storage modes

Saved secrets are a site's password, an SSH-key passphrase, and the global proxy password. The user chooses one of two modes, and every saved secret follows it:

- **System protection** (the default) encrypts each secret with DPAPI for the signed-in Windows account and keeps the ciphertext in `sites.json` or `settings.json`. No master password is involved, so anyone acting as that Windows user can read the secrets. A ciphertext DPAPI can no longer open, for example after the files were copied to another Windows account, is never sent as an empty password: a connect that needs it is refused and asks for the password to be entered again.
- **Enhanced protection** keeps them in the vault, a file encrypted under a master password. They cannot be read until the vault is unlocked.

In both modes the renderer never receives a secret on ordinary IPC: it supplies a `siteId`, and the Rust backend resolves the password and the proxy password itself.

Switching modes moves every saved secret. Turning on enhanced protection moves DPAPI and plaintext values into the vault. A value still left in DPAPI, for example after an interrupted migration, moves at the next unlock; saving a new secret while the vault is locked is refused rather than written to DPAPI. Turning it off copies every vault secret back to DPAPI before the vault is removed, so a failure leaves the vault intact: sites and settings are put back as they were, with no DPAPI copy left behind. It goes through the sensitive `vault_use_system_protection` command, whose backend confirmation window always asks for the master password, even when the vault is already unlocked; the renderer cannot supply or skip it. The switch is serialized with other vault updates, and removing the vault locks it, which withdraws every token issued before. Connections that are already open keep the credentials they authenticated with.

## System protection on macOS and Linux

Windows keeps its existing DPAPI format. On macOS, a random 32-byte key lives
in the signed-in user's Keychain; on Linux it lives in the desktop's Secret
Service. The `keyring` entry uses service `com.smooveemaan.ftpeach` and account
`system-protection-v1`. Linux uses the synchronous Secret Service backend with
encrypted D-Bus transport, without a kernel-keyring or file fallback. The key
is shared by this user's FTPeach profiles and is never saved beside their data.
An application acting as that user may be able to read it; this is account
protection, not master-password protection.

Saved passwords, SSH key passphrases and the global proxy password use the
same field envelope: `FTPS`, version byte `1`, a fresh random 24-byte nonce,
then XChaCha20-Poly1305 ciphertext and tag. The five-byte header is authenticated
as associated data. The JSON fields keep their existing base64 representation.
Unknown versions, damaged ciphertext, a missing key or a refused keychain read
fail closed. Reading never creates a replacement key. A process mutex and an
account-wide file lock serialize key access across desktop sessions; the lock
file contains no key or secret. A new key is read back before any
ciphertext is returned. Keys and decrypted working buffers are zeroized.

Without an available keychain, a new secret is not saved in plaintext; the
existing saved value is retained, and the message suggests setting up a master
password in Settings > Security. Enhanced protection works without Keychain or
Secret Service. Switching back to system protection must protect every secret
successfully before removing the vault.

Moving between operating systems uses the password-protected settings export,
not copies of account-bound ciphertext. Import decrypts the export and saves
its secrets under the destination's system protection or unlocked vault.
The regression fixture is exported from a Windows DPAPI profile and imported
by the same test on every target; its KDF parameters are the unit-test profile.
Unit tests use an in-memory credential entry and do not touch a real keychain;
live Keychain and Secret Service paths are checked on target-OS runners.

## The vault and the master password

Under enhanced protection, saved site passwords, private SSH-key passphrases, and the proxy password are stored in `%APPDATA%\FTPeach\vault.dat`. After migration, `sites.json` contains only non-secret parameters and `hasPassword`/`hasKeyPassphrase` flags, and `settings.json` holds only a `hasProxyPassword` flag. Saving or removing a secret, connecting with one, and revealing one all require an unlocked vault; a locked vault opens the unlock dialog, including for an unsaved connection that goes through a password-protected proxy.

Setup creates a random 32-byte data key. `vault.dat` is the secrets sealed with this key by XChaCha20-Poly1305, under a random nonce for every write, with the file's format version authenticated as associated data; it is rewritten whole on every change, through a flushed temporary sibling and an atomic replacement. Argon2id derives the key that wraps the data key from the master password. `vault.json` stores the format version, unique salt, and KDF parameters, but never the master password or data key. Current production parameters are Argon2id v1, 64 MiB of memory, three passes, and one lane. Changing the master password rewraps the data key without re-encrypting every secret.

FTPeach 0.5 and earlier kept the secrets in a Stronghold snapshot, `vault.hold`, sealed with the same data key. The first unlock after the update, by master password or Windows Hello, reads that snapshot with FTPeach's own reader, writes `vault.dat`, and only then renames the snapshot to `vault.hold.backup`; `vault.json` and the Windows Hello credentials stay as they are. A move cut short leaves either the snapshot alone, which is read again next time, or both files, in which case `vault.dat` is the vault and the snapshot is set aside. A snapshot that does not read fails closed and stays untouched. An earlier FTPeach cannot open a vault once it has moved.

All KDF and protected vault transitions share one process-wide semaphore. The permit is held until the attempt's outcome has been recorded, so a second attempt is never measured against a state that predates the first. Only a credential that was checked and refused counts: a request the rate limiter itself turned away never reaches the password and does not lengthen the wait that turned it away, and a storage failure after a successful unlock is reported as itself rather than as a rejected password, leaving the failure history untouched. Failed authentication uses exponential backoff from 500 ms to 30 seconds and is limited to eight failures in a rolling five-minute window, which also bounds the history it keeps. Successful authentication or a completed safe reset clears the failure state, and failures older than the window stop counting. Incorrect credentials, a cancelled Windows Hello prompt and temporary throttling return the same generic response.

Every credential FTPeach holds in memory — a site password, an SSH key passphrase, the proxy password, the master password as it arrives over IPC — is a `security::sensitive_string::SensitiveString`. It clears its buffer when it goes out of scope, so each copy forgets itself rather than relying on one hand-written `zeroize()` that a cancelled future may never reach, and `Debug` prints `[REDACTED]`, so a `{config:?}` in a log line cannot spill one. It has no `Display`: a `format!("PASS {password}")` would otherwise compile and send the placeholder, which is how FTP login briefly broke; code that needs the value calls `expose()`. A connection's credentials are released when the session is disconnected rather than kept in the backend until something else drops it. A test builds a real FTP, SFTP and WebDAV config with a marker password and fails if that marker appears in the `Debug` output of the config or of its proxy.

This does not mean the bytes are gone from the process. A `String` that grew leaves its old buffer behind, `serde_json` held the password while parsing the IPC request, and the TLS, HTTP and SSH libraries, the WebView and Windows itself keep copies of their own on the way to the wire. What is bounded is how long FTPeach's own copies live and where they can be printed.

Manual or automatic locking drops and zeroizes the in-memory secrets and data key and withdraws every unused authorization grant. The auto-lock is enforced in the backend (`security::auto_lock` decides, `runtime::vault_auto_lock` acts) on a one-second timer, so it does not depend on the renderer's event loop: a WebView that has hung, reloaded or never finished loading cannot keep the vault open. Two rules apply. The idle timeout defaults to 15 minutes and can be disabled; the renderer only reports that it has seen the user, at most once a second, which can postpone that timeout but never remove it. Separately, and whatever the timeout is set to, the vault locks when the desktop session is locked (queried via `WTSQuerySessionInformationW` on Windows, `CGSessionCopyCurrentDictionary` / `CGSSessionScreenIsLocked` on macOS, and on Linux via `org.freedesktop.portal.Inhibit` in Flatpak or systemd-logind D-Bus `org.freedesktop.login1.Session` `LockedHint` with portal fallback outside Flatpak), or when the main window is hidden to the tray or minimized; a session state the platform cannot report counts as not locked and leaves the idle timeout in charge. Existing network connections remain active because a protocol backend may already have obtained a secret, and a session that is already open may still open further transfer connections with the credentials it authenticated with; what a lock does take away is access to a secret it does not already hold, so saving or revealing one asks for an unlock. Normal shutdown explicitly locks the vault.

A forgotten master password cannot be recovered. Reset requires the dedicated backend confirmation and the exact `RESET` phrase; it deletes `vault.dat`, `vault.json` and any snapshot or backup of an earlier version, and clears saved-secret flags, including the proxy password's, without requiring the forgotten password or being blocked by unlock throttling. A corrupt vault file fails closed and is not silently replaced with an empty vault.

### System unlock (Windows Hello and macOS Touch ID)

On supported Windows 10/11 systems, system unlock is available only when Windows Hello and the Microsoft Platform Crypto Provider are available for the current user. Enabling it first asks Windows to verify the user, then creates a persisted 2048-bit RSA key in the platform provider and wraps the vault data key with RSA-OAEP/SHA-256. Unlock asks Windows Hello again before the platform key can unwrap that data key.

On macOS, system unlock uses LocalAuthentication (`LAContext`) and a Keychain item protected with `kSecAccessControlUserPresence` (Touch ID or the Mac login password). Enabling it prompts for user presence and stores the wrapped vault data key in the Keychain; unlock requires user presence again to read it back. In both implementations, FTPeach receives only the success/failure result; PINs, passwords, face images, and fingerprints remain inside the OS.

The credential is tied to the current OS user and platform store. A policy change, removed credential, unavailable device, or cancelled prompt makes system unlock fail closed. The master password remains the recovery path. Disabling system unlock deletes the persisted platform key or Keychain item and its wrapped-key metadata.

A vault can be carried to another computer or restored onto a new one, and the platform key cannot. `vault.json` therefore keeps one credential per computer, at most eight, and treats as its own the one whose key the local platform opens here; that lookup is silent and proves nothing by itself, since unwrapping still requires OS authentication. Enabling adds a credential for this computer and leaves the others; disabling removes this computer's credential and key only. A credential whose key is gone, after a TPM reset or on another computer, is simply not this computer's: it cannot block enabling or disabling. Dropping the oldest entry past the bound, like any entry whose computer is never seen again, leaves an unused key in that computer's store, inert without the vault files.

System unlock uses the same process-wide serialization, rolling attempt limit, and generic authentication failure as password unlock. It improves convenience and resistance to copied vault files, but it does not protect against malware already controlling the logged-in OS session or the FTPeach process.

### A saved password and its recipient

A saved password belongs to its recipient: the protocol, host, port, account, WebDAV URL and TLS policy (encryption, certificate checks, custom CA) of the bookmark, or the type, host, port and account of the proxy. Saving a bookmark goes through the sensitive `sites_save` command, and the proxy's address travels with its password through `settings_set_security`. When an edit changes the recipient and keeps the saved password, the backend shows a confirmation with the old and the new recipient, and warns when the new one drops encryption or certificate checks; the confirmation is shown even with routine confirmations turned off. The token and the transactional store check bind both complete normalized credential scopes, including the custom CA path and TLS flags; the displayed recipient strings are not used as their identity. The authorization request names a new password only as `true`; the save itself accepts a password only as a string and a bookmark only as a server or a local folder, works out the move from what it will actually write, and checks it again under the lock that orders bookmark writes. A move nobody confirmed fails the whole save and leaves the bookmark as it was, and so does one that a new password which could not be encrypted would leave behind: the old password never stays with a new server by accident. The same holds with the vault. Renaming, recoloring, moving a bookmark between folders or changing its connection limit needs no confirmation, and neither does entering a new password or removing the saved one. `settings_set` refuses a proxy change that would move the saved proxy password, and a settings import keeps the current proxy address instead. Key passphrases unlock a local key file and are never sent to a server, so they are not tied to a recipient.

### Passwords in a settings export

An export may carry the bookmarks' saved passwords and key passphrases in a `secrets` block, and the document then says `formatVersion: 2`; without them the format is unchanged. The block holds the KDF parameters with a random salt, a random nonce and the ciphertext, both new for every export. Version 2 accepts exactly one profile, Argon2id with 64 MiB, three passes, one lane and a 256-bit key, and XChaCha20-Poly1305; any other profile is refused before the KDF runs. The export password has the master password's 12-character minimum. Its grant names whether it carries the passwords, and one that does is confirmed as a reveal is: the backend's confirmation window asks, and with the vault set up it asks for the master password, or Windows Hello, even while the vault is open, and a locked vault is opened by that same answer. Under system protection the window only asks, and not at all when confirmations are turned off, so there the export is guarded by its grant, which a compromise of the authorized main renderer can request. Only the fixed header (format version and profile) is authenticated with the ciphertext; the readable rest of the document is not.

Inside, each entry names a bookmark id from the same file, the full credential scope it was saved for, and its password and passphrase. An import hands a secret only to a bookmark whose scope, as the readable part now gives it, is exactly that scope, so the protection ends at the recipient: an edited address leaves the secret behind and the import names the bookmark, while two secrets for one recipient could be swapped unnoticed and would still reach that recipient. A bookmark that is already saved receives a secret only when it is the single bookmark with exactly that scope and has no secret of its own; under the vault that is judged by the vault's value, not the bookmark's flag. Repeated ids in the readable part or inside the ciphertext, a repeated field, a secret naming no bookmark of the file, and the size limits are refused as a damaged file. The proxy password and private key files are never exported.

Decrypted secrets stay in Rust: the export reads and seals them there, the import opens them there, and the renderer handles only the export password and the file password. An import keeps the checked file in the backend between choosing it and the answer about its password, writes the vault first in one batch, then each changed bookmark file once, and the settings last, holding the vault's update lock and both bookmark files' locks throughout; a failure removes the secrets it added and writes back the files it changed, and reports anything it could not undo. A crash between the vault batch and the files, or the vault locking itself in that moment, can leave secrets in the vault under ids no bookmark has. An older FTPeach refuses a file with `secrets`, because its import denies unknown fields; this one reads files without them as before.

### Restoring tabs at startup

`tabs.json` stores only non-secret pane data: a local path or a saved site's `siteId` and last remote path. Reconnection follows the same path as clicking a bookmark: the renderer sends only `siteId`, and the backend decrypts the password or passphrase through DPAPI or the vault. A locked vault opens the normal unlock dialog. Unsaved manual connections are never persisted and reopen as an empty Server form.

A secret that cannot be encrypted is never written in the clear and never silently dropped: the save fails, the previously saved value stays, and the caller is told. A revealed secret belongs to the bookmark, field and input it was asked for; an answer that arrives after the editor moved to another bookmark, after the user typed a password, or after the vault locked or the window lost focus is discarded, and the field stays hidden.

Under enhanced protection, DPAPI fields migrate into the vault only while it is unlocked. Old ciphertext is removed only after writing and reading back the migrated secret, and `sites.json` is saved atomically. `sites.pre-stronghold.bak` must not contain plaintext, and it is deleted as soon as the migration completes. Last-good backups keep a secret only while the live file holds the same value, so neither DPAPI copies of vault secrets nor plaintext survive in them; existing backups are brought in line at start. Cleaning up FTPeach's own files does not erase copies on SSD blocks, Volume Shadow Copies, cloud sync or external backups; if a password may have been exposed that way, change it on the server. A remaining legacy field safely marks an incomplete migration for retry, while `vault-migration.json` records its version and state. Failed final saves restore `sites.json` from backup.

## Threats and mitigations

| Threat | Current mitigation | Residual risk |
| --- | --- | --- |
| Malicious listing/path traversal | Single-segment filtering, safe path joins, percent encoding, canonical checks | Protocol parser bugs and new operations require separate review |
| Renderer XSS/compromise | Strict CSP, custom plugin permissions, one-use authorization tokens, secrets not returned to renderer | The renderer can still invoke non-sensitive operations granted to its window |
| FTP MITM | No cryptographic protection in plain FTP | Accepted risk; UI recommends FTPS/SFTP |
| FTPS/WebDAV MITM | TLS validation enabled by default | Users can explicitly enable `allowInvalidCert` |
| A downloaded file treated as locally authored | Best-effort Mark of the Web on downloads to filesystems with alternate data streams, carried through commit and resume | Needs NTFS; a drag-out is marked only if the drop target honours the `ZoneIdentifier` format; the mark informs SmartScreen and Protected View rather than enforcing anything itself |
| SMB authentication to an unchosen share | UNC paths are refused from their text before any filesystem call | A share the user picked in a dialog is reachable as they intended; what Windows does with the credentials of an allowed share is its own policy |
| SSH man-in-the-middle on first contact | `strictHostKeyCheck` refuses an unpinned key and shows its fingerprint before credentials are offered | The user still has to compare the fingerprint with one obtained out of band; turning the setting off restores trust on first use |
| WebDAV password on a cleartext connection | `http://` is probed unauthenticated and upgraded to `https://` before credentials are sent | Users can explicitly enable `allowCleartextAuth`; a server reached over plain HTTP still sees the request itself |
| Changed SSH host key | Fail-closed mismatch; a replacement is confirmed in a backend window that shows both keys | A user may approve a malicious replacement without verification |
| Poisoned update | HTTPS endpoint and signature verification | Release signing and publication still require operational discipline |
| Secrets at rest under system protection | Account-bound encryption (Windows DPAPI, macOS Keychain, Linux Secret Service) | Anyone acting as that signed-in OS user can read them without a master password |
| Secrets at rest under enhanced protection | Master-password vault (`vault.dat`, Argon2id + XChaCha20-Poly1305), fail-closed behavior | Same-session malware may act as the signed-in user while the vault is unlocked |
| Secrets in memory and in logs | Every credential is a self-clearing `SensitiveString` that formats as `[REDACTED]`; connections release theirs on disconnect | Library, WebView and OS copies are outside FTPeach's reach, and a process dump while the vault is unlocked still exposes what is in use |
| Secrets in renderer | Backend-side decryption by `siteId` | Unsaved manual passwords necessarily pass through the renderer |
| Backend memory compromise | `zeroize` for connection configs and temporary buffers | Active protocol sessions need secrets; process-memory compromise is out of scope |
| Log leakage | Opt-in logs split into local-date files and retained for 14 days | Protocol/server text may still contain sensitive content |
| Dangerous local deletion | Protected paths, canonicalization, reparse rejection, guarded bottom-up deletion | Narrow TOCTOU window against another local process |
| Untrusted external-editor file | Isolated temporary copy and safe filename | External application behavior is outside FTPeach control |
| Oversized renderer/remote input | Typed validation and explicit byte/count/depth limits with `resourceLimit` errors | Limits bound individual operations, not total activity by a compromised renderer or server |
| Online vault guessing/Argon2 DoS | One process-wide KDF slot, exponential backoff, and rolling failure limit | Limits are process-local and reset when the application restarts |
| System unlock credential loss (Windows Hello / Touch ID) | Master-password recovery and fail-closed platform errors | OS account/provider compromise is outside the application boundary |

## Local file launch policy

The backend distinguishes three operations: reveal a path in Explorer, open a non-executable document with its registered application, and execute executable/script content. A path must first come from a backend directory listing or native file dialog, is canonicalized immediately before use, and cannot be a Windows device path. UNC/network paths require native-dialog confirmation; merely appearing in a listing is insufficient. A listing resolves its folder once and approves each ordinary entry as that canonical folder plus the entry's name; a reparse point (a link, a junction, a cloud placeholder) is resolved to its target. An entry replaced by a link after the listing resolves elsewhere when opened, so it is refused.

Executable classification is extension-based and includes Windows programs, installers, shortcuts, scripts, control-panel/registry/help/disk-image formats, and other shell-active types such as `.exe`, `.com`, `.bat`, `.cmd`, `.ps1`, `.msi`, `.lnk`, `.url`, `.hta`, `.js`, `.vbs`, `.scr`, `.cpl`, `.reg`, `.chm`, and `.iso`. Such a path is rejected by the ordinary document command and must use the separate execute command. Remote **Open with** downloads to an isolated temporary path and applies the same classification.

On macOS, FTPeach also guards `.app`, `.command`,
`.tool`, `.sh`, `.pkg`, `.mpkg`, `.terminal`, `.workflow` and `.scpt`; Linux adds
`.desktop`, `.AppImage`, `.sh` and `.run`. Matching is ASCII case-insensitive;
Windows shell-active formats, including `.jar`, remain guarded on every host.
On Unix, any execute permission bit on a regular local file also requires the
execute command, even without a recognized extension. A directory's search bits
alone do not make it executable; macOS `.app` bundles are classified by name and
are accepted as configured applications. Remote **Open with** classifies its
final download name without inspecting a local file of the same name, then
rechecks the actual saved file before launch.

The renderer asks `fs_is_executable` which launch command to use. This read
requires the same listed/native-dialog path provenance as opening the file and
grants no launch authority. A failed or malformed classification stops the open;
the selected command still requires its own token and repeats the canonical path
and executable checks, so a permission change after classification cannot bypass
execution authorization.

An **Open with** token covers the whole request: the connection, the remote path, the local file name the download is saved under, its classification, and the canonical program that opens it. The classification comes from that final local name, not the remote one, so `report.cmd.` (saved as `report.cmd`) is confirmed as a script; the confirmation shows the local name when it differs. A request that differs in any field after the token was issued is refused, and the saved file and program are checked again immediately before launch. Appearing in a directory listing does not make a program acceptable: a program joins the backend's trusted list (`trusted_applications.json`, which no renderer command writes) only when picked in the native **Browse** dialog or approved in a confirmation window; until then, opening even a document with it asks first.

When security confirmations are enabled, execution requires a backend-owned confirmation window showing the canonical target, followed by a short-lived token for that exact operation. Vault reset is always confirmed. Users may disable routine security confirmations in settings; command separation, path provenance, canonicalization, token binding, and executable classification still apply, but a compromised main renderer could then request an execution token without an interactive prompt.

The renderer cannot make that decision for the user. `settings_set` refuses to turn security confirmations off or to lengthen or disable the vault idle lock; only the sensitive `settings_set_security` command does, after a backend confirmation window that is shown whatever the confirmation setting says
and requires reauthentication when a vault is configured, with the master password
or Windows Hello where enabled. Strengthening either setting needs no confirmation. A settings import keeps the current protection instead of relaxing it. Once the policy changes, every unused token is withdrawn, and a token issued before the vault was last locked is refused.

The settings dialog asks for that confirmation the moment the switch moves, not when the dialog is saved, and holds the token until then: nothing is written before Save, and declining simply leaves the switch where it was. The confirmation window is written in the language the main window is showing, which the dialog may itself be previewing, so the renderer passes that language with the request; only the shape of a language tag is trusted from there, and the window falls back to English for one it has no translations for.

## Input and resource limits

IPC strings are validated before storage or network use, including host, username, local/remote path, filename, proxy, and textual setting lengths. Imports are read with a 4 MiB ceiling, allow at most 2,000 sites, reject unknown and secret-bearing fields, and are applied only after the complete document validates. Renderer log input is limited to 2 MiB.

FTP control replies are bounded as well, from the greeting on: 256 KiB per reply, in `suppaftp` and in FTPeach's own encoding relay. A server that exceeds it loses the connection and the operation returns `resourceLimit`, without the reply text reaching errors or logs. In active mode the data connection is accepted only from the server's address, so another local program cannot answer the listener first; this is not protection against an attacker who also controls the network path.

Limits apply both per operation and to shared resources. Admission checks bound
concurrency before work starts; streaming and listing checks enforce their budgets
as data arrives. Protocol logs drop excess records with an aggregate notice, and
paused-journal exhaustion returns `cleanupIncomplete`; other resource-budget refusals
normally use `resourceLimit`. These are not interchangeable outcomes. The protocol log's writer queue holds 512 records and its in-memory tail 5,000 records or 4 MiB, with a counter reporting what was dropped and no secret-bearing payload. At most 32 unused authorization grants and 4 open confirmation windows exist at once, 64 connection slots, 16 concurrent SSH terminal sessions (with PTY dimensions bounded to 2..=500 columns and 1..=200 rows, 64 KiB per write, a 128 KiB per-session output window gated by renderer `terminal_ack`, and an 8 MiB per-session local buffer cap that closes only that terminal channel if acks stall so SFTP stays responsive), one proxy test at a time under a 20-second deadline covering the whole connect and handshake rather than the operating system's own timeouts, 4 bridged SOCKS connections, 4 concurrent local listings and 4 probes of a network path. Editor copies are admitted against a disk budget and an age limit before a new one is written.

The SOCKS bridge's connections belong to its accept loop through a `JoinSet`, so closing the bridge stops them.

Remote directory listings are limited to 100,000 entries and 32 MiB of names/text
(`protocol/limits.rs`). WebDAV PROPFIND XML is capped at 8 MiB before full parsing, WebDAV upload bodies stream through bounded buffers with at most 16 admitted bodies, remote paths at 4,096 bytes, filenames at 1,024 bytes, and recursive removal at 40 levels. Limit violations return stable `invalidInput` or `resourceLimit` errors instead of panicking or continuing to accumulate memory.

Protocol events are structured before they reach the renderer. Credential, authorization, token, private-key, and secret-named fields are replaced with `[REDACTED]`; the generic text redactor (`security::redaction`) remains a final barrier on the protocol log, `ftpeach-app.log`, the in-memory flight recorder, and diagnostic exports. Diagnostic bundle `environment.settings` exports only an explicit allowlist of non-secret UI and transfer preferences (never proxy hosts, custom paths, site records, or credentials). Redaction does not make diagnostics anonymous: server hostnames, IP addresses, user-selected local paths, and remote names may remain. Users should review diagnostic bundles before sharing them.

Vault unlock attempts are throttled as described in [The vault and the master password](#the-vault-and-the-master-password).

## Explicitly accepted risks

### Plain FTP

FTP without TLS remains for compatibility. Credentials, commands, and file contents are transmitted without encryption and may be read or modified in transit. Use FTPS or SFTP for sensitive data.

### `allowInvalidCert`

This option supports deliberately trusted local and legacy servers with self-signed or invalid certificates. It disables TLS peer authentication and makes MITM difficult to distinguish from the intended server. Enable it only when the network and server are consciously trusted.

### System protection

System protection is the default because it needs no master password and cannot lock the user out. DPAPI ties the secrets to the Windows account, which protects copied files but not the account itself: any process or person acting as that user can decrypt them. Users who need more choose enhanced protection.

### External applications

The user explicitly passes an untrusted file to another application. FTPeach does not sandbox the editor and cannot guarantee deletion of copies created by it.

### Full local file manager

The application is not restricted to folders selected through a native dialog. This is an intentional feature with broad access to user files. Backend invariants protect critical system and application-owned targets, but a user can still confirm deletion of an ordinary file by mistake.

### Authorized main renderer

The capability ACL prevents arbitrary windows and ungranted Tauri plugins from reaching sensitive commands, and operation tokens prevent reuse or target substitution. It does not make JavaScript in the authorized `main` window harmless. Operations without mandatory backend confirmation, including ordinary file management, can still be initiated after a renderer compromise. Strict CSP, dependency review, Rust-side validation, protected paths, and narrow command permissions are the compensating controls.

### Process-local throttling and limits

Vault throttling and resource ceilings prevent straightforward parallel KDF exhaustion and unbounded single-response allocation. They are not an account-wide lockout or global traffic quota: restarting the application resets attempt history, and repeated bounded operations can still consume CPU, disk, memory, or network capacity.

### System unlock and platform trust

System unlock trusts the current OS account and its platform authentication provider (Windows Hello and the Microsoft Platform Crypto Provider on Windows, or LocalAuthentication and Keychain on macOS). Loss or reset of that platform credential disables convenience unlock but does not replace the master-password recovery path. Malware acting as the signed-in user or code executing inside the FTPeach process remains outside this protection.

### RSA SSH client keys

RSA private-key authentication remains available for compatibility through `rsa` 0.10.0 via `russh` 0.65.2, which RustSec lists as patched for `RUSTSEC-2023-0071`. FTPeach still recommends Ed25519 for new SSH keys and warns when an RSA private key is selected. Key material is never logged or returned by ordinary IPC. Remaining dependency exceptions and review deadlines are tracked in [`rust-advisories.md`](rust-advisories.md).

## Rules for future changes

See [file operation safety](transfer-safety.md) for protected Windows path identity,
replacement, directory move and remote staging policies, with regression test references.

- Grant specific `allow-*` permissions rather than `*:default`.
- Validate every new source of remote names as a path segment before UI or filesystem use.
- Implement canonical, protected-path, and reparse-point guards in Rust for every destructive local operation.
- Never log passwords, authorization headers, private keys, or their contents.
- Route new logging subsystems through shared redaction.
- Require a security review and regression test for updater endpoint, CSP, secret-storage, or host-key-policy changes.

## Vulnerability reporting

Use the repository's private vulnerability reporting as described in [`../.github/SECURITY.md`](../.github/SECURITY.md). Do not publish exploits, credentials, or technical vulnerability details in an ordinary issue.

## Verification limits

The [guarantee matrix](transfer-safety.md#guarantee-matrix) maps the file-safety guarantees to executable tests, and [How releases are verified](release-trust.md#how-releases-are-verified) lists what else a release is checked by. Protected-path checks cover ordinary/extended drive paths, case, missing suffixes and available UNC aliases; they do not establish resistance to an external process replacing ancestors during a path-based commit. A passing mock test does not establish real server rename semantics or TPM behavior.
