//! The stages of one walk after its scan: folders, files, and the removal
//! of a moved source.
use super::*;

/// What every stage of one walk works with.
#[derive(Clone, Copy)]
pub(super) struct Walk<'a> {
    pub(super) sessions: &'a Sessions,
    pub(super) progress: Option<&'a ProgressEmitter>,
    pub(super) intent: &'a Intent,
    pub(super) token: &'a CancellationToken,
    pub(super) observer: Option<&'a DeliveryObserver>,
}

/// Whether a local target treats names differing only in case as one file.
fn target_ignores_case(target: &Endpoint) -> bool {
    let Endpoint::Local { path } = target else {
        return false;
    };
    #[cfg(windows)]
    {
        let _ = path;
        true
    }
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        for ancestor in Path::new(path).ancestors() {
            let bytes = if ancestor.as_os_str().is_empty() {
                b".".as_slice()
            } else {
                ancestor.as_os_str().as_bytes()
            };
            let Ok(raw) = CString::new(bytes) else {
                continue;
            };
            // SAFETY: `raw` is a NUL-terminated path passed to POSIX `pathconf`.
            let value = unsafe { libc::pathconf(raw.as_ptr(), libc::_PC_CASE_SENSITIVE) };
            if value >= 0 {
                return value == 0;
            }
        }
        true
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = path;
        false
    }
}

fn target_key(fold_case: bool, relative: &str) -> String {
    if fold_case {
        relative.to_lowercase()
    } else {
        relative.to_owned()
    }
}

/// Metadata captured from the existing target directory listing during
/// `make_directories`, reused for conditional folder-merge conflict checks
/// without extra listings or interactive pauses mid-transfer.
#[derive(Clone, Debug)]
pub(super) struct TargetFileMeta {
    pub(super) size: u64,
    pub(super) modified: Option<String>,
    pub(super) modified_precision: Option<crate::protocol::TimestampPrecision>,
}

/// Fail-closed timestamp comparison: returns `true` only when both entries
/// carry exact UTC timestamps and `source` is strictly more than 1 second
/// newer than `target` (respecting ADR 0005's 1-second boundary).
fn is_strictly_newer(source: &Entry, target: &TargetFileMeta) -> bool {
    if source.modified_precision != Some(crate::protocol::TimestampPrecision::Exact)
        || target.modified_precision != Some(crate::protocol::TimestampPrecision::Exact)
    {
        return false;
    }
    let (Some(src_str), Some(dst_str)) = (source.modified.as_deref(), target.modified.as_deref())
    else {
        return false;
    };
    let (Ok(src_ts), Ok(dst_ts)) = (
        src_str.parse::<jiff::Timestamp>(),
        dst_str.parse::<jiff::Timestamp>(),
    ) else {
        return false;
    };
    src_ts.as_second() - dst_ts.as_second() > 1
}

/// Decides whether an existing file inside a merged folder may be overwritten.
/// Missing, coarse, or within-1-second timestamps never overwrite silently
/// under `OverwriteIfNewer` (or equal-size `OverwriteIfNewerOrDifferentSize`).
pub(super) fn should_overwrite_in_merge(
    policy: ConflictPolicy,
    source: &Entry,
    target: &TargetFileMeta,
) -> bool {
    match policy {
        ConflictPolicy::Overwrite => true,
        ConflictPolicy::Skip => false,
        ConflictPolicy::OverwriteIfNewer => is_strictly_newer(source, target),
        ConflictPolicy::OverwriteIfNewerOrDifferentSize => {
            source.size != target.size || is_strictly_newer(source, target)
        }
    }
}

