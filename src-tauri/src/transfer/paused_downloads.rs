//! Tracks paused single-file downloads by attempt id so a later Stop (or
//! disconnect) discards the partial files the pause kept, and a Stop that
//! overtakes an unwinding pause takes its pause mark back cleanly.
//!
//! Kept in `transfer` alongside `upload_staging` so both `application` and
//! `native_drag` share one lock-ordered registry without crossing layer
//! boundaries.

use crate::transfer::upload_staging;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

/// Paused downloads by attempt, so a stop that comes later can still take
/// back what the pause kept.
static PAUSED_DOWNLOADS: LazyLock<Mutex<HashMap<String, PathBuf>>> =
    LazyLock::new(Default::default);

/// An attempt carrying on from a pause now owns what that pause kept.
pub(crate) fn claim_destination(destination: &Path) {
    PAUSED_DOWNLOADS
        .lock()
        .unwrap()
        .retain(|_, kept| *kept != destination);
}

/// Atomically consumes a pause mark for `transfer_id` under the paused-download
/// lock and records `destination` if the cancellation was a pause.
///
/// Returns `true` when the cancellation was a pause (caller should keep the
/// partial) and `false` when it was a stop (caller should discard it).
pub(crate) fn record_if_paused(transfer_id: &str, destination: PathBuf) -> bool {
    let mut kept = PAUSED_DOWNLOADS.lock().unwrap();
    let paused = upload_staging::take_pause_mark(transfer_id);
    // Not capped: an entry leaves with the Resume or the Stop of its row,
    // and a disconnect stops every paused row.
    if paused {
        kept.insert(transfer_id.to_owned(), destination);
    }
    paused
}

/// A Stop for `transfer_id`: cancels any pending pause mark and returns any
/// retained download destination or upload staging record for cleanup.
pub(crate) fn stop(
    transfer_id: &str,
) -> (
    Option<PathBuf>,
    Option<(upload_staging::Key, String, String)>,
) {
    let mut kept = PAUSED_DOWNLOADS.lock().unwrap();
    let staged = upload_staging::stop(transfer_id);
    (kept.remove(transfer_id), staged)
}

/// Drops retained paused-download entries whose attempt id starts with `prefix`
/// (e.g. a recursive walk's `{id}:file:` children on discard or disconnect).
pub(crate) fn remove_prefix(prefix: &str) {
    PAUSED_DOWNLOADS
        .lock()
        .unwrap()
        .retain(|id, _| !id.starts_with(prefix));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remove_prefix_drops_only_matching_walk_children() {
        let walk = format!("walk-{}:file:", uuid::Uuid::new_v4());
        let child_a = format!("{walk}1");
        let child_b = format!("{walk}2");
        let other = format!("other-{}", uuid::Uuid::new_v4());

        {
            let mut kept = PAUSED_DOWNLOADS.lock().unwrap();
            kept.insert(child_a.clone(), PathBuf::from("a.bin"));
            kept.insert(child_b.clone(), PathBuf::from("b.bin"));
            kept.insert(other.clone(), PathBuf::from("other.bin"));
        }

        remove_prefix(&walk);

        let mut kept = PAUSED_DOWNLOADS.lock().unwrap();
        assert!(!kept.contains_key(&child_a));
        assert!(!kept.contains_key(&child_b));
        assert!(kept.remove(&other).is_some());
    }
}

/// Moves a paused macOS drag-out download's partial artifact and resume sidecar
/// out of its hidden staging directory into the final destination's parent so a
/// subsequent Resume (`transfer_download(..., resume: true)`) continues from
/// the exact byte offset, while a subsequent Stop discards them cleanly.
///
/// Returns `true` if the cancellation was a pause, `false` otherwise.
#[cfg(target_os = "macos")]
pub(crate) async fn preserve_drag_out_stage(
    transfer_id: &str,
    staged_path: &Path,
    dest_path: &Path,
) -> bool {
    if !record_if_paused(transfer_id, dest_path.to_path_buf()) {
        return false;
    }
    let Some(parent) = dest_path.parent() else {
        PAUSED_DOWNLOADS.lock().unwrap().remove(transfer_id);
        return true;
    };
    let paths = crate::protocol::transfer_file::retained_paths(staged_path);
    if paths.is_empty() {
        // Paused before any partial or sidecar was written; nothing to keep on disk.
        PAUSED_DOWNLOADS.lock().unwrap().remove(transfer_id);
        return true;
    }
    let mut moved: Vec<PathBuf> = Vec::with_capacity(paths.len());
    for source in paths {
        let Some(name) = source.file_name() else {
            continue;
        };
        let target = parent.join(name);
        if let Err(err) = crate::protocol::transfer_file::rename_no_replace(&source, &target).await
        {
            log::warn!(
                "Could not preserve paused drag-out artifact {} -> {}: {err:#}",
                source.display(),
                target.display()
            );
            for previously_moved in moved {
                let _ = tokio::fs::remove_file(previously_moved).await;
            }
            PAUSED_DOWNLOADS.lock().unwrap().remove(transfer_id);
            return true;
        }
        moved.push(target);
    }
    // If a Stop overtook this Pause while the artifacts were being moved out of
    // the stage, Stop's own discard ran before they arrived in `parent`.
    let still_kept = PAUSED_DOWNLOADS.lock().unwrap().contains_key(transfer_id);
    if !still_kept {
        crate::protocol::transfer_file::discard(dest_path).await;
    }
    true
}
