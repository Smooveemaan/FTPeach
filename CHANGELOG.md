# Changelog

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow SemVer.

## [Unreleased]

### Added

- "Preserve file modification timestamps" in Settings > Transfers (on by default) keeps original
  modification times on downloads, native drag-out, local and server-to-server copies, and uploads
  to SFTP and MFMT-capable FTP/FTPS servers.
- Smart name conflict policies under Settings > Transfers > On name conflict > Overwrite ("Always",
  "If newer", and "Newer or different size"), unified side-by-side Source and Destination
  comparison with exact seconds and size/date highlights in the conflict dialog, folder merge mode
  selector ("Keep existing", "Overwrite if newer", "Overwrite all"), and verified "Resume" when an
  incomplete FTPeach transfer exists.

### Changed

- Manage Bookmarks opens as a split tree-and-inspector dialog with a Bookmarks / Local Paths
  switcher, nested folders, Ctrl/Shift multi-selection for drag-and-drop, and inline tree search.
- The Bookmarks menu and pane bookmark switchers show nested bookmark folders.
- Permanent remote delete confirmations show the server name and folder path.
- Quitting or installing an update asks before stopping paused transfers, and switching a
  connected pane's source asks when transfers, an SSH terminal, or edited server files are active.

### Fixed

- Installing a downloaded update from the status bar asks before interrupting running or paused
  transfers or unsynced edits.
- On macOS, right-dragging files opens the Copy/Move menu, and dragging local files onto another
  volume on macOS or Linux copies by default instead of moving.
- Right-clicking a file with two Computer panes shows "Copy to other pane" instead of "Upload to
  other pane".
- The disabled Pause button in the toolbar and Transfers header mentions WebDAV only for WebDAV
  uploads, showing a general message for local and server-to-server copies.
- The pane terminal button shows "Expand terminal" while the SSH terminal is collapsed, Settings >
  Shortcuts labels both "New connection" entries with their pane side, and the WebDAV "Allow
  unencrypted sign-in" hint accurately describes same-host `https://` redirects.

## [0.8.5] - 2026-12-22

### Added

- "Compact rows in Transfers" in Settings > Transfers (or "Compact rows" in the Transfers header
  context menu) shows single-line transfer rows with full details in tooltips.
- The Transfers header and Transfer menu let you retry all failed or cancelled transfers at once,
  and finished, failed, or cancelled rows can be removed one by one (thanks @korenivsky).
- Right-clicking a local or server folder offers "Properties…" to count its subfolders, files, and
  total size, with live progress and a Cancel button.
- Right-clicking one or more folders offers "Calculate size" to show their sizes directly in the
  Size column and sort by size.
- Turn off "Folders always on top" in Settings > Interface or a file pane's column header menu to
  sort folders and files together.
- On macOS, Computer panes offer a "Date added" column matching Finder (thanks @korenivsky).

### Changed

- The log records connection drops and automatic reconnects for browsing and transfers.
- FTPeach asks about file and folder conflicts together before transfers start, and folders offer
  "Merge without replacing", "Create a copy", and "Apply to all remaining conflicts".
- Failed transfers combine into one error strip with "Show in Transfers" (and "Retry All" when the
  Transfers panel is hidden) instead of stacking one error per file.
- Pause, Resume, and Stop buttons also appear in the Transfers header.
- "Clear Completed" removes only completed and cancelled rows; use "Clear Failed" or "Clear All" in
  the Transfers header or Transfer menu to clear failed rows or all completed, cancelled, and
  failed rows together.
- Transfers show "Waiting…" instead of `0 B/s` while waiting for the server, and transfer timeouts
  name the affected file.
- Error strips show when each error occurred, and finished, failed, or cancelled transfers show
  their completion time in tooltips.
- Each file pane shows its own summary bar with item counts, file sizes, and selection totals
  instead of counts in the status bar (thanks @korenivsky).
- File panes and Manage Bookmarks sort numbered names naturally (`file2` before `file10`), and
  items with the same date, size, or type sort by name.

### Fixed

- A single failed transfer no longer disconnects the server pane, and a dropped browsing connection
  reconnects automatically when you browse or retry (thanks @korenivsky).
- Interrupted uploads clean up their temporary server files even if the browsing connection drops,
  and remove any remaining ones on the next connection (thanks @korenivsky).
- On Windows, dragging the title bar works after double-clicking it to maximize or restore.

## [0.8.4] - 2026-12-17

### Added

- Server files opened in another application can upload saved changes automatically, in Settings >
  Transfers ("Edited server files") or per file in "File changed" (thanks @FilipePSSouza).
- Flatpak packaging (`com.ftpeach.FTPeach`) for Flathub, using Linux desktop portals for Trash,
  opening files, revealing folders, notifications, session lock, and sleep inhibition.

### Changed

- Dragging a remote folder to Finder on macOS downloads files in parallel, applies the macOS
  quarantine mark to folders, and keeps existing destination files intact.

### Security

- Switching from "Enhanced protection" back to "System protection" always requires the master
  password instead of Windows Hello or Touch ID.

### Fixed