/// Creates the walk's folders on the target, recording the ones it made, and
/// returns the metadata of files already there when existing files are
/// conditionally or unconditionally replaced or skipped.
pub(super) async fn make_directories(
    walk: &Walk<'_>,
    manifest: &self::manifest::Manifest,
    first_file: &Option<FolderFile>,
    journal: &mut Journal,
    wrote_target: &mut bool,
) -> Result<HashMap<String, TargetFileMeta>> {
    let Walk {
        sessions,
        progress,
        intent,
        token,
        ..
    } = *walk;
    let note_existing =
        intent.overwrite || intent.skip_existing || intent.conflict_policy.is_some();
    let fold_case = note_existing && target_ignores_case(&intent.target);
    let mut existing_targets: HashMap<String, TargetFileMeta> = HashMap::new();
    let mut conflict_bytes = 0usize;
    // Folders this attempt made: one an earlier attempt made may already hold more.
    let mut made_now = HashSet::new();
    // Cached listings of existing remote parents so `D` sibling subdirs issue 1 LIST, not `D`.
    let mut parent_listings: HashMap<String, HashMap<String, bool>> = HashMap::new();
    for entry in manifest.entries.iter().filter(|e| e.directory) {
        check_cancel(token)?;
        // A folder made on a server waits its turn like a file sent there.
        if matches!(intent.target, Endpoint::Remote { .. }) {
            file_notice(progress, intent, "queued", first_file.clone())();
        }
        let (parent, name) = entry
            .relative
            .rsplit_once('/')
            .unwrap_or(("", entry.relative.as_str()));
        let fresh_parent = !entry.relative.is_empty() && made_now.contains(parent);
        let created = if matches!(intent.target, Endpoint::Remote { .. })
            && !entry.relative.is_empty()
            && !fresh_parent
        {
            if !parent_listings.contains_key(parent) {
                let entries = listing(sessions, &intent.target, parent, token)
                    .await
                    .map_err(|error| CommandError::at_path(error, intent.target.path(parent)))?;
                parent_listings.insert(
                    parent.to_owned(),
                    entries
                        .into_iter()
                        .map(|child| (child.name, child.is_directory))
                        .collect(),
                );
            }
            match parent_listings
                .get(parent)
                .and_then(|children| children.get(name))
            {
                Some(&true) => false,
                Some(&false) => {
                    let full = intent.target.path(&entry.relative);
                    return Err(CommandError::at_path(
                        anyhow::anyhow!("Destination directory is occupied by a file: {full}"),
                        full,
                    ));
                }
                None => {
                    let made = mkdir(
                        sessions,
                        &intent.target,
                        &entry.relative,
                        true,
                        token,
                        status_notice(progress, intent, "progress"),
                    )
                    .await
                    .map_err(|error| {
                        CommandError::at_path(error, intent.target.path(&entry.relative))
                    })?;
                    if made && let Some(children) = parent_listings.get_mut(parent) {
                        children.insert(name.to_owned(), true);
                    }
                    made
                }
            }
        } else {
            mkdir(
                sessions,
                &intent.target,
                &entry.relative,
                fresh_parent,
                token,
                status_notice(progress, intent, "progress"),
            )
            .await
            .map_err(|error| CommandError::at_path(error, intent.target.path(&entry.relative)))?
        };
        #[cfg(target_os = "macos")]
        if matches!(
            (&intent.source, &intent.target),
            (Endpoint::Remote { .. }, Endpoint::Local { .. })
        ) {
            crate::local_fs::provenance::mark_quarantine(Path::new(
                &intent.target.path(&entry.relative),
            ));
        }
        *wrote_target = true;
        if created {
            made_now.insert(entry.relative.as_str());
            journal.created_dirs.insert(entry.relative.clone());
            if matches!(intent.target, Endpoint::Local { .. }) {
                journal.directories.insert(
                    entry.relative.clone(),
                    identity::capture_async(std::path::PathBuf::from(
                        intent.target.path(&entry.relative),
                    ))
                    .await?,
                );
            }
        } else if note_existing && !journal.created_dirs.contains(&entry.relative) {
            let children = listing(sessions, &intent.target, &entry.relative, token).await?;
            if matches!(intent.target, Endpoint::Remote { .. }) {
                parent_listings.insert(
                    entry.relative.clone(),
                    children
                        .iter()
                        .map(|child| (child.name.clone(), child.is_directory))
                        .collect(),
                );
            }
            for child in children {
                let relative = if entry.relative.is_empty() {
                    child.name
                } else {
                    format!("{}/{}", entry.relative, child.name)
                };
                conflict_bytes = conflict_bytes
                    .saturating_add(relative.len() + std::mem::size_of::<TargetFileMeta>())
                    .saturating_add(child.modified_at.as_ref().map_or(0, String::len));
                anyhow::ensure!(
                    conflict_bytes <= self::manifest::MAX_MANIFEST_BYTES,
                    "Destination conflict manifest exceeds memory budget"
                );
                existing_targets.insert(
                    target_key(fold_case, &relative),
                    TargetFileMeta {
                        size: child.size,
                        modified: child.modified_at,
                        modified_precision: child.modified_at_precision,
                    },
                );
                anyhow::ensure!(
                    existing_targets.len() <= self::manifest::MAX_ENTRIES,
                    "Destination conflict manifest exceeds entry budget"
                );
            }
        }
    }
    // A file an earlier attempt delivered stands while its source is unchanged.
    Ok(existing_targets)
}

