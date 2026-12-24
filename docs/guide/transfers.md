# Transfers and files

Use a copy when you want the file in another location while keeping the source.
First open the destination folder in the other pane, then select the files or
folders you want to send.

## Upload, download or copy

| From → to | Action in the source pane's right-click menu |
| --- | --- |
| Computer → server | Upload to other pane |
| Server → computer | Download to other pane |
| Server → another server | Copy to other pane |

[![Upload to other pane in the local file menu.](../../site/images/guide/upload-menu.png)](../../site/images/guide/upload-menu.png)

Right-click the source selection. **Upload to other pane** sends it to the server
folder open on the other side.

<!-- verified-by: pr test/component/file-browser/paneActions.test.ts::the menus follow the order of the Explorer menu -->
<!-- verified-by: pr test/component/file-browser/paneActions.test.ts::remote-to-remote copies are labelled correctly and unavailable transfers are disabled -->

1. Check the server or computer and the open path in both panes.
2. Select the files or folders in the source pane. Choose the action above, or
   press `F8` / `⌥⌘C` with that pane focused using the default shortcuts.
3. If asked about existing files, decide whether those destination copies should
   be replaced. A matching name does not mean that the contents are the same.
4. Follow the transfer in **Transfers** and check its final result before closing the
   connection or removing the source.

<!-- verified-by: pr test/component/file-browser/paneActions.test.ts::a folder, and a whole selection, can be sent to the other pane from the menu -->
<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::F7/Shift+F7 create a new folder/file and F8 copies the selection to the other pane -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::mixed file and folder conflicts resolve upfront in one flow before transfers start -->
<!-- verified-by: pr test/component/transfers/transferQueue.test.tsx::direction arrow is pinned before Route and File, while Status stays sortable -->

For a server-to-server copy, connect both panes and open the source folder on
one and the destination folder on the other. Files and folders can be sent this
way. For a first upload or download, follow [Your first transfer](getting-started.md).

<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::folder upload, download and relay submit endpoint intent without per-file IPC -->