- Heavy output in the built-in SSH terminal no longer stalls SFTP browsing, `Ctrl+C`, or closing
  the terminal.
- FTP listings with ACL or SELinux markers and WebDAV folders with inaccessible entries or
  same-origin path redirects open without failing the listing.
- Dragging files with the same name from different folders into FTPeach transfers every file
  instead of dropping duplicates.
- Resetting the vault with `RESET` works even when failed unlock attempts are temporarily
  throttled.
- The Linux window keeps its saved size across restarts instead of growing by its shadow border.
- The Transfers and Log panels keep their saved heights when the window starts hidden on Wayland.

## [0.8.3] - 2026-12-15

### Changed

- Folder transfers upload and download multiple files in parallel, keep the server pane usable while
  scanning, and start the next queued folder as soon as another finishes.
- Large local folders stay responsive when starting batch transfers, dragging files out, or
  auto-fitting columns, and long local copies no longer delay remote downloads.
- Moving multiple local files or folders to the Recycle Bin or Trash runs as one batch action (a
  single Undo in Windows Explorer).
- The window opens directly in your saved language, Interface scale, and pane layout with faster
  local folder loading, and pending Windows updates launch the installer before the main window
  opens.
- Closing or minimizing the window responds immediately, and hiding FTPeach to the tray on Windows
  reduces background memory usage.

### Fixed

- Hiding the window to the tray with "Save the session on exit" turned off no longer clears saved
  tabs.
- Quitting while a remote listing or transfer is stalled no longer leaves FTPeach running in the
  background.
- Opening the drive list on Windows no longer stalls when a mapped network drive is unreachable.

## [0.8.2] - 2026-12-09

### Changed

- New profiles start in the System theme so FTPeach follows the operating system's light or dark
  appearance.

### Fixed

- The window opens directly in the saved Light or System theme and color scheme without flashing
  dark first (thanks @FilipePSSouza).
- Switching themes or color schemes transitions with a faster, smoother crossfade across the
  interface and Windows window border.

## [0.8.1] - 2026-12-08

### Added

- Press `Ctrl+1` or `Ctrl+2` (`Cmd+1` or `Cmd+2` on macOS) to focus the left or right pane,
  including from the built-in SSH terminal.
- The Transfers header shows overall progress while transfers are active or paused, with optional
  Files, Size, Speed, and Remaining details in Settings > Transfers or the header context menu.

### Changed

- Both panes fit in a narrower window, with connection actions grouped in the server pane's
  More menu when space is tight.
- The menu bar, toolbar, and path bar use arrow keys within a single Tab stop; on Windows and
  Linux, `Alt` toggles the menu bar and `Escape` returns focus to the workspace.
- Error strips stack multiple messages with Previous and Next buttons and expand when you drag
  the top edge.
- The Transfers panel hides the Transferred column by default, fits two rows at the default height
  (matching Log), uses plain status labels, and keeps row Pause/Retry and Stop in fixed slots.
- Toolbar retry shares the Pause/Resume button slot so Stop stays in place and repeated clicks on
  Stop do not restart transfers.
- Interface scale in Settings > Interface uses uniform 10% steps from 80% to 150%.
- Switching themes or color schemes (including automatic System switches) transitions colors
  smoothly across the interface and Windows window frame without blocking controls.
- Checkboxes, radio buttons, number steppers, dialog headers, the Settings sidebar, and close or
  search-clear buttons use cleaner styling with higher contrast in light themes.

### Fixed

- Choosing "Create a copy" when moving a folder between two server panes writes to the numbered
  copy instead of the existing folder.
- The built-in SSH terminal reports startup failures so you can retry without restarting FTPeach,
  keeps accepting input after a failed write, and uses readable colors in the light theme.
- The macOS installer shows where to drag FTPeach by placing it next to the Applications folder.
- Collapsed Transfers, Log, and SSH terminal panels keep a single-pixel seam, overlay scrollbars do
  not clip against panel edges, and open menus stay clear of the menu bar.
- Copy, Search, dialog titles, and newer color scheme names appear translated across 24 languages.
- Unknown or retired keys in stored settings no longer block saving unrelated settings.
- On Windows, pinned taskbar icons refresh after an in-place update.

## [0.8.0] - 2026-12-04

### Added

- The taskbar or Dock icon shows transfer progress and paused or error states, and requests
  attention when transfers finish in the background.
- The bookmark and local path managers can create folders directly from the Folder picker and offer
  24 icons and 24 colors. Clicking New Folder again keeps the open name field in place.
- Inline error strips include a Copy button so pane and connection error messages can be copied in
  one click.
- When an update is ready, the system tray or menu bar menu includes an "Install update" item that
  confirms before closing active transfers or unsaved remote edits.

### Changed

- Finished transfer batches send one immediate summary notification (combining delivered files and
  failures when both occur) and stay quiet while any FTPeach window is focused.
- When a saved local folder is unavailable on startup, FTPeach opens your home folder and shows a
  notice.
- The bookmark and local path editor validates fields when you press Save and moves focus to the
  first error.
- "Color scheme" replaces Clay, Cocoa, and Burgundy with Emerald, Ruby, and Storm (saved removed
  schemes fall back to Peach) and raises contrast across light themes.