async fn copy_concurrency(sessions: &Sessions, intent: &Intent) -> usize {
    match (&intent.source, &intent.target) {
        (Endpoint::Local { .. }, Endpoint::Local { .. }) => 1,
        (Endpoint::Local { .. }, Endpoint::Remote { connection_id, .. })
        | (Endpoint::Remote { connection_id, .. }, Endpoint::Local { .. }) => sessions
            .pool_for(connection_id)
            .await
            .map_or(1, |pool| pool.max_concurrency()),
        (
            Endpoint::Remote {
                connection_id: source_id,
                ..
            },
            Endpoint::Remote {
                connection_id: target_id,
                ..
            },
        ) => {
            if source_id == target_id {
                sessions
                    .pool_for(source_id)
                    .await
                    .map_or(1, |pool| (pool.max_concurrency() / 2).max(1))
            } else {
                let src = sessions
                    .pool_for(source_id)
                    .await
                    .map_or(1, |pool| pool.max_concurrency());
                let dst = sessions
                    .pool_for(target_id)
                    .await
                    .map_or(1, |pool| pool.max_concurrency());
                src.min(dst).max(1)
            }
        }
    }
}

async fn cancel_active_files(
    active_ids: &HashSet<String>,
    sessions: &Sessions,
    intent: &Intent,
    retain_for_walk: bool,
) {
    let retain_staging = retain_for_walk
        && !matches!(
            (&intent.source, &intent.target),
            (Endpoint::Local { .. }, Endpoint::Local { .. })
                | (Endpoint::Remote { .. }, Endpoint::Remote { .. })
        );
    if retain_staging {
        for file_id in active_ids {
            upload_resume::mark_paused(file_id);
        }
    }
    for endpoint in [&intent.source, &intent.target] {
        if let Some(pool) = sessions.pool_for(endpoint.connection()).await {
            for file_id in active_ids {
                pool.cancel(file_id);
                pool.cancel(&format!("{file_id}:src"));
                pool.cancel(&format!("{file_id}:dst"));
            }
        }
    }
}

struct FileCopyOutcome {
    file_id: String,
    relative: String,
    collision_key: String,
    size: u64,
    modified: Option<String>,
    existed: bool,
    ours_if_found: bool,
    source_receipt: Option<identity::Receipt>,
    aggregate: Option<crate::transfer::progress::AggregateGuard>,
    result: Result<Option<identity::Receipt>>,
}

/// Copies the walk's files, recording each one delivered, and reports the
/// walk's bytes as it goes. A file that fails is reported and the rest go on.
pub(super) fn verify_local_source_receipt(
    expected: identity::Receipt,
    actual: Result<identity::Receipt>,
) -> Result<identity::Receipt> {
    match actual {
        Ok(actual) if actual == expected => Ok(expected),
        Ok(_) => Err(CommandError::new(
            ErrorCode::IntegrityMismatch,
            "Source changed during transfer; source retained",
        )
        .into()),
        Err(err) => Err(err),
    }
}

