# File operation safety

## Guarantee matrix

What an existing target can expect from each operation when the user has not approved replacing
it. Every IPC entry point defaults to no replacement: only an explicit `overwrite: true` replaces
(`fs_rename`, `session_rename`, `fs_copy_file`, the transfer commands and the recursive intent).
Move between different endpoints does not exist: `canMoveBetween` in `src/shared/movePolicy.ts` is
the one policy for drag and drop, paste after Cut and transfer routing.

Download provenance metadata and its filesystem limits are described in
[security](security.md#rust-and-remote-servers).

| Operation | Local | FTP / FTPS | SFTP | WebDAV |
| --- | --- | --- | --- | --- |
| Rename, same-endpoint Move of one entry | No-replace rename by the OS; atomic | Checks the target, then RNFR/RNTO: a file created in between is replaced | `lstat`, then v3 RENAME, which refuses an existing target; a server that replaces anyway (SFTPGo) races the same way as FTP | `MOVE` with `Overwrite: F`; the server refuses atomically |
| Commit of an upload or download | Download: verified UUID partial, no-replace commit by the OS | Upload: UUID staging, then the rename row | Upload: UUID staging, then the rename row | Upload: UUID staging, then the rename row |
| New empty file | Exclusive create | Checks the target, then an empty `APPE`: a file created in between keeps its content; an existing name is `alreadyExists`; 502/504 is `createUnsupported` | Exclusive open (`EXCLUDE`); a taken name is `alreadyExists` | PROPFIND, then `PUT` with `If-None-Match: *`; a taken name is `alreadyExists` |
| Recursive copy | Each file commits as above; declining or skipping one keeps the source folder | same | same | same |
| Move of a folder | Verified copy, then verified deletion of each unchanged source file | Same-session server rename only | Same-session server rename only | Same-session `MOVE` only |

Approved replacement of an upload renames a server's refusal aside to `.ftpeach-<uuid>.old`,
publishes the staging file and deletes the old file only afterwards; a failed publication puts it
back. If the connection is lost before it can, the old file is put back over the pane's
connection (falling back to an unmetered transfer-pool connection if the browse connection is
lost or unresponsive) before the staging file is removed. When that fails too, both stay, the transfer
reports `replaceInterrupted`, and the next connection to the server puts the old file back and
removes the staging file, also after FTPeach was closed in between: such a replacement is kept in
`stranded-replacements.json` (see [storage](storage.md)). A crash between the two renames
themselves leaves the old file under its hidden name. An attempt resumed after a pause between the two renames removes the
set-aside file once its staging file has the name.
FTP has no atomic no-replace rename, so no FTP row above is atomic; see
[conservative limits](#conservative-limits).

| Promise | Tests |
| --- | --- |
| No flag keeps the target, locally and remotely | `commands::fs::tests::rename_and_copy_without_an_overwrite_decision_keep_the_existing_target`; `test/unit/file-browser/paneFileOperations.test.ts` |
| Remote no-replace rename per protocol | `ftp_tests::no_replace_rename_refuses_a_taken_target_and_moves_onto_a_free_one`, `sftp_tests::no_replace_rename_keeps_a_target_the_server_would_overwrite`, `webdav_tests::no_replace_move_onto_a_taken_destination_says_it_exists` |
| Download commit keeps a target created after the preflight | `transfer_file::tests::no_replace_commit_preserves_a_target_created_after_preflight` |
| Approved replacement sets aside and restores | `sftp_tests::without_posix_rename_the_existing_file_is_set_aside_then_removed`, `a_set_aside_file_is_put_back_when_the_new_one_cannot_take_its_name`, `a_file_left_aside_is_put_back_before_its_staging_file_goes`, `a_resumed_upload_that_takes_the_name_removes_the_file_its_pause_left_aside`; against IIS in the end-to-end suite |
| New file never truncates | `local_create::tests::creates_folders_and_files_without_replacing`, `ftp_tests::create_new_never_truncates_an_existing_or_newly_arrived_ftp_file`, `create_new_reports_a_refused_or_failed_append_without_storing`, `sftp_tests::creating_a_taken_name_says_it_exists_and_opens_nothing_else`, `webdav_tests::a_file_arriving_before_the_empty_put_is_reported_as_existing`; against real servers of all four protocols in the compatibility suite |
| Single local copy is staged | `staged_copy::tests::a_fault_before_commit_keeps_the_old_target_and_leaves_no_partial` |
| Skipped nested file keeps the Move source | `recursive_transfer::tests::skip_merges_missing_files_and_retains_move_source` |
| Move between endpoints touches nothing | `test/component/transfers/useTransfers.test.tsx` ("a move between different endpoints touches nothing"), `test/component/file-browser/dragMove.test.tsx` |

## Local and transfer policies

| Operation | Policy | Regression coverage |
| --- | --- | --- |
| Local protected paths | Compare parsed drive/UNC prefixes with Windows ordinal case rules and resolve existing ancestors. Also compare volume/file identities to recognize drive and SMB aliases. Missing suffixes remain protected. Reparse points are rejected before collapsing `..`. | `filesystem_safety::tests`, `commands::fs::tests::protected_app_data_public_commands` |
| Protected directory scope | App installation and FTPeach data contents cannot be read, written or deleted through guarded file commands. Their ancestors and the user profile itself cannot be deleted; ordinary files inside the user profile remain manageable. | Public copy/create/mkdir/delete fixtures in a child process with isolated APPDATA/USERPROFILE/HOME |
| Download replacement | Flush the verified sibling partial, then use native replacement rename. Never delete or move the previous destination first, and never reserve a user-visible `.ftpeach-old` name. Rename failure preserves the old destination and partial. | `protocol::transfer_file::tests`, including a Windows sharing violation and process exit before commit |
| Recursive operations | The backend scans and validates a bounded manifest, requires successful copies and rechecks the source before deletion. Listing, mkdir and copy failures preserve source data; skipped entries produce a partial report. | `application/recursive_transfer/tests.rs` and `test/component/transfers/useTransfers.test.tsx` |
| Local directory relationship | Backend preflight resolves existing ancestors and rejects the source itself, descendants and reparse aliases before traversal or mkdir. Rename and file-copy commands also validate the relationship. | Local relationship and junction fixtures |
| Remote directory move | Within one session, use server rename with a conservative component/case guard; the server enforces its alias semantics. There is no copy/delete fallback. Moves between distinct remote sessions are rejected because different connections can expose the same tree. Copy remains available. | Remote relationship tests and frontend rename/preflight tests |
| Upload and relay | Each attempt writes a fresh UUID sibling staging file. Only a successful upload, or a relay with explicit source completion, proceeds to server rename. A server that refuses to replace an existing file has that file renamed aside to a hidden `.ftpeach-<uuid>.old` sibling, the staging file renamed into its name, and only then the old file deleted; if the second rename fails, the old file is renamed back. There is no delete-first fallback. Progress reports completion after rename. When the connection breaks after the whole staging file was sent, the pane's connection (or an unmetered transfer-pool fallback if browsing is down) looks before the error is reported: a file of the uploaded size under the name and no staging file means the server carried out the rename and only its reply was lost, and the upload is done. | `application/transfer_service_tests.rs` |
| Cancellation | Queued cancellation does not touch the remote destination. Backend cleanup after an active failure/cancellation targets only that attempt's staging path. The renderer never deletes an upload/relay destination on stop or pause-to-stop. A Stop sent to a paused upload, or overtaking a pause still unwinding, attempts to remove that attempt's staging file. Each running attempt records its staging path before it starts, so Disconnect also attempts to remove the staging of uploads and copies between servers it cuts off, and of a folder transfer paused part way through a file, retrying a refused removal for about five seconds while the server releases the file. | Pool cancellation fixtures and frontend lifecycle tests |

Upload retries restart in fresh staging unless a paused upload passes the source and staging-overlap checks.
Downloads resume only with a compatible source-identity sidecar (see the Download resume identity contract below).
If a connection is lost or staging cleanup fails, a `.ftpeach-<uuid>.part` artifact can remain
on the server temporarily. Cleanup tries the browse connection first, falls back to an unmetered
transfer-pool connection if browsing is unavailable, and records any uncleaned staging path in
`stranded-staging.json` so the next connection to that server deletes it automatically (after any
set-aside recovery completes). Cleanup is bounded and logged; it never substitutes the final destination. A
transfer waits for it at most ten seconds before it settles; a server that stopped answering gets
the rest of the cleanup in the background, which logs how it ended. A stopped upload whose
staging file the server refused to delete names that file in its row, and a staging file left
for any reason is named in the connection's log panel.
Recursive Stop follows the more conservative ownership rules below.
Once a server receives the final rename, cancellation cannot roll back a committed replacement.

The tests model process interruption before local commit, not physical power loss or every
network filesystem's durability guarantees. Windows UNC fixtures use the local administrative
share when available; set `FTPEACH_REQUIRE_UNC_FIXTURES=1` to require this coverage. Protocol
fault tests use controlled backends, so they do not replace the real server compatibility suite.

## Recursive operation contracts

| Phase | Guarantee and conservative fallback |
| --- | --- |
| Resume | The journal records the delivered destination as well as the source size/mtime. Before any resumed writes or skips, every recorded destination must still be a file with the saved receipt. Missing, replaced, changed or unverifiable destinations fail with an integrity conflict; the user must resolve it and restart. Explicit overwrite on the old attempt does not bypass this check. |
| Local receipts | Windows receipts include volume/file identity, change time, last-write time, size, type and a USN change-journal revision where available. Without USN (journal turned off, exFAT, FAT32, SMB), files up to 1 MiB receive a SHA-256 digest; larger files are known by identity, both times and size alone, so a same-size write within the recorded change time's clock tick can go unnoticed there. Local source receipts are checked after copying and again before a resumed skip. Timestamps alone are insufficient, including change time, because fast writes can share a clock tick. |
| Remote receipts | Current adapters expose file type, size and modification time through bounded listings. Missing metadata fails verification. This is metadata-based Copy verification, not a content hash: equal-size changes with unchanged server mtime cannot be detected. No full reread of large files was introduced. Remote receipts never authorize destructive rollback or copy/delete Move. |
| Stop | Only a newly created local object with a matching identity can be removed. Files require the recorded version too; directories must still have their identity and must be empty at the native delete operation. Overwritten destinations are retained. Changed or unverifiable local objects are retained and reported using the structured `cleanupIncomplete` code. On a server, everything already delivered is retained without a report: the user stopped the copy, and a stopped copy keeps what it made. |
| Staging | Journals record the operation ID and exact retained staging paths. Recursive Stop never infers ownership from `.ftpeach-<UUID>.part`, never sweeps a folder for matching names and never follows a sidecar to delete its contents. A stopped upload's staging file is removed only when the staging registry still holds that exact path for that destination, the same authority a stopped single upload uses; a failed removal is logged. Unverified local partials are retained with diagnostics. |
| Remote rollback | Remote files and collections are retained because the adapters do not expose conditional object deletion. In particular, there is no WebDAV LIST-then-recursive-DELETE fallback; a file appearing in that interval cannot be deleted by rollback. |
| Move | Copy/delete Move is enabled only between local endpoints. On Windows, after the final source manifest check, each file's destination is opened with write/delete sharing denied and verified. Its source is opened with the same sharing restriction plus DELETE access, verified against the saved receipt and deleted through that handle with `SetFileInformationByHandle`. The destination handle stays open until the source handle closes. On Unix, no-follow descriptors supply device/inode identity, change and modification times, length and the bounded digest; deletion rechecks the file and its name through an open parent directory and uses `unlinkat`. Nonempty directories are refused. A conflict preserves the current source file and already delivered targets. A source the filesystem refuses to delete ends the deletion there with its own error code: the report names it, the app log records it, and the sources not yet deleted stay. Same-session remote server Rename remains available; other moves are refused before any write, and the user can copy instead. |

The source-deletion phase is irreversible and its journal never rolls back the destination,
including after a later cancellation. This change does not claim protection against malicious
metadata forgery, existing writable memory mappings, replacement of ancestor directories,
filesystem-specific durability failures or physical power loss. Local handle deletion fails
closed when the filesystem refuses the required sharing/access semantics. Unix cannot exclude
concurrent writers or atomically unlink by file identity: a short race remains between the final
descriptor/name check and `unlinkat`, including during automatic rollback and clean editor-copy
removal. Destination descriptors also cannot prevent external writes after verification. These
are accepted limits of the Unix port, not Windows sharing guarantees. The descriptor-relative
operation follows [unlinkat](https://man7.org/linux/man-pages/man2/unlink.2.html).

Windows reads the per-file journal revision with
[FSCTL_READ_FILE_USN_DATA](https://learn.microsoft.com/en-us/windows/win32/api/winioctl/ni-winioctl-fsctl_read_file_usn_data).
SMB does not support that control; the bounded digest fallback or the identity, times and size
receipt applies.
Verification costs one metadata/USN lookup per capture on supporting filesystems, or at most
1 MiB of content per capture otherwise. This is a bound on extra reads, not a throughput benchmark.
The original overwrite flag is never broadened merely because the journal once created a file;
recopying a changed source requires explicit overwrite consent or a new destination.

Regression tests cover destination removal/edit/type replacement on upload, download and relay
resume; local edits and replacements with restored size/mtime; source changes injected after the
final scan; destination changes before source deletion; sharing violations; foreign staging;
nonempty/replaced directories; and frontend notification of incomplete local Stop cleanup. Controlled
FTP tests exercise cancellation with retained artifacts. Real-server compatibility and packaged
smoke remain separate checks.

## Resume, staging and pool contracts

Creating a named empty file through FTP/FTPS
first checks for a current conflict, returning `alreadyExists` without writing. If absent, it
sends `APPE` with an empty body and waits for the server's completion reply. `APPE` creates a
missing file and appends to an existing one, so zero bytes leave the content of a file that
arrived after the check as it was; STOR, or a staged upload followed by RNTO, would truncate or
replace it. The guarantee is about content only: the server may still update the racing file's
modification time or run upload hooks, and success does not prove that the file is new. A
server answering `APPE` with 502 or 504 yields `createUnsupported`; any other refusal or a
failed completion reaches the user through the ordinary error mapping. There is never a STOR
fallback. SFTP exclusive creation and WebDAV conditional creation are unchanged. A real TCP FTP
fixture verifies existing bytes, a file stored between the check and `APPE`, a refused `APPE`
with no STOR fallback, and a failed completion.

| Contract | Behavior | Regression coverage |
| --- | --- | --- |
| Download resume identity | A sidecar records endpoint/account, remote path, known size and an available source version (FTP MDTM, SFTP mtime, WebDAV ETag/Last-Modified). A missing marker or incompatible identity starts a new UUID partial. Legacy fixed-name partials are never adopted. HTTP resume sends If-Range. | transfer_file resume identity tests; WebDAV protocol fixtures |
| Download source change | After the read and before the commit, each backend reads the same identity again. A whole read, or one of the wrong length, whose server file now has another version or size fails `remoteChanged`; the old destination stays and the mixed partial and its record are removed, so a retry starts over. A version or size is compared only when both reads have it; with no version the log says the check was partial. A second read that answers neither keeps the outcome as it was: a whole read is put in place and the log says the check could not be made. | FTP/SFTP/WebDAV fixtures saving the file during the read; `unless_changed` unit test |
| Partial ownership and target reservations | Download partials are operation-owned UUID siblings. Actual artifact opens reject reparse points and multiple hard links; Windows handles deny sharing while open. Local path operations share a read/write guard: downloads take it for path-based preparation, reopening and commit, while their target and resume-record reservations last for the whole transfer. Remote upload/relay and browse mutations reserve normalized overlapping paths within the same server/account across session tabs. Reservations remain owned by queued/running tasks. | artifact hardlink/symlink tests; local mutation guard; target_reservation tests |
| Relay admission | Relay admission checks both pools under deterministic lock ordering and admits both legs only when they can start. A busy pair waits for its turn, in the order relays out of the source pool were asked for, and can be stopped meanwhile; each pool grows for it within the connection and transfer limits. It never waits while holding one worker. A pool that will never have the workers, such as a copy within one server that allows a single transfer connection, fails at once. | same-pool Fixed(1) refusal, 256 KiB paired stream, opposite relay/cancellation and ordered waiting tests |
| Pool closure and duplicate attempts | A pool closes when its final worker cannot be replaced, resolving every queued response. Closed pools reject enqueue; active/queued duplicate attempt IDs are rejected. Disconnect during cancellation is bounded. | replacement failure, duplicate ID, post-destroy and cancellation tests |
| Transfer attempt identity | Rows retain their UI ID, while each execution gets a UUID attempt ID used by IPC, progress and cancellation. Cancelling remains active until the invocation settles. Old events do not mutate the new attempt; retry cannot run during cancellation. A retry may start while the previous attempt's staging cleanup still runs in the background; it writes a staging file of its own. | test/component/transfers/useTransfers.test.tsx |
| Nested overwrite policy | Every nested file checks the overwrite policy. Failed destination listing is an error. Local comparisons fold case. IPC defaults to no replacement, and local commit/create, WebDAV MOVE and SFTP v3 RENAME enforce no-replace at execution. Declining/skipping a nested file prevents deletion of the source folder. | nested skip/ask tests; racing local commit test; protocol no-replace methods |
| Damaged host-key store | SSH pins use a strict reader, never generic last-good recovery. Unreadable/corrupt/unsupported stores and a missing main file with a surviving backup fail closed. Only a genuinely absent store permits first trust. | known_hosts damaged-store fixtures |
| WebDAV stall timeouts | WebDAV explicitly sets read-idle deadlines. PUT has a separate activity-based deadline reset as the HTTP body is consumed, then waits a bounded time for the response. Relay source reads/writes are bounded. Zero connect timeout uses a 60-second transfer-idle default. Timeout classification uses reqwest/Elapsed types. | stalled GET body and PUT response fixtures |
| FTP listing budgets and stalls | FTP LIST checks byte and entry budgets while reading. Data idle, initial command and final control-response timeouts are errors, never EOF or partial success. | LIST oversized/entry-limit/stalled-name fixtures |
| WebDAV existence check before create | Only a typed PROPFIND 404 means absent. Other failures propagate without PUT. Empty-file creation sends If-None-Match: *. | PROPFIND 403/500 fixtures |
| Windows names for downloads | Remote-to-local names are validated before directory creation and again in backend downloads. A folder download checks each listed name on its own before joining it to the destination, so a name that starts with a drive (`d:name`) is refused instead of leaving the chosen folder. Device names, ADS, controls and trailing dots/spaces are rejected without renaming. Pure remote paths keep their protocol naming rules. | Windows name table and frontend manifest guard; drive-like listed name refused by a folder download |
| Settings validation | IPC and import share settings types, numeric integer ranges and supported enum validation. Zero concurrency means unlimited in both explicit and inherited session configuration; zero connect timeout remains valid. Secret input fields have an explicit IPC-only allowlist. | settings schema tests; inherited zero-concurrency test |
| Settings save failure | Save awaits persistence and blocks duplicate saves/close while pending. Backend rejection or a thrown write error leaves the dialog and draft available for retry. | settingsDialog persistence-failure component test; store write-error tests |

### Conservative limits

Local rename, delete and single-file copy commands take the exclusive mutation guard.
Downloads to independent targets can overlap and hold a shared guard only while working
by path; their reservations keep their destination, partial and resume record protected
throughout the transfer. Unrelated local operations can proceed while bytes are streaming.

Remote reservations are scoped to the server/account identity from `ConnectionConfig::server`,
not a tab ID: two tabs using the same connection details coordinate, while the same path on
different server accounts is independent. Paths are normalized and case-folded conservatively,
so case-distinct names on one server can conflict. Different host aliases or accounts exposing
the same underlying files are not proven equivalent.

FTP has no portable atomic no-replace rename. Its no-replace commit checks the target (SIZE, or the
parent's listing where SIZE is unsupported) immediately before RNFR/RNTO and refuses a target that
exists, so a racing file can still be replaced only if it appears between that check and RNTO —
not at any point during the upload. SFTP uses
standard v3 RENAME for no-replace, never the overwriting posix-rename extension; WebDAV uses
Overwrite: F. Servers that violate SFTP v3 no-replace semantics can still replace a target
created after the preliminary lstat. Server behavior requires compatibility testing.

The accepted policy keeps ordinary FTP rename available: a free
name does not trigger an overwrite question, and a detected conflict requires confirmation.
FTPeach checks the destination immediately before rename but does not claim atomic protection
against another client creating it in that interval. This policy accepts that protocol
limitation; it does not mean the race was eliminated or that tests prove its absence.

Resume compatibility is metadata-based, not a content hash or a guarantee that a server updates
mtime correctly. A corrupt or linked sidecar is preserved and reported as an error. Abandoned
UUID partials can remain after crashes or incompatible retries; the renderer does not delete a
path guessed from the destination. No external-process path-race or power-loss guarantee is
claimed: Windows no-follow/exclusive artifact handles narrow that boundary, but final path-based
commit and ancestor replacement still require separate handle-level adversarial testing.

### Validation

These regression suites run through `npm test` and `npm run rust:test`, both part of `npm run check`.
The end-to-end, server and compatibility suites run before every release; see [How releases are verified](release-trust.md#how-releases-are-verified).
Packaged smoke, physical power loss and the external server compatibility matrix are not covered
by these unit/component/local-server results.

The Windows file-symlink fixture is ignored by default because it requires a privilege. Run `artifact_symlink_cannot_write_to_its_target --ignored` on a host with
Developer Mode or SeCreateSymbolicLinkPrivilege. Hardlink fixtures and existing junction/reparse
checks run normally.

A successful download consumes its UUID partial and removes its matching source metadata sidecar. Interrupted downloads may retain both; recursive Stop does not delete unverified artifacts.
While another program holds the partial or the sidecar open, resuming, committing, removing the
spent sidecar and discarding a stopped download are tried again for up to five seconds, each time
reading the sidecar again; discard removes the partial before the sidecar that names it. A partial
still held then fails the resume as in use and is kept, never replaced by a new partial. What
still cannot be removed is logged with its path.

## Open with uploads

Open-with changes are queued once per copy with the latest dirty revision. By default
(`openWithUploadAction: "ask"`), each dirty copy asks before uploading; choosing `"upload"` in
Settings > Transfers (held out of live preview until Save) or ticking automatic upload for one
file in the "File changed" dialog uploads saved revisions without prompting while the copy's
connection stays open. An upload acknowledges only its captured revision; newer saves remain
pending. While a copy's upload is in flight its queued revision is neither asked about nor
started again, because a transfer to that file is already active; it uploads or surfaces once
after the in-flight upload settles. Other watched copies are unaffected. Failed uploads and
failed sync acknowledgements fall back to a retryable confirmation dialog rather than looping
automatic retries in the background. An admission refusal because an older upload is still
running also keeps the newer revision retryable. Later dismisses the question without marking
the copy synced; disconnect retains unsynced copies for recovery. Queue and revision regressions
live in `openWithRecovery.test.tsx` and `local_fs::open_with::tests`.

## Drag and drop contracts

Internal drags default to Move between local directories or within one remote connection; uploads, downloads and transfers between connections default to Copy. Ctrl requests Copy, Shift requests Move, and Ctrl+Shift is rejected. Copy/delete moves across endpoints are unavailable: `canMoveBetween` in `src/shared/movePolicy.ts` allows Move only between local directories or within one remote connection, and drag-and-drop, paste after Cut and the transfer routing all apply it, for files and folders alike. A refused paste keeps the cut so the user can copy instead; the routing refuses such a Move before any copy starts and never deletes a source after a copy. The backend can still reject a server rename; its error is surfaced without substituting Copy.

A selection reports what each of its names did — copied, moved, skipped or failed — plus whether a move left its source in place (`src/features/transfers/transferBatchResult.ts`). A skip is the user's own answer (a declined overwrite question, a name that left the listing) and is not reported as a failure; a refused item is counted and named once for the whole selection, and a move that could not finish says separately that the originals are still there. Paste after Cut clears the clipboard only when every name actually moved, so a refused or partly refused move can be pasted again. Nothing retries a refused item on its own.

The cursor badge shows the source icon and name/count plus Move or Copy over a valid destination. An unavailable destination uses the existing not-allowed cursor, without a separate symbol badge; disconnected servers retain the existing connect-first panel. Without a destination it shows the picked-up name/count without an action. Source rows retain ordinary selection. Folder rows and visible address breadcrumb segments highlight only for an accepted action. An address segment supplies its absolute path, including parent directories and roots; it does not navigate when dropped on. Background drops in the other pane use its current directory. Same-directory, self and descendant destinations are rejected before dispatch, with backend path validation remaining authoritative for aliases and races.

Incoming Explorer drops support the same address segments and remain Copy-only; outgoing native drags also advertise Copy only. Editing the address or hovering its separators does not select a destination.

Local single-file moves use filesystem rename with explicit overwrite approval, rather than copying and later deleting by path. Only a cross-volume rename error activates the verified file fallback: the source is held open denying writes/deletes, bytes are copied into a unique destination-side temporary file, flushed, and SHA-256 plus length are checked against rereads of both files. The temporary file is published by its still-protected handle, then the source is deleted through its original protected handle. This works without USN support and uses bounded buffers for large files. Other rename errors do not activate the fallback. Before publication, failure removes only the owned temporary object; after publication, a source-deletion failure retains the verified destination and reports an error. Existing ancestor-path, memory-mapped-write and power-loss limitations still apply. Recursive local folder moves retain the verified recursive route.

Rename and single-file copy request replacement only when the caller passes `overwrite: true`, after the user resolves a detected conflict (MoveTo, paste, drag or remote F2). A missing or `false` flag selects the no-replace path locally and in `session_rename`, subject to the remote protocol limitations above. Remote F2, including a change of letter case, first requests no-replace and retries with overwrite only after confirmation of an `alreadyExists` response. A successful rename to a free name needs no extra confirmation.

`fs_copy_file` uses the same staged copy as recursive local copies: bytes go to a unique hidden sibling, the source must keep its length and modification time, the sibling is synced and only then committed under the overwrite policy. A failure before commit removes only that sibling; an existing target keeps its old content and a new target never appears partially written.

On Unix, the cross-volume fallback uses the same length and SHA-256 checks. It preserves the
source permissions and modification time, publishes by rename (approved replacement) or hard
exclusive rename (no replacement), and rechecks the published object's identity and digest before
verified source deletion. Only `EXDEV` activates it. Editor recovery uses the same cross-volume path and retains
an already published recovery copy if source deletion fails. Unchanged editor copies are removed
only after their saved signature matches descriptor metadata and the final name/version check.
Tests: `verified_move::tests`, `unix_file::tests`, `edit_recovery::tests` and the explicitly
configured two-volume `commands::fs::drag_move_tests::cross_volume_disk_move`.

Unix no-replace publication and local rename use Linux `renameat2(RENAME_NOREPLACE)` or macOS
`renamex_np(RENAME_EXCL)`, including for directories and filesystems without hard links such as
FAT. Only an unsupported-operation error enables the regular-file hard-link fallback; collisions,
permissions, missing paths, full disks and `EXDEV` are returned unchanged. The fallback verifies
the source entry before unlinking it; directories are refused if exclusive rename is unavailable.
An existing destination, including an empty directory or a dangling link, is never replaced.
Tests: `no_replace_rename_moves_files_and_folders_but_keeps_taken_names`,
`unix_file::tests::concurrent_no_replace_renames_publish_only_one_source` and
`unix_file::tests::hard_link_fallback_is_only_used_for_unsupported_exclusive_rename`.
CI's blocking `rust-test-unix` (`ubuntu-22.04`) job runs `no_replace_on_fat_needs_no_hard_links` on a mounted FAT32
image: file/directory collisions, a download including its resume record, and verified Move.
Native guarantees follow [Linux renameat2](https://man7.org/linux/man-pages/man2/rename.2.html)
and [Apple renamex_np](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/man/man2/rename.2).

Address breadcrumbs explicitly opt back into pointer events during drag; the browser regression uses real mouse movement with production CSS. Windows handle publication follows [FILE_RENAME_INFO](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_rename_info).
