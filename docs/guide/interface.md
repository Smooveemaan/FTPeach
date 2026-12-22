# Find your way around

The window has two file panes, with **Transfers** below them. "Other pane" in a
command means the folder open on the opposite side, not a fixed upload or
download folder.

<!-- verified-by: pr test/component/file-browser/paneActions.test.ts::the menus follow the order of the Explorer menu -->

## Work with tabs

Use **File > New Tab** or `Ctrl+T` / `⌘T` to open another tab.
`Ctrl+Tab` / `⌃Tab` switches to the next tab; `Ctrl+Shift+Tab` / `⌃⇧Tab` goes to
the previous one. Use **File > Close Tab** or `Ctrl+W` / `⌘W` to close the
current tab, and `Ctrl+Shift+T` / `⇧⌘T` to reopen the most recently closed tab.
The last remaining tab stays open; on macOS, `⌘W` hides the window when only one
tab is open. Check running transfers before closing a server connection.

<!-- verified-by: pr test/component/application/applicationCommands.test.tsx::tab shortcuts open, close, reopen and cycle tabs -->
<!-- verified-by: pr test/component/application/applicationCommands.test.tsx::the last tab is not closed and a single tab does not cycle -->
<!-- verified-by: pr test/unit/application/menus.test.ts::menu commands bind current tab, pane and theme and both copy refresh callbacks -->

## Open folders and find files

[![The two file panes, with source buttons, folder paths and file lists.](../../site/images/guide/file-panes.png)](../../site/images/guide/file-panes.png)

Read each pane from top to bottom: connection or computer, open folder, then files.

Double-click a folder to open it, or press `Enter` / `⌘↓`. `Backspace` / `⌘↑`
goes up one folder. Click a column heading to sort the listing, or right-click
a heading to choose visible columns and toggle **Folders always on top** (also
in **Edit > Settings > Interface**); on macOS, **Computer** panes also offer a
**Date added** column matching Finder. Numbered names sort naturally (`file2`
before `file10`), and entries with the same date, size or type tie-break
ascending by name. The file filter helps narrow the current list; use it after
opening the folder you want to search.

Each open **Computer** or connected server pane shows a summary bar along its
bottom edge with folder and file counts and total file size (or `Shown: X of Y`
while a filter is active). When a pane shows an error banner, the banner takes
that space until dismissed.

<!-- verified-by: pr test/component/file-browser/paneWiring.test.tsx::a folder opens in the pane and a server file opens with its program -->
<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::Backspace navigates the pane up one directory level -->
<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::selects, sorts, filters and supports keyboard actions -->
<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::column header context menu toggles Folders always on top and updates row order live -->
<!-- verified-by: pr test/component/settings/settingsDialog.test.tsx::toggles Folders always on top in Interface settings with live preview, cancel revert, and save -->
<!-- verified-by: pr test/component/file-browser/fileBrowserPane.test.tsx::Date added column is offered only for local panes on macOS -->
<!-- verified-by: pr test/unit/file-browser/fileListModel.test.ts::file pane model sorts numbers in names naturally, including leading zeros and Cyrillic -->
<!-- verified-by: pr test/unit/file-browser/fileListModel.test.ts::equal dates, sizes, and types tie-break by natural name ascending in both sort directions -->
<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::renders pane summary for local and remote folders and hides it when empty or disconnected -->

In a **Computer** pane, right-click a file or folder and choose **Show in File Explorer**
(Windows), **Show in Finder** (macOS), or **Open containing folder** (Linux),
next to **Open**, to show it in the system file manager. On Windows and macOS
this selects the item directly. On Linux, FTPeach highlights it if your file
manager (such as Nautilus or Dolphin) supports it, or opens the parent folder
instead. The command uses only the entry you right-clicked, even when several
entries are selected. Server panes do not have this command.

<!-- verified-by: pr test/component/file-browser/paneActions.test.ts::Reveal location targets only the clicked local file or folder -->