pub(super) async fn copy_files(
    walk: &Walk<'_>,
    manifest: &self::manifest::Manifest,
    file_count: u64,
    existing_targets: &HashMap<String, TargetFileMeta>,
    journal: &mut Journal,
    report: &mut Report,
) -> Result<()> {
    let Walk {
        sessions,
        progress,
        intent,
        token,
        ..
    } = *walk;
    let fold_case_target = target_ignores_case(&intent.target);
    let fold_case = !existing_targets.is_empty() && fold_case_target;
    let delivered = |journal: &Journal, entry: &Entry| {
        journal
            .done
            .get(&entry.relative)
            .is_some_and(|(size, modified)| *size == entry.size && *modified == entry.modified)
    };
    // What the walk has put in place on its target so far.
    let landed = |journal: &Journal| {
        journal
            .created_dirs
            .len()
            .saturating_add(journal.done.len()) as u64
    };
    let total_bytes = manifest
        .entries
        .iter()
        .fold(0u64, |total, entry| total.saturating_add(entry.size));
    // A resumed row carries on from the bytes its paused attempt delivered.
    let mut completed_bytes = manifest
        .entries
        .iter()
        .filter(|entry| !entry.directory && delivered(journal, entry))
        .fold(0u64, |total, entry| total.saturating_add(entry.size));
    // So do files the pause cut short, which carry on from what they kept;
    // left out, the row would drop back to the files before them.
    let resumable_by_relative: HashMap<&str, u64> = journal
        .in_flight
        .iter()
        .filter_map(|relative| {
            let entry = manifest
                .entries
                .iter()
                .find(|entry| !entry.directory && &entry.relative == relative)?;
            let kept = match (&intent.source, &intent.target) {
                (Endpoint::Remote { .. }, Endpoint::Local { .. }) => {
                    crate::protocol::transfer_file::resumable_len(Path::new(
                        &intent.target.path(relative),
                    ))
                }
                (Endpoint::Local { .. }, Endpoint::Remote { connection_id, .. }) => {
                    upload_resume::staged_len(&upload_resume::Key {
                        connection_id: connection_id.clone(),
                        remote_path: intent.target.path(relative),
                    })
                }
                _ => None,
            }?;
            Some((entry.relative.as_str(), kept.min(entry.size)))
        })
        .collect();
    let resumable = resumable_by_relative
        .values()
        .copied()
        .fold(0u64, u64::saturating_add);
    let _parent_aggregate = progress.map(|progress| {
        progress.begin_aggregate_parent(
            intent.id.clone(),
            intent.target.connection().into(),
            completed_bytes,
            completed_bytes.saturating_add(resumable),
            total_bytes,
            landed(journal),
        )
    });
    // The scan is the first moment the size of the job is known; without
    // this the row shows "0 B / 0 B" until a file finishes. It is also the
    // moment the target's folders are all in place.
    if let Some(progress) = progress {
        progress.send(TransferProgressPayload {
            bytes: Some(completed_bytes.saturating_add(resumable)),
            total: Some(total_bytes),
            landed: Some(landed(journal)),
            ..TransferProgressPayload::status(
                intent.id.clone(),
                intent.target.connection(),
                "progress",
            )
        });
    }

    let local = matches!(
        (&intent.source, &intent.target),
        (Endpoint::Local { .. }, Endpoint::Local { .. })
    );
    let mut pending: VecDeque<(u64, &Entry)> = (1u64..)
        .zip(manifest.entries.iter().filter(|e| !e.directory))
        .collect();
    let mut in_flight: tokio::task::JoinSet<FileCopyOutcome> = tokio::task::JoinSet::new();
    let mut active_ids: HashSet<String> = HashSet::new();
    let mut active_keys: HashSet<String> = HashSet::new();
    let mut cancel_dispatched = false;
    let mut fatal_error: Option<anyhow::Error> = None;

    while !in_flight.is_empty()
        || (!pending.is_empty() && !token.is_cancelled() && fatal_error.is_none())
    {
        if !token.is_cancelled() && fatal_error.is_none() && !pending.is_empty() {
            let limit = copy_concurrency(sessions, intent).await;
            while in_flight.len() < limit
                && !pending.is_empty()
                && !token.is_cancelled()
                && fatal_error.is_none()
            {
                let Some(next_idx) = pending.iter().position(|(_, entry)| {
                    !active_keys.contains(&target_key(fold_case_target, &entry.relative))
                }) else {
                    break;
                };
                let (number, entry) = pending.remove(next_idx).unwrap();
                if delivered(journal, entry) {
                    if let Some(expected) = journal.sources.get(&entry.relative) {
                        match identity::capture_async(std::path::PathBuf::from(
                            intent.source.path(&entry.relative),
                        ))
                        .await
                        {
                            Ok(actual) if actual == *expected => {}
                            Ok(_) => {
                                fatal_error = Some(
                                    CommandError::new(
                                        ErrorCode::IntegrityMismatch,
                                        "Source identity changed while paused; restart the operation",
                                    )
                                    .into(),
                                );
                                break;
                            }
                            Err(err) => {
                                fatal_error = Some(err);
                                break;
                            }
                        }
                    }
                    report.completed += 1;
                    continue;
                }
                // Ownership affects rollback bookkeeping, not overwrite consent.
                // A receipt check cannot make a later unconditional rename safe
                // against external writers; never silently broaden consent.
                let ours = journal.created_files.contains(&entry.relative);
                let existing_meta = if ours {
                    None
                } else {
                    existing_targets.get(&target_key(fold_case, &entry.relative))
                };
                let existed = existing_meta.is_some();
                let merge_policy = intent.effective_conflict_policy();
                if let Some(target_meta) = existing_meta {
                    let allow = match merge_policy {
                        ConflictPolicy::Overwrite => intent.overwrite,
                        other => should_overwrite_in_merge(other, entry, target_meta),
                    };
                    if !allow && (intent.skip_existing || intent.conflict_policy.is_some()) {
                        report.skipped += 1;
                        continue;
                    }
                }
                let file_overwrite = match merge_policy {
                    ConflictPolicy::Overwrite => intent.overwrite,
                    ConflictPolicy::Skip => false,
                    ConflictPolicy::OverwriteIfNewer
                    | ConflictPolicy::OverwriteIfNewerOrDifferentSize => existed,
                };
                // A download the pause cut short kept its partial; carry on from it.
                let resume = journal.in_flight.contains(&entry.relative);
                // Remote uploads verify and return the source receipt inside
                // `upload_staged` (2x reads instead of 4x); local-to-local copies
                // capture the receipt here on the blocking pool.
                let source_receipt = if local {
                    match identity::capture_async(std::path::PathBuf::from(
                        intent.source.path(&entry.relative),
                    ))
                    .await
                    {
                        Ok(receipt) => Some(receipt),
                        Err(err) => {
                            fatal_error = Some(err);
                            break;
                        }
                    }
                } else {
                    None
                };
                journal.done.remove(&entry.relative);
                journal.in_flight.insert(entry.relative.clone());

                let file_id = format!("{}:file:{number}", intent.id);
                let collision_key = target_key(fold_case_target, &entry.relative);
                // The row names the file it is on, and how far through the files.
                let file = FolderFile {
                    number,
                    count: file_count,
                    path: entry.relative.clone(),
                };
                // Roll this file's own byte reports into the walk's row, so a
                // single large file no longer looks frozen between boundaries.
                let aggregate = progress.map(|progress| {
                    progress.aggregate_into(
                        file_id.clone(),
                        Aggregate {
                            parent_id: intent.id.clone(),
                            connection_id: intent.target.connection().into(),
                            base: completed_bytes,
                            initial_bytes: if resume {
                                resumable_by_relative
                                    .get(entry.relative.as_str())
                                    .copied()
                                    .unwrap_or(0)
                            } else {
                                0
                            },
                            total: total_bytes,
                            landed: landed(journal),
                            file: file.clone(),
                        },
                    )
                });
                // A file to or from a server waits for a connection and a free
                // transfer slot. The row says so until the file's own notice that
                // it has started, which the aggregate passes on.
                file_notice(
                    progress,
                    intent,
                    if local { "progress" } else { "queued" },
                    Some(file),
                )();
                // Whether a file found at the name after a cancel can only be this one.
                let ours_if_found = match intent.target {
                    Endpoint::Local { .. } => {
                        std::fs::symlink_metadata(intent.target.path(&entry.relative)).is_err()
                    }
                    // Without overwrite, a name already taken would have failed the copy.
                    Endpoint::Remote { .. } => !file_overwrite,
                };
                active_ids.insert(file_id.clone());
                active_keys.insert(collision_key.clone());

                let task_sessions = sessions.clone();
                let task_progress = progress.cloned();
                let task_intent = intent.clone();
                let task_token = token.clone();
                let relative = entry.relative.clone();
                let size = entry.size;
                let modified = entry.modified.clone();
                let owner = intent.id.clone();
                in_flight.spawn(crate::local_fs::target_reservation::OWNER.scope(
                    owner,
                    async move {
                        let result = copy_file(
                            &task_sessions,
                            task_progress.as_ref(),
                            &task_intent,
                            file_id.clone(),
                            &relative,
                            super::io::CopyOptions {
                                overwrite: file_overwrite,
                                resume,
                            },
                            &task_token,
                        )
                        .await;
                        FileCopyOutcome {
                            file_id,
                            relative,
                            collision_key,
                            size,
                            modified,
                            existed,
                            ours_if_found,
                            source_receipt,
                            aggregate,
                            result,
                        }
                    },
                ));
            }
            if fatal_error.is_some() && !cancel_dispatched && !active_ids.is_empty() {
                cancel_dispatched = true;
                cancel_active_files(&active_ids, sessions, intent, token.is_cancelled()).await;
            }
        }

        if in_flight.is_empty() {
            break;
        }

        let joined = if cancel_dispatched {
            in_flight.join_next().await
        } else {
            tokio::select! {
                biased;
                _ = token.cancelled() => {
                    cancel_dispatched = true;
                    cancel_active_files(&active_ids, sessions, intent, true).await;
                    continue;
                }
                joined = in_flight.join_next() => joined,
            }
        };
        let Some(joined) = joined else {
            break;
        };
        let outcome = match joined {
            Ok(outcome) => outcome,
            Err(join_err) => {
                if fatal_error.is_none() {
                    fatal_error = Some(anyhow::anyhow!("Recursive copy task failed: {join_err}"));
                }
                if !cancel_dispatched {
                    cancel_dispatched = true;
                    cancel_active_files(&active_ids, sessions, intent, token.is_cancelled()).await;
                }
                continue;
            }
        };
        active_ids.remove(&outcome.file_id);
        active_keys.remove(&outcome.collision_key);

        let result = if token.is_cancelled() {
            outcome.result.or_else(|_| {
                check_cancel(token)?;
                Ok(None)
            })
        } else {
            outcome.result
        };
        // A cancel cuts a file off wherever it is, even just after it was
        // put in place. One that landed whole counts as delivered: a resume
        // would find its name taken, and a stop would leave it behind.
        let result = match result {
            Err(_)
                if token.is_cancelled()
                    && outcome.ours_if_found
                    && matches!(
                        stamps(
                            sessions,
                            &intent.target,
                            [&outcome.relative],
                            &CancellationToken::new(),
                        )
                        .await
                        .ok()
                        .and_then(|mut found| found.remove(&outcome.relative)),
                        Some(
                            Stamp::Local(identity::Receipt { size, .. })
                                | Stamp::Remote { size, .. }
                        ) if size == outcome.size
                    ) =>
            {
                Ok(None)
            }
            result => result,
        };
        let completed = result.is_ok();
        let mut reported_bytes = None;
        match result {
            Ok(upload_receipt) => {
                let mut settle_err = None;
                if let Some(receipt) = upload_receipt {
                    journal.sources.insert(outcome.relative.clone(), receipt);
                } else if let Some(expected) = outcome.source_receipt {
                    let actual = identity::capture_async(std::path::PathBuf::from(
                        intent.source.path(&outcome.relative),
                    ))
                    .await;
                    match verify_local_source_receipt(expected, actual) {
                        Ok(receipt) => {
                            journal.sources.insert(outcome.relative.clone(), receipt);
                        }
                        Err(err) => settle_err = Some(err),
                    }
                } else if matches!(intent.source, Endpoint::Local { .. }) {
                    // Cancel raced a committed upload: record the source receipt
                    // so a later resume still checks source identity.
                    match identity::capture_async(std::path::PathBuf::from(
                        intent.source.path(&outcome.relative),
                    ))
                    .await
                    {
                        Ok(receipt) => {
                            journal.sources.insert(outcome.relative.clone(), receipt);
                        }
                        Err(err) => settle_err = Some(err),
                    }
                }
                if settle_err.is_none()
                    && let Some(observer) = walk.observer
                    && let Err(err) = observer(Delivery::File(&outcome.relative))
                {
                    settle_err = Some(err);
                }
                // Cancellation can race a successful commit. Capture the
                // receipt even then, so Stop can verify the landed file.
                // A server's files are stamped only if the walk pauses.
                if settle_err.is_none() && matches!(intent.target, Endpoint::Local { .. }) {
                    match stamp_local(&intent.target, &outcome.relative).await {
                        Ok(stamp) => {
                            journal.targets.insert(outcome.relative.clone(), stamp);
                        }
                        Err(err) => settle_err = Some(err),
                    }
                }
                if let Some(err) = settle_err {
                    drop(outcome.aggregate);
                    if fatal_error.is_none() {
                        fatal_error = Some(err);
                    }
                    if !cancel_dispatched && !active_ids.is_empty() {
                        cancel_dispatched = true;
                        cancel_active_files(&active_ids, sessions, intent, token.is_cancelled())
                            .await;
                    }
                    continue;
                }
                report.completed += 1;
                completed_bytes = completed_bytes.saturating_add(outcome.size);
                journal
                    .done
                    .insert(outcome.relative.clone(), (outcome.size, outcome.modified));
                if !outcome.existed {
                    journal.created_files.insert(outcome.relative.clone());
                }
                journal.in_flight.remove(&outcome.relative);
                let current_landed = landed(journal);
                reported_bytes = Some(
                    outcome
                        .aggregate
                        .and_then(|guard| guard.complete(completed_bytes, current_landed))
                        .unwrap_or(completed_bytes),
                );
                // Lets a test interrupt the walk at a known point.
                #[cfg(test)]
                tests::after_file(&intent.id);
            }
            Err(error) => {
                drop(outcome.aggregate);
                if !token.is_cancelled() {
                    journal.in_flight.remove(&outcome.relative);
                }
                if report.errors.len() < 100 {
                    report
                        .errors
                        .push(CommandError::from_anyhow(&CommandError::at_path(
                            error,
                            intent.source.path(&outcome.relative),
                        )));
                }
            }
        }
        if let Some(progress) = progress {
            progress.send(TransferProgressPayload {
                // A failed file keeps its last partial byte count in the row.
                bytes: if completed { reported_bytes } else { None },
                total: Some(total_bytes),
                landed: Some(landed(journal)),
                ..TransferProgressPayload::status(
                    intent.id.clone(),
                    intent.target.connection(),
                    "progress",
                )
            });
        }
    }

    if let Some(error) = fatal_error {
        return Err(error);
    }
    check_cancel(token)?;
    Ok(())
}

