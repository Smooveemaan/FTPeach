# SFTP connections

Use SFTP when your provider gives you SSH file access. You can sign in with an
account password or a private SSH key. SFTP is a different connection type from
FTPS: select the one your server actually provides.

<!-- verified-by: pr test/component/file-browser/connectionBar.test.tsx::key authentication clears the password and warns for a selected RSA key -->
<!-- verified-by: pr src-tauri/src/protocol/sftp_tests.rs::local_server_pins_reuses_and_rejects_changed_host_key -->

## Before you connect

Ask your provider or server administrator for:

- The server hostname or IP address and its SSH port.
- Your username and whether the account uses a password or a key.
- The server's expected host-key fingerprint, given to you some other way than
  over this connection.
- The folder you should work in and whether you may upload or replace files there.

Three different secrets or identities can be involved:

| Item | What it is for |
| --- | --- |
| Account password | Signing in to the server as your username. |
| Your private key and its passphrase | Proving your account identity instead of using the account password. The passphrase unlocks the key file. |
| Server host-key fingerprint | Checking that the server is the one you meant to reach. This is not your account's SSH key. |

> [!WARNING]
> **Keep your private key on your computer.** Give the administrator the matching
> public key when arranging access, not the private file or its passphrase.

<!-- verified-by: pr test/component/file-browser/connectionBar.test.tsx::key authentication clears the password and warns for a selected RSA key -->
<!-- verified-by: pr test/component/platform/securityConfirmation.test.tsx::host-key confirmation shows the actual and pinned fingerprints -->

## Connect with a password

1. Open the source menu at the top of a pane and choose **Server**.
2. Choose **SFTP** in the protocol selector.
3. Enter **Address** and **Username**. The suggested port is **22**; enter a
   different **Port** if your provider specifies one.