To count how many subfolders, files and bytes a folder contains, right-click the
folder in a **Computer** or server pane and choose **Properties…**. The count
starts only on request, updates live, skips symbolic links without following
them, and can be cancelled at any time. On FTP, SFTP and WebDAV servers it runs
on a separate transfer connection instead of the pane's browsing connection, so
cancelling or closing a slow count leaves the pane ready to browse immediately.

<!-- verified-by: pr test/component/file-browser/paneActions.test.ts::Properties targets a single local or remote folder and is absent on files or multi-selection -->
<!-- verified-by: pr test/component/shared/folderPropertiesDialog.test.tsx::streams live local progress, finishes with exact bytes, and swaps Cancel to Close -->
<!-- verified-by: pr test/component/shared/folderPropertiesDialog.test.tsx::Cancel stops counting, keeps partial totals visible, and ignores late progress -->

To show folder sizes directly in the **Size** column (for example, to compare
several folders or sort by size), select one or more folders, right-click, and
choose **Calculate size**. Calculated sizes update in place, prefix approximate
totals with `~` when symbolic links, unreadable items, or depth limits prevent a
complete count, and reset when you refresh or leave the folder. Finishing
**Properties…** also fills that folder's **Size** cell, and once every selected
folder has a calculated size its total appears in the pane summary bar. While a
folder is being counted, its menu offers **Stop calculating size**.

<!-- verified-by: pr test/component/file-browser/paneActions.test.ts::Calculate size targets folders in single or multi-selection and switches to cancel while counting -->
<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::displays live, finished, approximate, and failed folder sizes in the Size column and sorts by finished size -->
<!-- verified-by: pr test/unit/file-browser/fileListModel.test.ts::calculated folder sizes format, sort in Size column, and aggregate honestly in pane summary -->

## Selecting files

Click a file to select it. `Ctrl+click` / `⌘+click` adds or removes individual
files from the selection; `Ctrl+A` / `⌘A` selects the list. Right-click a file
for the actions available there, or right-click empty space for folder actions
such as **Refresh** and **New Folder**.

[![Two highlighted files selected together in the computer pane.](../../site/images/guide/selection.png)](../../site/images/guide/selection.png)

Highlighted rows are the selection. The pane's bottom summary bar updates to
show how many items are selected and their combined size.

<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::Ctrl+click toggles against the current selection, not the one from before the last re-render -->
<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::Ctrl+A selects every file even while a descendant control (not .pane itself) has focus -->
<!-- verified-by: pr test/component/file-browser/paneActions.test.ts::the menus follow the order of the Explorer menu -->
<!-- verified-by: pr test/unit/file-browser/fileListModel.test.ts::pane summary reflects selection, folder-only selection and active filters -->

You can also drag a selection rectangle inside the file list. It stays within
that pane when the pointer crosses into the neighbouring pane.

<!-- verified-by: manual Selection rectangle with system animations disabled -->

When a folder's list is refreshed, with `F5` / `⌘R` or because a transfer
finished there, the files still in it stay selected, and the arrow keys and
`Shift` carry on from the same file. Files you select while the list is still
loading are the ones that stay selected. On Linux, visible local folders also
refresh automatically when files are moved or changed outside FTPeach.

<!-- verified-by: pr test/component/file-browser/paneRefresh.test.tsx::a transfer refresh leaves a pane the user browsed away from, and keeps the selection -->
<!-- verified-by: pr test/component/file-browser/paneRefresh.test.tsx::a selection made while the folder is listed again is the one kept -->
<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::the folder listed again keeps the keyboard cursor; another folder starts from the top -->

## Follow work in Transfers

The **Transfers** list identifies the file, route and status of a transfer. Check the
route when several servers are open. Running and paused transfers appear before
completed ones, and a transfer keeps naming its server even after that connection
closes. Right-click the **Transfers** header and choose **Compact rows** (or turn
on **Compact rows in Transfers** in **Edit > Settings > Transfers**) for
single-line rows with paths, errors and completion times kept in tooltips. See
[Transfers and files](transfers.md) for pausing, retrying, clearing and recovery.