- Destructive and file-conflict dialogs place initial focus on the safe action and show descriptive
  titles.
- Lists, dialogs, and menus use overlay scrollbars that appear while scrolling or hovering the edge
  without shifting content.
- On macOS, the app icon and `.dmg` installer use the dark Peach theme.

### Fixed

- Bracketed IPv6 addresses (such as `[::1]`) work for FTP, FTPS, SFTP, and proxy connections.
- Opening an FTP folder that exceeds the listing limit keeps the connection open, and slow
  non-UTF-8 FTP servers close cleanly for reconnect.
- On Windows, moving local files or folders to the Recycle Bin reports cancelled or blocked
  deletions, refuses silent permanent deletion when the Recycle Bin is unavailable, and supports
  paths longer than 260 characters where Windows allows recycling them.
- On Windows, brief file locks no longer turn settings or bookmark files permanently read-only, and
  persistent locks report the file as in use.
- On macOS and Linux, concurrent local file operations detect conflicting paths across symlinks and
  case-insensitive macOS folders.
- Native file and folder pickers stay modal above the FTPeach window and open only one picker at a
  time.
- Saving a WebDAV connection as a bookmark keeps its URL port instead of saving port 21, and
  restoring or reopening an SFTP tab with "Open SSH terminal automatically on connect" opens its
  terminal.
- Turning off both "Show security confirmations" and "Confirm a new SSH server key" in Settings >
  Security no longer prompts to confirm the first switch again on Save.
- Enabling Windows Hello or Touch ID no longer blocks other vault actions, bookmarks without saved
  passwords can be deleted while the vault is locked, and clearing a system-stored password removes
  its saved-password indicator.
- Pressing `Escape` closes the topmost menu, confirmation step, or dialog one level at a time, and
  submenus stay inside the window bounds.
- On macOS, the menu bar icon renders at native Retina scale.

## [0.7.1] - 2026-11-30

### Added

- Transfers started by dragging from a server to Finder on macOS show their destination and can
  be paused, resumed, and retried.

### Security

- SFTP key exchange and signature verification on x86-64 processors with AVX-512 use the fixed
  Curve25519 implementation.

### Fixed

- Uploading files on macOS and Linux no longer fails with "The file changed while it was
  uploading" when only file metadata changes while the contents stay intact.
- Stopping or pausing a drag-out download on macOS no longer shows a Finder error dialog, and
  failed drag-out downloads report the actual transfer error.
- Status-bar item counts and pane selections follow the visible list when hidden files are off or
  a search filter is active.
- "Default folder for Computer" and "Log folder" in Settings stay on one line with their labels
  on macOS.
- Sliders in Settings keep a fixed track width when moved to shorter values on macOS.
- Color swatches in the "Color scheme" list in Settings keep their full width without clipping
  scheme names.
- Typing a password or passphrase in the bookmark editor is no longer cleared when switching
  windows or opening a file picker; only revealed saved passwords hide when the window loses focus.
- Application menu commands and shortcuts on macOS stay disabled while a modal dialog is open.
- WebDAV uploads rejected early by the server report the server's error instead of a lost
  connection.
- System I/O errors on macOS and Linux are no longer misreported as permission or missing-file
  errors.
- Built-in SSH terminals that exit immediately or lose their connection release their slots cleanly
  instead of hanging or exhausting the terminal limit.
- On Windows, closing FTPeach hides the window immediately and exits cleanly, restoring from the
  tray or taskbar re-enables the window reliably, and saved window positions stay reachable across
  mixed-DPI displays.
- On Linux, the main window's rounded corners render cleanly without square background artifacts.
- On Windows, a manually re-downloaded update stays ready in the status bar after restart, and
  portable updates wait for the previous copy to finish exiting before opening.

## [0.7.0] - 2026-11-26

### Added

- macOS 13.3+ support (signed and notarized universal `.dmg` for Apple Silicon and Intel).
- 64-bit Linux support (`.deb` and `.AppImage`).
- Built-in SSH terminal for SFTP panes: resize, collapse, maximize, or move it to the other pane
  without reconnecting, and optionally open it automatically on connect in bookmark settings
  (thanks @endlessnights).
- Right-clicking a pane's connection button offers Connect, Disconnect, Copy connection address,
  and Copy SSH fingerprint.
- Separate "File list size" and "Terminal font size" sliders in Settings → Interface, plus keyboard
  shortcuts and `Ctrl`/`Cmd` + mouse wheel zoom.
- Settings button on the toolbar and a "User Guide" link in the Help menu.
- "Open with…" shows the same application submenu for local and remote files.
- "Write extended diagnostic log" in Settings → Logging records detailed window, protocol, and
  transfer diagnostics, turns off automatically after 24 hours, and shows a clickable status-bar
  icon while active.

### Changed

- Settings stays open after Save; Close dismisses the dialog and asks before discarding unsaved
  changes.
- The SFTP key file picker starts in `~/.ssh` when it exists on installed copies.
- Import Settings asks whether to import saved passwords on the first step and shows Cancel and
  Import in one footer row on the file password step.