/// Ends a move: checks the source is what was copied, then removes it, files
/// before their folders, each only while it still is what was copied.
pub(super) async fn remove_source(
    walk: &Walk<'_>,
    manifest: &mut self::manifest::Manifest,
    source_directories: &HashMap<String, identity::Receipt>,
    journal: &mut Journal,
    report: &mut Report,
) -> Result<()> {
    let Walk {
        sessions,
        intent,
        token,
        ..
    } = *walk;
    anyhow::ensure!(
        report.skipped == 0,
        "Existing files were skipped; source retained"
    );
    let mut verified = scan(sessions, &intent.source, false, token).await?;
    manifest.entries.sort_by(|a, b| a.relative.cmp(&b.relative));
    verified.entries.sort_by(|a, b| a.relative.cmp(&b.relative));
    anyhow::ensure!(
        manifest.entries == verified.entries,
        "Source changed; copied files retained and source not deleted"
    );
    #[cfg(test)]
    tests::before_delete(&intent.id);
    // From here the target holds the only copy of what the source loses.
    journal.source_deletion_started = true;
    for entry in manifest.entries.iter().rev() {
        check_cancel(token)?;
        let _target = if entry.directory {
            None
        } else {
            let Some(Stamp::Local(expected)) = journal.targets.get(&entry.relative) else {
                anyhow::bail!("Destination ownership unavailable; source retained");
            };
            Some(
                identity::protect_async(
                    std::path::PathBuf::from(intent.target.path(&entry.relative)),
                    expected.clone(),
                    false,
                )
                .await?,
            )
        };
        let expected = if entry.directory {
            source_directories.get(&entry.relative)
        } else {
            journal.sources.get(&entry.relative)
        }
        .context("Source identity unavailable; source retained")?;
        if let Err(error) = io::remove_local(&intent.source, &entry.relative, expected, false).await
        {
            let path = intent.source.path(&entry.relative);
            log::warn!(
                "Move copied every file, but could not remove the original {path}: {error:#}"
            );
            report.source_not_removed = Some(path.clone());
            return Err(CommandError::at_path(error, path));
        }
    }
    Ok(())
}