<!-- verified-by: pr test/component/transfers/transferQueue.test.tsx::direction arrow is pinned before Route and File, while Status stays sortable -->
<!-- verified-by: pr test/component/transfers/transferQueue.test.tsx::queue order puts running and paused rows first, newest within each status, and completed rows last -->
<!-- verified-by: pr test/component/transfers/transferQueue.test.tsx::a transfer keeps naming its server after that connection closes -->
<!-- verified-by: pr test/component/transfers/transferQueue.test.tsx::header context menu toggles compact rows, hides .t-sub, and recalculates virtual row height in wide and narrow modes -->

## Read error messages

FTPeach keeps up to ten recent error messages in a single strip, with the newest
first. Each error shows the time it occurred and includes that timestamp when
copied. When more than one error is open, use **Previous** and **Next** to page
through them without losing earlier messages; another error from the same
operation updates its entry, and when the stack is full a new message drops the
oldest. Long messages can be scrolled or expanded by dragging the strip's top
edge (double-click to toggle full height). **Close** dismisses the current
message. Password and secret warnings remain separate from these errors.

<!-- verified-by: pr test/component/shared/applicationError.test.tsx::one owner updates in place and the stack keeps the newest ten -->
<!-- verified-by: pr test/component/shared/applicationError.test.tsx::banners page through stacked errors and close independently of secret notices -->
<!-- verified-by: pr test/component/shared/statusStripMessage.test.tsx::displays formatted error time beside text and includes it when copied -->

Multiple failed transfers combine into a single entry (for example, `"2 files
were not transferred."`) with **Show in Transfers** to open and scroll to the
first failed row, and **Retry All** when the **Transfers** panel is hidden. A
successful transfer retry updates that combined entry, or clears it once no
failed transfers remain, without hiding another operation's message.

<!-- verified-by: pr test/component/shared/applicationError.test.tsx::automatic withdrawal removes only the operation that recovered -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::a failure a retry got through takes its message out of the banner -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::transfer timeout names the file and multiple failures aggregate into one summary banner -->
<!-- verified-by: pr test/component/transfers/transferQueue.test.tsx::revealFailedToken focuses and reveals the first failed transfer row and notifies onFailedRevealed -->

## Useful default shortcuts

Windows and Linux share the same default shortcuts. macOS uses `⌘` bindings and
keeps the function-key shortcuts (`F2`, `F5`–`F8`) working as aliases until you
change them in **Settings > Shortcuts**. File actions apply with the file pane
focused.

| Action | Windows / Linux | macOS |
| --- | --- | --- |
| Search left / right pane | `Ctrl+F` / `Ctrl+Shift+F` | `⌘F` / `⇧⌘F` |
| New connection (left / right) | `Ctrl+N` / `Ctrl+Shift+N` | `⌘K` / `⇧⌘K` |
| Save connection or path (left / right) | `Ctrl+S` / `Ctrl+Shift+S` | `⌘S` / `⇧⌘S` |
| Open Settings | `Ctrl+,` | `⌘,` |
| Toggle hidden files | `Ctrl+H` | `⇧⌘.` |
| Refresh both panes | `F5` | `⌘R` (also `F5`) |
| New tab / close tab / reopen tab | `Ctrl+T` / `Ctrl+W` / `Ctrl+Shift+T` | `⌘T` / `⌘W` / `⇧⌘T` |
| Next / previous tab | `Ctrl+Tab` / `Ctrl+Shift+Tab` | `⌃Tab` / `⌃⇧Tab` |
| Open selected file or folder | `Enter` | `⌘↓` or `⌘O` |
| Go up one folder | `Backspace` | `⌘↑` |
| Go back / forward / home | `Alt+←` / `Alt+→` / `Alt+Home` | `⌘[` / `⌘]` / `⇧⌘H` |
| Rename the selected entry | `F2` | `Return` (also `F2`) |
| Move to Recycle Bin / Trash | `Delete` | `⌘⌫` |
| Delete permanently | `Shift+Delete` | `⌥⌘⌫` |
| Move to folder | `F6` | `⇧⌘M` (also `F6`) |
| Create a folder / file | `F7` / `Shift+F7` | `⇧⌘N` / `⌥⌘N` |
| Copy selection to the other pane | `F8` | `⌥⌘C` (also `F8`) |
| Copy / cut / paste | `Ctrl+C` / `Ctrl+X` / `Ctrl+V` | `⌘C` / `⌘X` / `⌘V` |