4. Leave **Log in with SSH key** off and enter your account **Password**.
5. Select **Connect**, then [verify the server](#verify-the-server) if prompted.

[![SFTP selected in the connection form, with address, port, username and password fields.](../../site/images/guide/connection.png)](../../site/images/guide/connection.png)

<!-- verified-by: pr test/component/file-browser/paneSourceSwitcher.test.tsx::the source selector opens a server form and returns to the computer -->
<!-- verified-by: pr test/component/file-browser/connectionBar.test.tsx::switching protocol empties a default port and keeps a custom one -->
<!-- verified-by: pr test/component/file-browser/connectionBar.test.tsx::blank addresses block connecting inline with focus and disable saving until filled -->

## Connect with an SSH key

First arrange for the matching public key to be authorized for your server
account. Selecting a file in FTPeach does not grant that account access.

1. Choose **SFTP** and enter the same address, port and username as above.
2. Turn on **Log in with SSH key**. This replaces the password field with the
   key controls and clears the account password from the form.
3. Select the key-shaped **Key file** button and choose your private key file.
   Do not choose its public `.pub` file.
4. Enter the key's **Passphrase** if it has one; otherwise leave that field empty.
5. Select **Connect**, then check the server fingerprint if prompted.

[![SFTP key authentication enabled, showing the Key file button and Passphrase field.](../../site/images/guide/sftp-key.png)](../../site/images/guide/sftp-key.png)

The key button opens a file picker. On an installed copy it starts in your
`.ssh` folder when that folder exists; on a portable copy it prefers the
portable `keys` folder first. The passphrase belongs to that file, not to your
server account or the FTPeach password vault.

<!-- verified-by: pr test/component/file-browser/connectionBar.test.tsx::key authentication clears the password and warns for a selected RSA key -->
<!-- verified-by: pr src-tauri/src/commands/dialog.rs::key_picker_prefers_portable_keys_then_home_ssh -->

### Choosing a key file

FTPeach can read OpenSSH private-key files containing **Ed25519**, **RSA** or
**ECDSA P-256** keys, including passphrase-protected files. OpenSSH is the file format; Ed25519,
RSA and ECDSA are key types. A filename extension alone does not identify either.
An OpenSSH private-key file starts with `-----BEGIN OPENSSH PRIVATE KEY-----`.

<!-- verified-by: pr src-tauri/src/protocol/sftp_tests.rs::openssh_private_keys_load_with_and_without_a_passphrase -->

For a new key, prefer Ed25519 when your administrator supports it. FTPeach
shows a warning when it recognizes a selected RSA private key because RSA
signing has a known timing weakness. The warning is not a rejection of the key.

<!-- verified-by: pr test/component/file-browser/connectionBar.test.tsx::key authentication clears the password and warns for a selected RSA key -->

If your supplied key cannot be read, confirm its format and passphrase with
the administrator. Renaming its extension does not convert it. Keep the
original if you export a copy in another format.

## Verify the server

On a first connection, the default settings stop sign-in until you confirm the
server's host key. Compare the offered fingerprint with the one supplied by your
administrator. If it matches, choose **Trust this server**; FTPeach retries the
connection. If you cannot verify it, cancel and ask the administrator first.

<!-- verified-by: pr src-tauri/src/protocol/sftp_tests.rs::local_server_pins_reuses_and_rejects_changed_host_key -->
<!-- verified-by: pr test/unit/file-browser/paneSessionLifecycle.test.ts::a first sighting is trusted without an expected fingerprint, and a declined one stops -->
<!-- verified-by: pr test/unit/file-browser/paneSessionLifecycle.test.ts::the connect retried after trusting a key keeps the bookmark and its saved password -->

A later change to the host key stops the connection too. The confirmation shows
the previously trusted fingerprint and the newly offered one. A server reinstall
can explain a change, but do not assume that is the cause. Verify the new
fingerprint independently before choosing **Trust the new key**.

<!-- verified-by: pr src-tauri/src/protocol/sftp_tests.rs::local_server_pins_reuses_and_rejects_changed_host_key -->
<!-- verified-by: pr test/component/platform/securityConfirmation.test.tsx::host-key confirmation shows the actual and pinned fingerprints -->
<!-- verified-by: pr test/unit/file-browser/paneSessionLifecycle.test.ts::a refused host key is answered by the backend window, then the connect is retried -->

## Use the SSH terminal

SFTP panes include a terminal button beside **Save Connection**. It is available
only for SFTP connections; FTP, FTPS and WebDAV panes leave it disabled.

[![SFTP pane with the terminal button active and the Terminal panel open below the file list.](../../site/images/guide/ssh-terminal.png)](../../site/images/guide/ssh-terminal.png)

The active terminal button in the pane header toggles the **Terminal** dock below
the file list.

- On a connected SFTP pane, select the terminal button to open or hide the
  **Terminal** dock in the lower half of the pane. It opens a shell over the
  same SSH session as your file listing.
- On a disconnected SFTP form, selecting the terminal button connects to the
  server and opens the terminal as soon as SFTP signs in.
- Drag the divider above **Terminal** to resize the split (double-click it to
  return to an equal split), or use the terminal header buttons to collapse,
  maximize or close the shell. Switching tabs keeps the shell running until you
  close it or disconnect the pane.
- In an SFTP bookmark, turn on **Open SSH terminal automatically on connect** so
  opening that bookmark starts SFTP and the SSH terminal together.
- If the server is configured for SFTP only and refuses interactive shells, the
  terminal shows a notice while SFTP file browsing and transfers continue
  normally.

<!-- verified-by: pr test/component/terminal/terminalIntegration.test.tsx::ConnectionBar enables terminal button only for SFTP and invokes connect-with-terminal -->
<!-- verified-by: pr test/component/terminal/terminalIntegration.test.tsx::PaneSourceSwitcher shows active terminal toggle when connected via SFTP and disables it for WebDAV -->
<!-- verified-by: pr test/component/terminal/terminalIntegration.test.tsx::TerminalPanel supports split -> collapsed -> maximized -> closed and survives tab unmount/remount -->
<!-- verified-by: pr test/component/terminal/terminalIntegration.test.tsx::siteConnectPane auto-opens terminal for SFTP bookmarks with openTerminalOnConnect and disconnect closes it -->
<!-- verified-by: pr src-tauri/src/terminal/tests.rs::sftp_and_pty_multiplex_on_one_ssh_session_with_resize_and_exit -->
<!-- verified-by: pr src-tauri/src/terminal/tests.rs::shell_refusal_reports_structured_outcome_without_breaking_sftp -->

## When SFTP does not connect

| Message | What to check |
| --- | --- |
| Incorrect username or password | Confirm the username and whether the account expects a password or a key. For key login, ask whether the matching public key is authorized for that account. |
| Couldn't read the key — the file is corrupted or the passphrase is incorrect. | Select the private file again, check its format and use its passphrase rather than the account password. |
| The key or certificate file was not found | The file may have moved or its drive may be unavailable. Select it again from its current location. |
| The server's host key has changed, so FTPeach didn't connect. | Follow the fingerprint checks above before trusting a replacement key. |
| The server and FTPeach have no SSH algorithm in common. | Ask the administrator to check the server's SSH configuration and compatibility. |
| The server refused the connection. Check the address and port. | Confirm the SSH port, server availability and any VPN or network access requirements. See the [connection checklist](troubleshooting.md#i-cannot-connect). |
| The server isn't responding. Check the address, port and network. | Check that the server is running and reachable on the SSH port, and check any firewall or VPN rules. See the [connection checklist](troubleshooting.md#i-cannot-connect). |

<!-- verified-by: pr test/unit/platform/errorMessages.test.ts::friendlyError localizes every structured command error code -->
<!-- verified-by: pr src-tauri/src/protocol/sftp_tests.rs::openssh_private_keys_load_with_and_without_a_passphrase -->

## Once connected

Open the folder your provider named, then try a small file using
[Your first transfer](getting-started.md). If signing in works but a file
operation is denied, check the folder and account permissions with the
administrator; signing in does not mean you can write to every folder.

For repeat connections, [save a bookmark](connecting.md#save-a-connection-you-will-use-again).
If you carry keys on a removable drive, read about [portable key files](portable.md#key-and-certificate-files).
For editing files directly from a server pane, see [Editing remote files](editing.md).