- Export diagnostic bundle includes an environment summary and recent redacted application events
  alongside the logs.
- Translations updated.

### Fixed

- Active transfers show their speed when progress updates arrive two or more seconds apart.
- Stopped transfers keep their last progress percentage, or show 0% when the total size is
  unknown.
- Retrying a stopped folder transfer checks for conflicts with files already at the destination.
- FTP uploads that run out of server space report a full disk instead of a lost connection.
- Files dragged out of FTPeach can be dropped back into its panes during the same drag.
- Switching an unlocked vault to system protection asks for confirmation without requesting the
  master password again.
- Viewing a saved bookmark password no longer warns that a new password will be saved.
- Editing or deleting a local-path bookmark no longer asks to unlock the password vault.
- Unlock Vault opens in front of Import Settings when needed and skips prompting if the vault is
  already unlocked.
- The notice shown when a password cannot be saved uses the error text color.
- Scrolling log messages no longer overlap the log toolbar, and dragging files across the log no
  longer selects its text.
- Clicking any control dismisses open tooltips immediately, and right-clicking shows only FTPeach's
  own context menus.
- Changing the interface scale no longer unmaximizes a maximized window.
- Restarting a portable copy on Windows waits briefly if the previous instance is still closing.

## [0.6.1] - 2026-11-05

### Added

- When a file name conflicts, you can keep both files by creating a numbered copy. Choose separately
  for each conflict or apply one choice to all remaining conflicts (thanks @endlessnights).
- The Computer pane’s right-click menu lets you show a file or folder in File Explorer.

### Changed

- The server pane remembers your last selected protocol for new connections, including after
  restarting FTPeach (thanks @endlessnights).
- The Ember color scheme is renamed to Amber. If you used Ember, select Amber to restore it.
- Transfer errors appear while other transfers continue. Up to three separate error messages can
  stay visible at once.
- If a password cannot be saved, the error message explains how to set up master-password protection.

### Fixed

- Errors when reading or saving the password vault appear in the selected interface language.
- Downloads to the root of a Windows drive correctly detect existing files.
- Retrying a transfer no longer repeats its previous error notification.
- Failed folder transfers no longer show an incorrect count of failed files.
- Minimizing the window no longer triggers notifications for transfers that finished while it was
  active.
- Application menus fit inside narrow windows in every interface language.
- Dialogs respond to the first press of Escape or Enter.
- On Windows, FTPeach stops preventing sleep when transfers finish or you turn off the setting.
- “Show FTPeach” closes the tray menu and restores the window reliably.

## [0.6.0] - 2026-10-25

### Changed

- Saved servers are called bookmarks in every message, in every language, not sites or saved servers.
- A local folder with many thousands of files opens faster.
- The password vault is kept in a new file. Your saved passwords move there the first time you unlock it; after that FTPeach 0.5 cannot open it.

### Security

- WebDAV over plain HTTP no longer sends your user name when you create a folder that already exists, unless you allowed sign-in without encryption.

### Fixed

- A bookmark that signs in with a password no longer fails with "The key or certificate file was not found" because of a key or certificate file chosen once and deleted since.
- If turning on the master password fails, for example on a full disk, you can try again without deleting files by hand.
- A damaged password vault no longer blocks Settings → Security: **Start over** sets its remaining file aside, and protection can be set up again.
- An FTP upload set not to replace files no longer replaces a file another program saved under the same name at the last moment.
- Copying a folder or reading an SFTP key file no longer reports the wrong reason for an error because of a name in the path, such as "Authentication failed" for a folder named 2401.
- A vault file that cannot be read or saved is no longer reported as a wrong master password, and no longer makes you wait before the next try.
- Importing settings now applies all of them at once, including the log's date format and turning off writing the log to a file.
- While a file is being copied from one server to another, FTPeach no longer lets you delete, rename or overwrite that file in another tab, as it already did for folders.
- A file that changes on the server while it is downloading no longer replaces your copy with a mix of the two versions: FTPeach says the file changed and keeps the one you had.

## [0.5.1] - 2026-10-21

### Security

- FTPS connections no longer trust certificates issued through the withdrawn emSign intermediates.

### Fixed

- The portable version updates itself again.
- Bookmark names show the lower parts of letters such as `g` and `y` in Manage Bookmarks.
- Letters such as `www` no longer join together in folder paths.

## [0.5.0] - 2026-10-19

### Added

- Twenty color schemes in Settings → Interface.
- Settings export can include saved passwords, protected by a password you choose. Older versions
  can't import such a file.
- Right-clicking the title bar opens the window menu.

### Changed

- Error messages are shorter, clearer and in your language.
- Double-clicking follows the double-click speed set in Windows.
- "Move to…" is now called "Move to folder…".
- The folder merge confirmation says which files will be replaced and which will be kept.
- Clicking the "transfers finished" notification brings the window back, also from the tray.
- An update that failed to install is offered in the status bar instead of being retried at
  every start.
- Folder links and junctions show as folders but aren't opened.
- Menus show keyboard focus and scroll evenly.
- Deep folders upload faster over WebDAV.
- Translations updated.

### Security