Before sending files with names already at the destination, check
**Edit > Settings > Transfers > On name conflict**:
**Ask** requests your decision, **Overwrite** replaces matching files without
asking (**When to overwrite**: **Always**, **If newer** — only when the source
has an exact modification time strictly newer than the destination by more than
1 second — or **Newer or different size**, which also replaces when file sizes
differ), and **Skip** leaves matching files alone. If either side lacks exact seconds
(for example, a coarse FTP `LIST` timestamp when the server does not support
`MDTM`) or both files were modified within 1 second, **If newer**
never overwrites silently: single files open the conflict dialog before starting,
and folder merges safely skip uncertain files. Start with **Ask** if you want to
review replacements. See [Everyday settings](interface.md#everyday-settings) to change the policy.

By default, **Edit > Settings > Transfers > Preserve file modification timestamps**
keeps original modification times on downloads (including native drag-out),
local copies, server-to-server copies, and uploads to SFTP servers or FTP/FTPS
servers that support `MFMT`. Standard WebDAV servers set their own upload
modification time, while WebDAV downloads keep the server's `Last-Modified` date.

<!-- verified-by: pr test/component/settings/settingsDialog.test.tsx::Transfers saves speed, concurrency and conflict handling and Updates checks on request -->
<!-- verified-by: pr src-tauri/src/protocol/transfer_file_tests.rs::download_commit_preserves_modification_time_and_respects_setting -->
<!-- verified-by: pr src-tauri/src/protocol/ftp_tests.rs::ftp_precision_mdtm_download_and_mfmt_upload_and_unsupported_log_once -->
<!-- verified-by: pr src-tauri/src/application/transfer_service_tests.rs::upload_and_relay_propagate_source_mtime_when_enabled -->
<!-- verified-by: pr src-tauri/src/application/recursive_transfer/tests.rs::should_overwrite_in_merge_enforces_exact_precision_and_one_second_boundary -->
<!-- verified-by: pr src-tauri/src/application/recursive_transfer/tests.rs::local_folder_merge_with_overwrite_if_newer_overwrites_only_strictly_newer_files -->

For each existing file, the conflict dialog compares **Source** and **Destination**
side by side (folder path, readable and exact byte size, modification date with
exact seconds, and badges showing which file is newer or larger) and offers
**Overwrite**, **Only if newer** (for multi-file batches when timestamps can be
compared), **Create a copy**, **Skip**, and **Resume** (shown only when FTPeach
owns a verified incomplete partial or upload staging file for that exact source
and destination).
For an existing folder, the same dialog shows **Source** and **Destination**,
lets you choose how to handle **Matching files inside** (**Keep existing**,
**Overwrite if newer**, or **Overwrite all**), and offers **Merge**,
**Create a copy**, and **Skip**; merging always keeps other files already inside
that folder.
Copies are named `file (copy).txt` or `folder (copy)`, then `(copy 2)` and so on, without
replacing existing entries. When a selection has several conflicts, **Apply to all remaining conflicts**
reuses your choice across the rest of the selection before transfers begin, and notes when remaining
conflicts include folders; closing the dialog or pressing `Esc` skips only the current item.
Entries without a conflict transfer without a question.

<!-- verified-by: pr test/component/settings/settingsDialog.test.tsx::Transfers saves speed, concurrency and conflict handling and Updates checks on request -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::Ask confirms an existing file while Overwrite and Skip do not ask -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::one batch can copy, overwrite and skip different files without replacing a copy target -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::Apply to all reuses the copy decision and reserves every generated name -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::mixed file and folder conflicts resolve upfront in one flow before transfers start -->
<!-- verified-by: pr test/component/shared/nameConflictDialog.test.tsx::Escape skips only the current file and a single conflict has no apply-all checkbox -->

## Pausing, stopping and resuming transfers

[![Transfers panel showing a paused upload with Resume and Stop controls and an active upload with Pause and Stop controls.](../../site/images/guide/transfers.png)](../../site/images/guide/transfers.png)

Example transfers with some columns hidden. On each row, **Resume** (a triangle)
appears when paused, **Pause** (two bars) when active, **Stop** (a square) on
both, **Retry** on failed or cancelled rows, and **Remove from list** (`×`) on
completed, failed or cancelled rows. The **Transfers** header puts bulk
**Pause** / **Resume**, **Stop**, **Retry all** and **Clear** controls at the
top of the queue (also available in the **Transfer** menu).

**Pause** keeps what has arrived so far, and **Resume** carries the transfer on later while
the connection stays open. **Stop** ends the transfer; **Retry** on a stopped transfer starts it over.
Before bytes start moving on a remote transfer, the row shows **Waiting…** with `—` in **Speed**
instead of `0 B/s`; if the server stops responding, the timeout error names the affected file.

<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::retryTransfer resumes paused uploads and downloads, but restarts stopped ones -->
<!-- verified-by: pr test/component/transfers/transferQueue.test.tsx::header queue controls place Retry all before Clear and Pause/Resume + Stop, and clear menu offers Clear Failed only when failed rows exist -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::dispatched remote transfer stays in waiting state until bytes move -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::transfer timeout names the file and multiple failures aggregate into one summary banner -->

### Managing the Transfers list

- **Retry all:** Select **Retry all (N)** in the **Transfers** header (or
  **Transfer > Retry All**) to retry every failed and cancelled row whose
  connection is open, without waiting for other running transfers to finish.
- **Clearing rows:** **Clear Completed** removes **Done** and **Cancelled**
  rows while keeping failed (**Error**) rows visible so you can inspect or
  retry them. When failed rows exist, the **Clear transfers** button in the
  **Transfers** header opens a menu with **Clear Completed**, **Clear Failed**
  and **Clear All** (all three are also in the **Transfer** menu). To dismiss a
  single finished, failed or cancelled row, click **Remove from list** (`×`) on
  that row.
- **Compact rows:** Right-click the **Transfers** header and select **Compact
  rows**, or enable **Edit > Settings > Transfers > Compact rows in Transfers**,
  to show single-line rows; full paths, error messages and completion times stay
  available in tooltips.

<!-- verified-by: pr test/component/transfers/transferQueue.test.tsx::header Retry all button shows retryable count during and after an active queue and triggers bulk retry -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::retryAllTransfers retries retryable failed and stopped rows while another transfer stays active and skips dead connections -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::clearCompletedTransfers removes done and stopped rows while preserving errors until clearFailedTransfers -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::removeTransfer dismisses a single settled row without removing active rows or sibling failures -->
<!-- verified-by: pr test/component/transfers/transferQueue.test.tsx::header context menu toggles compact rows, hides .t-sub, and recalculates virtual row height in wide and narrow modes -->

If a transfer reports an error, read it before retrying: wrong permissions,
insufficient space or a changed source need attention first. See
[Troubleshooting](troubleshooting.md#my-transfer-did-not-finish).

A paused FTP, FTPS or SFTP upload resumes when FTPeach confirms that neither the source nor the part already
on the server has changed; otherwise it starts again. WebDAV uploads, including folder uploads, do not
offer Pause because they cannot resume a partly uploaded file.

<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::retryTransfer resumes paused uploads and downloads, but restarts stopped ones -->
<!-- verified-by: pr src-tauri/src/application/upload_resume_tests.rs::staged_prefix_of_an_unchanged_source_resumes_at_its_length -->
<!-- verified-by: pr src-tauri/src/application/upload_resume_tests.rs::a_source_edited_while_paused_restarts_and_drops_its_staging -->
<!-- verified-by: pr src-tauri/src/application/upload_resume_tests.rs::staging_that_is_not_a_prefix_restarts_even_when_the_pin_matches -->
<!-- verified-by: pr test/unit/transfers/transferStore.test.ts::a folder walk pauses only where the file it cuts short can carry on -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::pauseAllTransfers only pauses uploads that can prove a resume, but stopAllTransfers reaches everything active -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::an upload asks to resume only after a pause, never after a stop -->

Resuming a paused transfer does not ask again whether to replace the file
there: it keeps the answer given when the transfer started.

<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::resuming a paused transfer reuses its overwrite answer instead of asking again -->

When a single transfer loses its connection, the pane stays connected and you can use
**Retry** directly. If the browsing connection drops while transfers are still
running, the pane stays connected with `"Folder browsing is unavailable; transfers
continue."`, and browsing reconnects automatically the next time you browse or
retry. If the session itself was closed, **Retry** becomes available again
once the pane connects to the same server with the same account.

<!-- verified-by: pr test/component/file-browser/transferConnectionLoss.test.tsx::a single transfer failure does not mark a connected pane lost or disable Retry -->
<!-- verified-by: pr test/component/file-browser/transferConnectionLoss.test.tsx::when browsing is unavailable but another transfer is still running, the pane stays connected -->
<!-- verified-by: pr test/unit/transfers/transferStore.test.ts::a new connection to the same account takes over the finished rows a closed one left -->

### Before a full exit or restart

If FTPeach is still in the system tray (Windows and Linux) or running in the
Dock or menu bar (macOS), reopen it and check **Transfers** before starting
another copy of the same transfer. The instructions below concern a full application
exit, not just a hidden window.

Finish important transfers before exiting FTPeach or restarting your computer.
The transfer queue does not return in a fresh application process. A paused
upload is not saved for the next launch: keep its server connection open
if you want to resume it. After exiting, select the source again and start
a new upload. A download can carry on after an exit; see
[Interrupted downloads](#interrupted-downloads).

<!-- verified-by: pr test/unit/transfers/transferStore.test.ts::a fresh process starts without the previous transfer queue -->
<!-- verified-by: pr test/component/application/quitWhenIdle.test.tsx::paused transfers prompt on quit and stay open until confirmed, while quitWhenIdle stops them after active transfers finish -->
<!-- verified-by: pr src-tauri/src/application/upload_resume_tests.rs::tearing_down_a_connection_deletes_every_staging_it_held -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::an upload asks to resume only after a pause, never after a stop -->

### When an upload is interrupted

Stopping an upload never deletes a file that was already on the server under
the same name. The old file stays in place until the new one has fully
arrived.

<!-- verified-by: pr src-tauri/src/application/transfer_service_tests.rs::queued_and_active_upload_cancellation_preserve_old_target_and_cleanup_only_staging -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::stopping queued and active uploads never requests deletion of the destination -->

If another program saves over a file while it uploads, the upload ends with an
error saying the file changed, and the file already on the server stays as it
was; upload it again to send the new version.

<!-- verified-by: pr src-tauri/src/application/transfer_service_tests.rs::a_source_saved_over_while_uploading_is_not_put_in_place_and_says_so -->

Stopping a folder upload keeps the files that already reached the server.
Cleanup targets only its own temporary upload file and falls back to a transfer
connection if the browsing connection dropped. If the server still cannot be
reached or refuses cleanup, FTPeach records that temporary file and tries to
remove it automatically on the next connection to that server (a server that
keeps refusing deletion can still leave it behind).

<!-- verified-by: pr src-tauri/src/protocol/ftp_tests.rs::a_stopped_folder_upload_settles_at_once_and_keeps_what_landed -->
<!-- verified-by: pr src-tauri/src/protocol/ftp_tests.rs::staging_the_server_will_not_delete_does_not_turn_a_stop_into_a_failure -->
<!-- verified-by: pr src-tauri/src/application/recursive_transfer/tests.rs::stopping_a_paused_upload_keeps_what_landed_and_removes_only_its_own_staging -->

## Transfer notifications

Enable **Edit > Settings > Transfers > Notify when transfers finish** to receive
system notifications while no FTPeach window is focused.

<!-- verified-by: pr src-tauri/src/commands/notifications.rs::switching_the_setting_off_silences_finished_transfers -->
<!-- verified-by: pr src-tauri/src/commands/notifications.rs::focus_on_any_open_window_suppresses_notification -->

Errors are reported while other transfers continue; errors arriving close
together share one notification. When the queue finishes, FTPeach sends one
final notification for the run; if any error remains unresolved, both its title
and text note the failure alongside the transferred file count. Open
**Transfers** to read the reason beside each failed transfer.

<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::OS notification combines mixed success and error immediately with notifyBoth -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::close errors arrive together during a long transfer and unresolved failures stay in the final summary -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::a real (non-user-initiated) transfer failure reports the error and marks the row -->

A retry replaces the previous attempt's result. If it succeeds, the final total
counts that success without repeating the old error. Paused transfers hold the final
total until they resume or are stopped; they do not hold back errors from other
transfers.

<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::a retry after an announced error replaces it instead of announcing it again -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::a pause is not the end of the queue, so it sends no notification -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::an error is not held back by a paused row -->

If a folder transfer fails part way through, the combined notification counts
the files it delivered alongside the failure, without claiming a number of
files that failed.

<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::a folder that failed part way sends one combined notification with delivered files and failure -->

## Interrupted downloads

To finish an interrupted download, even after exiting FTPeach, reconnect, select
the same server file and download it to the same local folder and filename. It
carries on from where it stopped only when the server, account, path, size and
version still match. A changed or unavailable size or version starts a new
download. This compares the server's metadata, not the complete file
contents: a same-size change with the same reported version can go unnoticed.
See [resume limits](protocol-reference.md#limitations).

<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::a real (non-user-initiated) transfer failure reports the error and marks the row -->
<!-- verified-by: pr src-tauri/src/protocol/transfer_file_tests.rs::a_download_lifecycle_writes_resumes_and_commits_once -->
<!-- verified-by: pr src-tauri/src/protocol/transfer_file_tests.rs::resume_requires_the_same_endpoint_path_size_and_version -->
<!-- verified-by: pr src-tauri/src/protocol/transfer_file_tests.rs::an_unknown_size_or_changed_source_starts_over_and_is_never_treated_as_zero -->

If a download does not finish, a file you already had under that name is kept
unchanged.

<!-- verified-by: pr src-tauri/src/protocol/transfer_file_tests.rs::a_short_download_or_a_refused_commit_keeps_the_old_file -->

Before a downloaded file takes its name, FTPeach asks the server again for its
size and version. If they changed while the file was downloading, it reports
that, keeps the file you had and starts the next try from the beginning. When
the server gives no version, only the size is compared, and a change of the
same size can go unnoticed. If the server does not answer the second time,
the downloaded file is kept and the log says the check could not be made.

<!-- verified-by: pr src-tauri/src/protocol/ftp_tests.rs::a_file_saved_on_the_server_during_the_download_is_not_put_in_place -->
<!-- verified-by: pr src-tauri/src/protocol/sftp_tests.rs::a_file_saved_on_the_server_during_the_download_is_not_put_in_place -->
<!-- verified-by: pr src-tauri/src/protocol/webdav_tests.rs::a_file_saved_on_the_server_during_the_download_is_not_put_in_place -->
<!-- verified-by: pr src-tauri/src/protocol/transfer_file_tests.rs::a_read_is_kept_only_while_the_server_still_describes_the_same_file -->

A download that fails before receiving anything, such as one of a file deleted
on the server, leaves nothing beside the destination.

<!-- verified-by: pr src-tauri/src/protocol/transfer_file_tests.rs::a_download_that_gets_nothing_leaves_nothing_behind -->

## Downloaded files

On Windows (NTFS drives), FTPeach writes an origin mark to downloaded files. It
identifies local-network servers as intranet and other servers as internet. The
mark records the server address without your user name or password and stays
with the file when it is renamed. A drive formatted as FAT32 or exFAT, as many
USB sticks are, cannot keep this mark.

<!-- verified-by: pr src-tauri/src/local_fs/provenance.rs::a_host_that_cannot_be_reached_from_outside_is_the_intranet -->
<!-- verified-by: pr src-tauri/src/local_fs/provenance.rs::anything_else_is_the_internet -->
<!-- verified-by: pr src-tauri/src/local_fs/provenance.rs::the_mark_carries_the_address_but_never_an_account -->
<!-- verified-by: pr src-tauri/src/local_fs/provenance.rs::the_mark_lands_beside_the_file_and_survives_being_renamed -->

On macOS, FTPeach applies the standard macOS quarantine mark to downloaded
files. On Linux, downloaded files do not receive a system quarantine mark. See
[download security limits](../security.md#rust-and-remote-servers).

## Copying files and folders

To copy within your computer, keep both panes on **Computer**, open the source
and destination folders, select the entries and press `F8` / `⌥⌘C`. You can also
use `Ctrl+C` / `⌘C`, open the destination and press `Ctrl+V` / `⌘V`. To create a
destination folder first, right-click empty space and choose **New Folder**, or
press `F7` / `⇧⌘N`.

<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::F7/Shift+F7 create a new folder/file and F8 copies the selection to the other pane -->
<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::Ctrl+C/Ctrl+X mark the selection for the clipboard and Ctrl+V pastes it -->

Local file copies appear in Transfers while running and keep their final result.
A failed copy can be retried from its row.

<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::local copies appear in Transfers while running and keep their final result -->

With overwrite handling set to **Ask**, existing files and folders in the same
selection are resolved in one pass before transfers start. **Merge without replacing**
copies only missing files into an existing folder while leaving matching files
untouched; **Merge and replace** replaces matching files inside it.

<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::mixed file and folder conflicts resolve upfront in one flow before transfers start -->

A file cannot replace a folder, or a folder a file. The message identifies the
skipped names; other selected files can still be copied.

<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::batch rejects file-folder mismatches and still copies the other names -->

## Renaming and moving

To rename, select one entry, press `F2` / `Return`, type the new name and
confirm with `Enter` / `Return`. To move, right-click the selection and choose
**Move to folder…**, then choose the destination folder. Alternatively, press
`Ctrl+X` / `⌘X`, open the destination on the same computer or server connection
and press `Ctrl+V` / `⌘V`.

<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::selects, sorts, filters and supports keyboard actions -->
<!-- verified-by: pr test/component/file-browser/paneActions.test.ts::move destinations preserve display order and exclude selected folders -->
<!-- verified-by: pr test/component/file-browser/filePane.test.tsx::Ctrl+C/Ctrl+X mark the selection for the clipboard and Ctrl+V pastes it -->

When renaming or moving finds another file with the same name, FTPeach asks
before replacing it. If several people are editing the same server folder,
coordinate changes: FTP cannot guarantee that a new file created by another
client during the rename will be preserved. See the
[file operation guarantees](../transfer-safety.md#guarantee-matrix) for details.

<!-- verified-by: pr test/unit/file-browser/paneFileOperations.test.ts::rename replaces a target only on an explicit decision -->
<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::Move to replaces a target only after explicit approval -->
<!-- verified-by: pr src-tauri/src/protocol/ftp_tests.rs::no_replace_rename_refuses_a_taken_target_and_moves_onto_a_free_one -->

When a cut selection includes files you skip, it stays available to paste after
the other files move.

<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::a cut with skipped conflicts stays on the clipboard after the other files move -->

Files can be moved only on your computer or within one server connection.
Between your computer and a server, or between two servers, FTPeach refuses the
move and changes nothing. Copy the files instead.

<!-- verified-by: pr test/component/transfers/useTransfers.test.tsx::a move between different endpoints touches nothing, for files and folders -->

## Delete files and folders

> [!WARNING]
> **Deleting from a server is permanent in FTPeach:** remote files do not go to
> your computer's Recycle Bin or Trash. Download a backup first if you may need
> them again.

Select the entries, right-click and choose **Delete**. Read the confirmation
and check the location and selection before approving it. Local files normally
go to the Recycle Bin (Windows) or Trash (macOS and Linux). If that location has
no Recycle Bin or Trash, FTPeach asks again before permanently deleting them;
cancelling keeps the files.

<!-- verified-by: pr test/component/file-browser/paneActions.test.ts::Shift on this computer turns Delete into Delete permanently; a server has no bin to skip -->
<!-- verified-by: pr test/unit/file-browser/paneFileOperations.test.ts::what has no Recycle Bin is offered for a permanent delete, the rest goes to the bin -->
