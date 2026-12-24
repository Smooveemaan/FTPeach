//! Cooperative scanning builds a bounded manifest before any mutation.
use super::io::{list_local_dir, listing};
use super::manifest::{Entry, MAX_DEPTH, Manifest};
use super::model::{Endpoint, check_cancel};
use crate::ipc::CommandError;
use crate::local_fs::filesystem_safety as safety;
use crate::protocol::EntryInfo;
use crate::session::Sessions;
use anyhow::{Context, Result};
use std::path::Path;
use tokio_util::sync::CancellationToken;

pub(super) async fn scan(
    sessions: &Sessions,
    source: &Endpoint,
    skip_artifacts: bool,
    token: &CancellationToken,
) -> Result<Manifest> {
    match source {
        Endpoint::Local { path } => {
            let root = path.clone();
            let token = token.clone();
            tokio::task::spawn_blocking(move || scan_local(&root, skip_artifacts, &token))
                .await
                .context("joining local recursive scan")?
        }
        Endpoint::Remote { connection_id, .. } => {
            let concurrency = sessions
                .pool_for(connection_id)
                .await
                .map_or(1, |pool| pool.max_concurrency());
            scan_remote(sessions, source, skip_artifacts, token, concurrency).await
        }
    }
}

fn push_children(
    manifest: &mut Manifest,
    source: &Endpoint,
    parent: &str,
    children: Vec<EntryInfo>,
    skip_artifacts: bool,
    token: &CancellationToken,
) -> Result<()> {
    for child in children {
        check_cancel(token)?;
        // Another transfer's working files, such as a paused upload's
        // staging, are not part of the folder and are not copied with
        // it. A move takes them along: the folder must end up empty.
        if skip_artifacts
            && !child.is_directory
            && crate::protocol::transfer_file::is_artifact_name(&child.name)
        {
            continue;
        }
        anyhow::ensure!(
            match source {
                Endpoint::Local { .. } => {
                    crate::local_fs::fs_listing::is_safe_path_segment(&child.name)
                }
                Endpoint::Remote { .. } => {
                    crate::security::connection_guard::is_safe_path_segment(&child.name)
                }
            },
            "Unsafe recursive entry name"
        );
        let relative = if parent.is_empty() {
            child.name
        } else {
            format!("{parent}/{}", child.name)
        };
        manifest.push(Entry {
            relative,
            directory: child.is_directory,
            size: if child.is_directory { 0 } else { child.size },
            modified: if child.is_directory {
                None
            } else {
                child.modified_at
            },
            modified_precision: if child.is_directory {
                None
            } else {
                child.modified_at_precision
            },
        })?;
    }
    Ok(())
}

fn scan_local(root: &str, skip_artifacts: bool, token: &CancellationToken) -> Result<Manifest> {
    let source = Endpoint::Local {
        path: root.to_owned(),
    };
    let mut manifest = Manifest::default();
    manifest.push(Entry {
        relative: String::new(),
        directory: true,
        size: 0,
        modified: None,
        modified_precision: None,
    })?;
    // Validate the root once; every child directory inside it shares its ancestors.
    safety::validate_read_source_sync(Path::new(root))
        .map_err(|error| CommandError::at_path(error, root.to_owned()))?;
    let mut index = 0;
    while index < manifest.entries.len() {
        check_cancel(token)?;
        if manifest.entries[index].directory {
            let parent = manifest.entries[index].relative.clone();
            let full_path = source.path(&parent);
            if parent.split('/').filter(|p| !p.is_empty()).count() > MAX_DEPTH {
                return Err(CommandError::at_path(
                    anyhow::anyhow!("recursive depth exceeds budget"),
                    full_path,
                ));
            }
            let children = list_local_dir(Path::new(&full_path), token)
                .map_err(|error| CommandError::at_path(error, full_path))?;
            push_children(
                &mut manifest,
                &source,
                &parent,
                children,
                skip_artifacts,
                token,
            )?;
        }
        index += 1;
    }
    Ok(manifest)
}

async fn scan_remote(
    sessions: &Sessions,
    source: &Endpoint,
    skip_artifacts: bool,
    token: &CancellationToken,
    concurrency: usize,
) -> Result<Manifest> {
    let mut manifest = Manifest::default();
    manifest.push(Entry {
        relative: String::new(),
        directory: true,
        size: 0,
        modified: None,
        modified_precision: None,
    })?;
    let mut level_start = 0usize;
    while level_start < manifest.entries.len() {
        check_cancel(token)?;
        let level_end = manifest.entries.len();
        let dirs: Vec<String> = manifest.entries[level_start..level_end]
            .iter()
            .filter(|entry| entry.directory)
            .map(|entry| entry.relative.clone())
            .collect();
        level_start = level_end;
        if dirs.is_empty() {
            break;
        }
        for parent in &dirs {
            if parent.split('/').filter(|p| !p.is_empty()).count() > MAX_DEPTH {
                return Err(CommandError::at_path(
                    anyhow::anyhow!("recursive depth exceeds budget"),
                    source.path(parent),
                ));
            }
        }
        if concurrency <= 1 || dirs.len() <= 1 {
            for parent in dirs {
                check_cancel(token)?;
                let children = listing(sessions, source, &parent, token)
                    .await
                    .map_err(|error| CommandError::at_path(error, source.path(&parent)))?;
                push_children(
                    &mut manifest,
                    source,
                    &parent,
                    children,
                    skip_artifacts,
                    token,
                )?;
            }
        } else {
            let level_token = token.child_token();
            let mut results: Vec<Option<Vec<EntryInfo>>> = vec![None; dirs.len()];
            let mut in_flight = tokio::task::JoinSet::new();
            let mut next_idx = 0usize;
            let mut next_push = 0usize;
            let mut level_error: Option<anyhow::Error> = None;
            while level_error.is_none() && (next_idx < dirs.len() || !in_flight.is_empty()) {
                while next_idx < dirs.len() && in_flight.len() < concurrency {
                    let idx = next_idx;
                    next_idx += 1;
                    let parent = dirs[idx].clone();
                    let sessions = sessions.clone();
                    let source = source.clone();
                    let child_token = level_token.clone();
                    in_flight.spawn(async move {
                        let res = listing(&sessions, &source, &parent, &child_token)
                            .await
                            .map_err(|error| CommandError::at_path(error, source.path(&parent)));
                        (idx, res)
                    });
                }
                if let Some(joined) = in_flight.join_next().await {
                    match joined.context("joining remote scan task") {
                        Ok((idx, Ok(entries))) => {
                            results[idx] = Some(entries);
                            while next_push < dirs.len()
                                && let Some(children) = results[next_push].take()
                            {
                                if let Err(err) = push_children(
                                    &mut manifest,
                                    source,
                                    &dirs[next_push],
                                    children,
                                    skip_artifacts,
                                    token,
                                ) {
                                    level_error = Some(err);
                                    break;
                                }
                                next_push += 1;
                            }
                        }
                        Ok((_, Err(err))) => {
                            level_error = Some(err);
                        }
                        Err(err) => {
                            level_error = Some(err);
                        }
                    }
                }
            }
            if let Some(err) = level_error {
                level_token.cancel();
                while in_flight.join_next().await.is_some() {}
                return Err(err);
            }
        }
        tokio::task::yield_now().await;
    }
    Ok(manifest)
}