- A security confirmation stays above FTPeach only, and the main window waits until it is answered.
- In active FTP mode, FTPeach waits for the server's data connection only on the network it uses
  to reach that server.

### Fixed

- A file another program changes during upload no longer reaches the server half old, half new.
- A stopped or interrupted upload, or copy between servers, removes its temporary file from the
  server.
- An interrupted replacement puts the previous file back, even after FTPeach is restarted.
- Transfers cut off by a lost connection can be retried after reconnecting.
- Stopping a transfer on a server that stopped answering takes seconds, not half a minute.
- An upload whose connection broke just as the server saved it shows as done.
- A download that a virus scanner opens as it finishes still completes.
- A download that received nothing leaves no `.ftpeach-resume.json` behind.
- A paused download whose file another program holds is no longer started over.
- When a copy between two servers loses its source, that pane shows as disconnected.
- Copies on this computer appear in Transfers.
- Skipped files are counted as not transferred, and a cut selection stays available to paste.
- Deleting server files whose names differ only in letter case works.
- FTPS connections to some servers, such as IIS, no longer stall until they time out.
- A full disk no longer empties settings or other saved data.
- A damaged settings or bookmarks file no longer stops later changes from being saved.
- Importing settings from a file another program has open says the file is in use.
- A downloaded update installs instead of being downloaded again.
- **Delete** on a network share or a removable drive asks before deleting for good.
- A folder opened just after FTPeach starts no longer jumps back to another folder.
- Refresh shows what the folder holds now, also while it is loading.
- After typing a path and pressing Enter, the keyboard works in the file list.
- A file list that refreshes keeps the keyboard position and the selection.
- Creating a folder no longer recreates its parent if that was moved or deleted.
- Some programs that couldn't open a file from FTPeach now can.
- In the portable version, a log folder inside the program folder keeps working after it is moved.
- A wrong master password in a security confirmation says the password was not accepted.
- With Minimize to tray on, every way of minimizing goes to the tray.
- The window buttons no longer stay highlighted after the pointer leaves them.
- The window opens at the size it was left at instead of growing taller at every start (#5,
  thanks @goldkeyber112).
- At a larger interface scale the window can no longer be made too small for the file lists.
- Screen readers say whether a menu item is on, read the warning shown next to plain FTP, and no
  longer call a tab being renamed unavailable.
- Settings shows English when the saved language is one FTPeach doesn't have.

## [0.4.0] - 2026-10-05

### Added

- A portable version: unpack the zip and run it. Settings, bookmarks, passwords, keys and
  certificates stay in its folder, and it updates itself.
- The right-click menu has Cut, Copy, Paste and Open, and sends files to the other pane.
- The "…" in the path bar opens a list of the folders it hides.
- Page Up and Page Down move through the file list a screen at a time; with Shift they select.
- A folder in Transfers shows the file it is on and how many of its files are done.
- A lock button on the toolbar locks and unlocks the vault.
- Showing a saved password and other actions that ask for the master password accept Windows
  Hello where it is enabled.
- Settings → Logging can write the log files to a folder of your choice.
- Nine more colors for bookmarks.

### Changed

- Ctrl+N starts a new connection in the left pane and Ctrl+Shift+N in the right one.
- Open with… shows the Windows list of programs to choose from.
- The right-click menu follows the order of the Windows Explorer menu.
- Concurrent transfers in Settings can be set up to 128 instead of 10.
- Duplicate in Manage Bookmarks makes the copy at once, named "Name (2)", and works while the
  vault is locked.
- Help → Report an Issue lets you choose a bug report, a feature request or a translation fix.
- The FTPeach and tray icons are the peach without the square background.
- The languages in Settings are in alphabetical order of their own names.

### Security

- Downloading a folder or dragging a file to Explorer refuses a name like `d:name`, which
  Windows would have saved outside the folder you chose.
- Moving a saved password from an FTPS bookmark to plain FTP is marked as less secure.
- Locking the vault from Settings hides a password shown with the eye button.

### Fixed

- When the connection to a server is lost or refused, the pane says so and offers to connect
  again, instead of still looking connected.
- A full server, a missing key file, a link, a network folder or a failed active FTP mode each
  get their own message, instead of "An unexpected error occurred" or "You don't have permission".
- Proxy errors, tests and settings behave as expected.
- A folder of thousands of small files uploads much faster.
- Folders of more than 10 000 files and paths longer than 260 characters work.
- Pausing, resuming and stopping transfers no longer fails, hangs or leaves partial files behind.
- Downloads no longer hold up other transfers and file actions.
- Transfers, notifications and the Concurrent transfers limit count and start files correctly.
- Opening a server file that is already open in another program reuses the same copy.
- Renaming a file to the same name in other letter case works on FTP and SFTP servers.
- Panes keep their folder and selection while a transfer runs or the folder refreshes.
- Dragging files in from Explorer no longer freezes the window or shows the wrong cursor.
- Bookmarks keep their passwords, ports and start folders when edited, and the vault locks on time.
- In Arabic and Hebrew, sizes, dates and file names read correctly.
- Column dragging, F2 rename, Ctrl+A and the selection rectangle behave as in Explorer.
- The translations were corrected in every language.