On macOS, `⌥⌘V` moves copied items into the destination folder, and the
application menus live in the system menu bar, with `⌘Q` to quit and `⌘H` to
hide FTPeach.

<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::Backspace navigates the pane up one directory level -->
<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::selects, sorts, filters and supports keyboard actions -->
<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::F7/Shift+F7 create a new folder/file and F8 copies the selection to the other pane -->
<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::Ctrl+C/Ctrl+X mark the selection for the clipboard and Ctrl+V pastes it -->
<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::a keyboardShortcuts override remaps rename to its new binding and disables the old default -->

## Appearance

[![Settings with the Interface category selected and theme, color scheme, language and scale controls.](../../site/images/guide/appearance.png)](../../site/images/guide/appearance.png)

Open **Edit > Settings > Interface** (or select the **Open settings** button in the
toolbar) to find the appearance controls shown here.

Choose **Theme** (light, dark or system) and **Color scheme** separately. Changes
preview immediately; **Save** keeps them and **Cancel** restores the previous
appearance. Use **Interface language** to choose your language and **Interface
scale** to make text and controls larger or smaller, then select **Save**.

<!-- verified-by: pr test/component/settings/settingsDialog.test.tsx::previews and saves a palette independently of the theme -->
<!-- verified-by: pr test/component/settings/settingsDialog.test.tsx::Cancel restores the palette before preview without closing -->
<!-- verified-by: pr test/component/settings/settingsDialog.test.tsx::Interface saves a chosen language and text scale -->

Transfer states keep the same meaning across color schemes: orange for active transfers,
yellow for paused, green for completed, red for failed and grey for cancelling, queued,
waiting or cancelled. Connection indicators and the status bar use the same colors.

<!-- verified-by: pr test/visual/transfer-status-colors.spec.ts::transfer status colors stay readable across palettes -->
<!-- verified-by: pr test/visual/transfer-status-colors.spec.ts::connection indicators and auxiliary progress share semantic colors across palettes -->

## Everyday settings

Open **Edit > Settings**, select the category, make your changes and choose
**Save**. Use **Cancel** to discard changes.

| Task | Where to go |
| --- | --- |
| Limit transfer speed | **Transfers > Speed limit, KB/s**. Enter a limit; 0 or blank means no limit. |
| Limit simultaneous transfers | **Transfers > Concurrent transfers**. Enter a count; 0 or blank means no limit. |
| Decide what happens to matching filenames | **Transfers > On name conflict**. Choose **Ask**, **Overwrite** or **Skip**. Start with Ask if you want to review replacements. |
| Auto-upload edited server files | **Transfers > Edited server files**. Choose **Ask** (default) or **Upload** to upload saved changes automatically. |
| Show single-line rows in Transfers | **Transfers > Compact rows in Transfers** (or right-click the **Transfers** header → **Compact rows**). |
| Keep folders above files when sorting | **Interface > Folders always on top** (or right-click a pane column heading). |
| Change a keyboard shortcut | **Shortcuts**. Click its current key combination and press the new one. Review any conflict warning; **Reset to default** restores one binding. |
| Connect through a proxy | **Connection > Use a proxy for connections**. Enter the type, host, port and credentials supplied by your administrator. Save and reconnect. |

<!-- verified-by: pr test/component/settings/settingsDialog.test.tsx::Transfers saves speed, concurrency and conflict handling and Updates checks on request -->
<!-- verified-by: pr test/component/settings/settingsDialog.test.tsx::switches edited server files policy in Transfers and saves only openWithUploadAction -->
<!-- verified-by: pr test/component/settings/settingsDialog.test.tsx::compact transfer rows toggle previews live, reverts on Cancel, and saves -->
<!-- verified-by: pr test/component/settings/settingsDialog.test.tsx::toggles Folders always on top in Interface settings with live preview, cancel revert, and save -->
<!-- verified-by: pr test/component/settings/shortcutsSettings.test.tsx::reset buttons reflect actual differences, including recording the default again -->
<!-- verified-by: pr test/component/settings/shortcutsSettings.test.tsx::a conflict icon names the other action with its pane side and goes to it -->
<!-- verified-by: pr test/component/settings/settingsDialog.test.tsx::a change to one proxy setting saves the proxy settings together -->
<!-- verified-by: pr test/component/application/paneAndSettingsState.test.tsx::previews settings locally and persists only on explicit save -->

For proxy troubleshooting, **Test proxy** checks the proxy against the host and
port in **Test against**.

<!-- verified-by: pr test/component/settings/settingsDialog.test.tsx::a proxy test error fades once a tested field changes -->

## System tray and menu bar

How FTPeach stays accessible in the background depends on your operating system:

- **Windows and Linux:** In **Edit > Settings > Interface**, turn on
  **Minimize to tray** to hide the window to the system tray instead of the
  taskbar, or **Close to tray** to hide the window when you click the close
  button instead of quitting. Click the tray icon to restore the window, or
  right-click it to pause or resume transfers, set a speed limit, toggle
  **Keep the computer awake** or **Notify when transfers finish**, open
  **Recent connections**, or **Quit**.
- **macOS:** In **Edit > Settings > Interface**, **Show menu bar icon** (enabled
  by default) keeps the peach icon in the macOS menu bar with the same transfer
  and connection controls plus **Hide menu bar icon**. Closing the main window
  hides it while keeping FTPeach running in the Dock so transfers continue;
  click the Dock or menu bar icon to reopen it, or press `⌘Q` (**FTPeach >
  Quit FTPeach**) to exit completely.

## Check for updates

Use **Help > Check for Updates** or **Edit > Settings > Updates > Check Now**.
The **Update automatically** setting controls automatic updates. Finish your
work before selecting **Install update** in the status bar. A downloaded update
installs on the next launch or when you choose **Restart and Install**. On macOS
and Linux (`.deb` and `.AppImage`), FTPeach needs an internet connection to
confirm the release is still current before installing. If checking fails, keep
using the current version and try again when the network is available.

<!-- verified-by: pr test/unit/application/menus.test.ts::menu commands bind current tab, pane and theme and both copy refresh callbacks -->
<!-- verified-by: pr test/component/settings/settingsDialog.test.tsx::Transfers saves speed, concurrency and conflict handling and Updates checks on request -->
<!-- verified-by: pr test/component/application/statusBar.test.tsx::update actions download an available version and install only a downloaded version -->

## Support FTPeach

Use **Help > Support FTPeach** or **Ways to help** in **Help > About** to open the
project's support page. After you have completed transfers on seven separate days,
FTPeach also shows a single quiet link in the status bar once the transfer queue is
idle; opening the link or closing it dismisses it permanently.

<!-- verified-by: pr test/component/shared/dialogFailures.test.tsx::About offers a permanent Ways to help link -->
<!-- verified-by: pr test/component/application/supportPrompt.test.tsx::waits for 7 distinct local transfer days, hides during transfers and higher-priority states, and persists days once per day -->
<!-- verified-by: pr test/component/application/supportPrompt.test.tsx::opening Ways to help dismisses the prompt permanently and opens the support page -->