## [0.3.0] - 2026-09-27

### Added

- Open with… asks which program to open the file with, instead of always using the default one.
- Open in a server file's menu opens it with its usual program, like a double click.
- Dragging files with the right mouse button asks whether to copy or move them.
- The first connection to an SSH server shows its key fingerprint and asks before trusting it.
  The new "Confirm a new SSH server key" setting turns this off.
- A shortcut used by another action shows a warning icon; its tooltip names the other actions,
  and clicking it goes to the first one.
- After exporting or importing settings, the status bar says what was exported or imported and
  how many bookmarks were added or skipped.

### Changed

- Dragging files to another disk copies them, as in Windows Explorer. Hold Shift to move them.
- Files can be moved only on your computer or within one server connection. Between your
  computer and a server, or between two servers, copy them instead.
- Quitting with edits that have not been uploaded asks whether to go back or keep them for later.
  The changed-file dialog has a Later button.
- When several files opened in other applications change at once, FTPeach asks about each one.
- The bookmark editor is tidier: a saved password is changed with its edit button, and encoding,
  start folder and connection limit are under Advanced settings. It also fits a small window.
- The status bar shows transfers in orange, disconnected in grey, and red only for a failed
  connection.
- In a narrow window, the status bar shortens its texts instead of cutting them off and shows
  the full text in a tooltip.
- A file pane too narrow for its columns scrolls sideways instead of cutting off the last column.
- Resizing the window is smoother on Windows, with reduced black edge artifacts and no
  flashing white line in the verified multi-monitor setup.
- Animations play even when Windows animation effects are turned off.
- Screen readers read out the names of icon buttons, connection fields and search boxes, and
  Tab stays inside the dialog on top.
- New texts are translated into every language.
- Many open tabs keep more of their names and scroll sooner, and every tab shows its close button
  on hover.

### Security

- Downloaded files are marked as coming from the internet, like browser downloads, so Windows
  and Office check them before they open or run.
- Trusting a changed SSH server key is confirmed in FTPeach's own window, which shows the old
  and the new key side by side.
- A WebDAV address starting with http:// no longer sends the password unencrypted unless you
  allow it.
- A WebDAV address can no longer contain a user name, a password or a query string.
- A connection set up without a proxy no longer uses a proxy from Windows environment variables.
- Saved passwords lock when Windows locks or the window is minimized or hidden, even with the
  auto-lock timer off.
- Open with asks before running a server file that is a program or script.
- Turning off security confirmations or relaxing the automatic lock asks for confirmation
  and the master password when one is set. Turning off enhanced protection always asks for
  the master password.
- Changing a bookmark's server, port, user or encryption asks before the saved password is used
  for the new address.
- Backups of bookmarks and settings no longer keep old or unencrypted passwords.
- A downloaded update can no longer be swapped or replaced by an older version before it
  installs.
- An FTP server can no longer fill memory with an endless reply, and in active mode files are
  accepted only from the server itself.
- A proxy password that cannot be encrypted is reported as an error, and the old one is kept.
- A password shown with the eye button no longer appears in another bookmark or after the
  vault locks.

### Fixed

- New file works over FTP and FTPS without emptying an existing file.
- Creating a file with a name that is already taken says so instead of showing a general error.
- Renaming, moving or downloading a file no longer replaces an existing one unless you agree.
- Changing only the letter case of a local file name no longer fails.
- A failed copy no longer leaves a half-written file behind or damages the file it was replacing.
- Copying or moving several files says how many failed, and a cut stays on the clipboard until
  its files have really moved.
- One failed file no longer stops the rest of a batch.
- Changes to a file opened in another application are no longer lost if FTPeach closes first;
  FTPeach offers them at the next start.
- Uploading from the changed-file dialog no longer asks to overwrite twice.
- Resuming a paused transfer no longer asks again whether to replace the file.
- Copying thousands of files shows one notification at the end instead of many.
- Stop all also stops files of a large selection that have not started yet.
- Deleting a deeply nested folder on an FTP or SFTP server removes all of it.
- An error from deleting files on a server stays visible.
- An FTP server refusing a data connection no longer makes the pane look disconnected.
- A dropped FTP or SFTP connection is reported as a lost connection instead of an unknown error.
- A busy or full server is reported as such instead of an unknown error.
- A resumed WebDAV download no longer mixes old and new content.
- After accepting a new SSH server key, FTPeach signs in with the saved password.
- The protocol log says when FTP active mode is skipped because of a proxy.
- A proxy given as an IPv6 address works for WebDAV, and a proxy address with a port, path or
  user name in it is refused.
- A damaged settings or bookmarks file no longer replaces its backup or fills the disk.
- Quitting or installing an update saves the latest settings and tabs first.
- Tabs that could not be saved are reported right away.
- Importing bookmarks without settings no longer reports an error, and they appear right away.
- Selecting files with a rectangle in a long folder selects every file inside it, and
  Shift+click after re-sorting extends from the right file.
- Alt+Left and Alt+Right work right after clicking a folder in the path bar.
- Files cut with Ctrl+X look paler until they are pasted.
- Tabs show their whole name when there is room.
- Bookmark and tab icons keep their size next to a long name.
- The bookmark manager's buttons fit a narrow window at a large interface scale.
- Refresh in a pane's menu no longer shows F5, which refreshes both panes.
- An empty folder scrolls sideways like a full one.
- A narrow pane no longer cuts off the port field.
- The More and bookmark menus stay inside a small window.
- The log's filter menu stays open while you tick several kinds.
- Long tooltips wrap instead of being cut off, and the date and time lists fit their names.
- Check for Updates says when FTPeach is already up to date.
- Help → Documentation and the license link in About work.
- Switching languages quickly no longer leaves an earlier language on screen.
- Errors from opening a file in another application are shown in your language.
- Security questions use the language just picked in settings, and cancelling one no longer
  shows an error.
- The security confirmation window follows the theme and opens centered over FTPeach.
- A master password that is too short or does not match is reported in red.
- The warning about a shortcut in use names the pane instead of showing `{{side}}`.
- Program paths no longer show `\\?\` in front.

## [0.2.3] - 2026-09-22

### Added

- If file names on an FTP server look garbled, you can pick another encoding for its bookmark,
  such as Windows-1251 for Cyrillic.
- You can log in to SFTP servers that ask for the password in a separate prompt.

### Changed

- With enhanced protection on, the proxy password is protected by the master password too.

### Fixed

- Opening a file the server refuses no longer hangs.
- Uploads over FTPS no longer fail on some servers.
- Choosing the wrong kind of FTPS for a server now fails quickly with a clear message.
- Logging in with an RSA key works on up-to-date SFTP servers.
- Renaming a file to a name that is already taken no longer silently replaces the other file.
- WebDAV works through SOCKS4 proxies, and file names with `&` work on WebDAV.
- On Windows (IIS) servers, file names starting with a space keep it, and a missing file is
  reported as not found.
- A file you aren't allowed to open on a WebDAV server says access is denied instead of
  reporting a failed login.
- A full disk on the server is reported as such instead of a lost connection.
- Exported bookmarks with a connection limit can be imported again.
- Dragging bookmarks in the bookmark manager puts them where you drop them.
- The bookmark manager works fully from the keyboard, and Escape in its fields no longer
  closes it.
- Long translations, such as Greek or German, no longer run off the edge in Settings.

## [0.2.2] - 2026-09-14

### Added

- The tray icon's menu shows how transfers are going and lets you pause them or lock saved
  passwords.
- From the tray icon's menu you can change the speed limit, keep the computer awake, turn
  transfer notifications on or off, and connect to a recent site.
- If transfers are still running when you quit, FTPeach asks whether to quit right away or
  once they finish.
- The tray menu shows the current transfer speed alongside transfer progress.

### Fixed

- File → Exit quits the app instead of leaving a blank window or hiding it to the tray.
- A custom speed limit appears directly below No limit in the tray menu.
- Closing Settings no longer overwrites settings changed from the tray while it was open.

## [0.2.1] - 2026-09-13

### Added

- Drop files onto any folder in the address bar to copy or move them there, including files
  dragged in from Explorer.
- While you drag files, the cursor shows whether they will be moved or copied.

### Changed

- Dragging files to another folder on the same computer or the same server now moves them,
  while dragging between the computer and a server copies them. Hold Ctrl to copy or Shift
  to move.
- Moving a file to another drive checks the copy before the original is deleted.
- Settings and the bookmark editor ask whether to save your changes when you press Escape or
  click outside them, instead of closing and losing the changes.
- The transfer list stays fast with thousands of transfers, and filtering a large folder is
  quicker.
- Adding transfers to a full queue shows a message instead of slowing FTPeach down.
- The transfer list shows the File column before Route again in a new or reset layout.

### Fixed

- Replacing an existing file works on SFTP servers and on servers that don't replace files on
  their own.
- When a file with the same name already exists on the server, the error message says so.
- Pressing Stop no longer reports that the connection to the server was lost.
- Stopping a folder transfer keeps the files it can't confirm it created, and tells you so.
- A paused folder transfer no longer resumes over files that changed in the meantime.
- Disconnecting from a server that stopped responding no longer hangs.
- A local folder with files FTPeach can't read shows an error instead of listing them as
  empty files.
- Switching folders quickly no longer shows the contents of a folder you already left.
- The tray icon appears only while FTPeach is hidden to the tray.
- When one window is open on top of another, Escape closes only the top one.
- Dragging files over a disconnected pane no longer highlights its connection options.
- The scroll bar in the language list in Settings can be dragged without closing the list.
- Chinese language names line up with the other languages in right-to-left layouts.

## [0.2.0] - 2026-09-12

### Added

- The transfer list shows where each file goes, such as “Projects → My site”.
- Sort the transfer list by clicking a column heading, right-click the headings to hide or
  show columns, and double-click a divider to fit a column to its contents.
- Set the most connections a bookmark may open to its server in the Site Manager.
- Search the log, and choose which kinds of messages it shows by Filter button.
- Reopen closed tabs with Ctrl+Shift+T, starting with the last one you closed.

### Changed

- The Concurrent transfers limit now covers all tabs together and applies at once.
- The transfer list shows active transfers first and finished ones last.
- When you send several folders at once, they all appear in the transfer list right away.
- Transfers start sooner, SFTP downloads are faster, and dropping many files at once gets
  going quicker.
- The log records, and can be written to a file, even while its panel is closed, so opening
  it shows what already happened.
- The log keeps more lines and shows the time of each one by default, to the millisecond
  and in your time format. You can turn the times off in Settings.
- Log files are named by date, name the server, and old ones are removed once they take
  too much space.
- The notification shown when transfers finish counts the files in plain words, such as
  “8 files transferred, 2 files failed”.
- The diagnostic bundle includes the recent log and the app's own error log.
- Translations in every language are clearer and match what each button and setting does.

### Fixed

- Sending the same file or folder to several servers at once no longer fails with
  “Command failed”.
- Stopping an FTP upload takes effect at once and leaves no half-sent file behind.
- Files whose names start with a dot now show up on FTP servers, and folders that contain
  them can be deleted.
- FTP and FTPS uploads no longer ask to replace a file that isn’t there.
- Creating folders over FTP works on accounts that may create folders but not open them.
- If a server turns away extra connections, FTPeach carries on with the ones it has and
  tries again a little later.
- A transfer now fails instead of finishing with a file of the wrong size.
- A finished transfer always shows 100%.
- The connection log no longer shows an error when an FTP server declines an optional
  feature.
- Folder uploads to WebDAV can no longer be paused, because resuming started the file over.
- Resume all works while a WebDAV transfer is still running.
- Saving a connection as a bookmark renames its pane and tab to match.
- The notification shown when transfers finish now comes from FTPeach, with its name and
  icon, instead of appearing to come from Windows PowerShell.
- Transfer speeds no longer dip while other transfers run, and no longer creep up from
  0 B/s when a transfer starts.
- Showing the log no longer waits for a connection that is stuck, and its lines no longer
  come out of order during busy transfers.
- Reset Layout and Cache no longer opens or closes the log.
- Menus, tooltips and panels now fit what is written in them, so nothing fades out, wraps
  or is pushed out of sight — including the Manage Bookmarks button in a disconnected pane.
- Many smaller touches around the window: steadier buttons and lists, a clearer “Connect
  first” hint, and the log's Filter button beside the search.

## [0.1.2] - 2026-09-10

### Added

- Pause and resume transfers. A paused download carries on from its partial file on every
  protocol. A paused upload over FTP, FTPS or SFTP carries on from what already reached the
  server once those bytes are checked against the local file; otherwise it starts over, and
  the connection log says why.
- Pause and resume folder transfers in every direction except copies between two servers.
  Files already delivered from an unchanged source are not sent again, and the file the
  pause cut short carries on where it stopped.
- Drop files and folders from Explorer onto the Computer pane, and drag a local selection
  out onto Explorer or the desktop. Dragging out always copies and never moves.

### Changed

- Check for updates as FTPeach starts and download them right away. A downloaded update
  installs silently, with no installer window, the next time FTPeach starts — or at once
  from **Install update** in the status bar.
- Name each transfer’s direction after where its bytes go — upload, download, copy between
  servers, copy on the server or copy on this computer — in its icon, label and tooltip.
- Refuse a drop onto a Server pane that is not connected, with a **Connect first** hint in
  the pane, instead of accepting it and failing with a connection error.

### Fixed

- Honor the uninstaller’s “delete the application data” checkbox: ticking it now removes
  %APPDATA%\FTPeach (settings, sites, known hosts, saved session, logs and the
  vault), and leaving it unticked keeps that data for a reinstall. Updates never delete it.
- Open a bookmark’s starting folder when reconnecting from the pane’s own Connect button,
  instead of the root folder.
- Stop labeling a pane, its tab and its transfers with a bookmark’s name after the
  connection form has been edited by hand.
- Grey out Retry for transfers whose connection has been closed, instead of letting them
  fail with “No active connection”, and stop blaming the server for a listing that arrives
  after a deliberate disconnect.
- Ask once, not twice, before overwriting an existing file.
- Show a folder upload’s progress while it runs, instead of “0 B / 0 B” until it finishes,
  and list its files in the Server pane as they arrive.
- Keep a finished folder transfer from falling back to in progress with Stop stuck on
  “cancelling”.
- Remove the folders a stopped folder transfer created, not just its files, along with
  partial downloads and upload staging files — and never anything that was there before.
- Show a folder dragged out to Explorer as a single row with its real size, instead of a
  row per file and a folder row stuck at 0 B.
- Remove the leftover resume file next to a downloaded file once the download completes.

## [0.1.1] - 2026-09-09

### Changed

- Open the full site editor when saving a connection or local path, with a folder selector for organizing bookmarks.
- Refine panel, tab, dialog and menu styling, and use theme colors for text selection.

### Fixed

- Correct translations and plural forms across supported languages.
- The window frame uses the right theme colors.

## [0.1.0] - 2026-09-08

### Added

- Initial public version of FTPeach for Windows, with FTP, FTPS, SFTP and WebDAV support.
