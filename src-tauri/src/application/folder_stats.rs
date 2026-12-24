//! On-demand recursive folder statistics (subfolder count, file count, total bytes)
//! with live progress reporting, cooperative cancellation, and symlink/cycle protection.

use crate::ipc::{CommandError, CommandResult, ErrorCode, NO_SESSION};
use crate::local_fs::filesystem_safety as safety;
use crate::protocol::{StatsListing, validate_listing, validate_remote_path};
use crate::security::connection_guard::{is_safe_path_segment, is_safe_remote_path_argument};
use crate::session::Sessions;
use crate::transfer::transfer_pool::TransferPool;
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Runtime};
use tokio_util::sync::CancellationToken;

const FOLDER_STATS_PROGRESS_EVENT: &str = "folder-stats:progress";
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const MAX_LOCAL_DEPTH: usize = 128;
const MAX_REMOTE_DEPTH: usize = 64;
const MAX_REMOTE_DIRS: usize = 100_000;
const MAX_ACTIVE_OPERATIONS: usize = 16;
const MAX_CANCELLED_BEFORE_START: usize = 256;
const DEFAULT_REMOTE_LIST_TIMEOUT_MS: u64 = 60_000;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderStats {
    pub folders: u64,
    pub files: u64,
    pub total_bytes: u64,
    /// Symbolic links, junctions or reparse points skipped without following.
    pub skipped_links: u64,
    /// Entries or subfolders that could not be read.
    pub skipped_unreadable: u64,
    /// Set when a depth or directory cap stopped part of the walk.
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderStatsProgress {
    pub request_id: String,
    pub folders: u64,
    pub files: u64,
    pub total_bytes: u64,
    pub skipped_links: u64,
    pub skipped_unreadable: u64,
}

impl FolderStats {
    fn to_progress(&self, request_id: &str) -> FolderStatsProgress {
        FolderStatsProgress {
            request_id: request_id.to_owned(),
            folders: self.folders,
            files: self.files,
            total_bytes: self.total_bytes,
            skipped_links: self.skipped_links,
            skipped_unreadable: self.skipped_unreadable,
        }
    }
}

struct Control {
    token: CancellationToken,
    connection_id: Option<String>,
}

static OPERATIONS: LazyLock<Mutex<HashMap<String, Control>>> = LazyLock::new(Default::default);
static CANCELLED_BEFORE_START: LazyLock<Mutex<VecDeque<String>>> = LazyLock::new(Default::default);

struct OperationGuard(String);

impl Drop for OperationGuard {
    fn drop(&mut self) {
        OPERATIONS.lock().unwrap().remove(&self.0);
    }
}

fn validate_request_id(request_id: &str) -> CommandResult<()> {
    uuid::Uuid::parse_str(request_id)
        .map(|_| ())
        .map_err(|_| CommandError::new(ErrorCode::InvalidInput, "Invalid folder stats request ID"))
}

fn register_operation(
    sessions: &Sessions,
    request_id: &str,
    connection_id: Option<String>,
) -> CommandResult<(OperationGuard, CancellationToken)> {
    validate_request_id(request_id)?;
    let mut operations = OPERATIONS.lock().unwrap();
    let mut cancelled = CANCELLED_BEFORE_START.lock().unwrap();
    if let Some(pos) = cancelled.iter().position(|id| id == request_id) {
        cancelled.remove(pos);
        return Err(CommandError::new(
            ErrorCode::Cancelled,
            "Operation cancelled",
        ));
    }
    if operations.contains_key(request_id) {
        return Err(CommandError::new(
            ErrorCode::InvalidInput,
            "Folder stats request is already running",
        ));
    }
    if operations.len() >= MAX_ACTIVE_OPERATIONS {
        return Err(CommandError::new(
            ErrorCode::ResourceLimit,
            "Too many folder stats requests are active",
        ));
    }
    let token = sessions.shutdown_token().child_token();
    operations.insert(
        request_id.to_owned(),
        Control {
            token: token.clone(),
            connection_id,
        },
    );
    Ok((OperationGuard(request_id.to_owned()), token))
}

/// Cancels an active or not-yet-started folder stats request by UUID.
pub(crate) fn cancel(request_id: &str) {
    if uuid::Uuid::parse_str(request_id).is_err() {
        return;
    }
    let operations = OPERATIONS.lock().unwrap();
    if let Some(control) = operations.get(request_id) {
        control.token.cancel();
        return;
    }
    let mut cancelled = CANCELLED_BEFORE_START.lock().unwrap();
    if cancelled.iter().any(|id| id == request_id) {
        return;
    }
    if cancelled.len() == MAX_CANCELLED_BEFORE_START {
        cancelled.pop_front();
    }
    cancelled.push_back(request_id.to_owned());
}

/// Cancels every active remote folder stats walk bound to `connection_id`.
pub(crate) fn close_connection(connection_id: &str) {
    for control in OPERATIONS.lock().unwrap().values() {
        if control.connection_id.as_deref() == Some(connection_id) {
            control.token.cancel();
        }
    }
}

pub(crate) fn emit_progress<R: Runtime>(app: &AppHandle<R>, progress: FolderStatsProgress) {
    let _ = app.emit(FOLDER_STATS_PROGRESS_EVENT, progress);
}

fn check_cancelled(token: &CancellationToken) -> CommandResult<()> {
    if token.is_cancelled() {
        Err(CommandError::new(
            ErrorCode::Cancelled,
            "Operation cancelled",
        ))
    } else {
        Ok(())
    }
}

pub(crate) async fn count_local<R: Runtime>(
    app: &AppHandle<R>,
    sessions: &Sessions,
    request_id: &str,
    local_path: &Path,
) -> CommandResult<FolderStats> {
    let app = app.clone();
    count_local_with_progress(
        sessions,
        request_id,
        local_path,
        MAX_LOCAL_DEPTH,
        move |progress| emit_progress(&app, progress),
    )
    .await
}

async fn count_local_with_progress<F>(
    sessions: &Sessions,
    request_id: &str,
    local_path: &Path,
    max_depth: usize,
    on_progress: F,
) -> CommandResult<FolderStats>
where
    F: Fn(FolderStatsProgress) + Send + 'static,
{
    if local_path.as_os_str().is_empty() {
        return Err(CommandError::new(
            ErrorCode::InvalidInput,
            "Folder path is required",
        ));
    }
    let (_guard, token) = register_operation(sessions, request_id, None)?;
    let root = local_path.to_path_buf();
    let req_id = request_id.to_owned();
    tokio::task::spawn_blocking(move || walk_local(&root, &req_id, max_depth, &token, &on_progress))
        .await
        .map_err(|error| CommandError::new(ErrorCode::Internal, error.to_string()))?
}

fn walk_local<F>(
    root: &Path,
    request_id: &str,
    max_depth: usize,
    token: &CancellationToken,
    on_progress: &F,
) -> CommandResult<FolderStats>
where
    F: Fn(FolderStatsProgress),
{
    check_cancelled(token)?;
    safety::ensure_path_no_reparse_points_now(root).map_err(CommandError::from)?;
    let root_meta = std::fs::symlink_metadata(root).map_err(CommandError::from)?;
    if safety::is_reparse_point(&root_meta) {
        return Err(CommandError::new(
            ErrorCode::LinkNotFollowed,
            "Refusing to traverse a symbolic link, junction, or reparse point",
        ));
    }
    if !root_meta.is_dir() {
        return Err(CommandError::new(
            ErrorCode::InvalidInput,
            "Path is not a folder",
        ));
    }
    safety::validate_read_source_sync(root).map_err(CommandError::from)?;
    let root_entries = std::fs::read_dir(root).map_err(CommandError::from)?;

    #[cfg(unix)]
    let mut visited_inodes: HashSet<(u64, u64)> = {
        use std::os::unix::fs::MetadataExt;
        HashSet::from([(root_meta.dev(), root_meta.ino())])
    };

    let mut stats = FolderStats::default();
    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
    let mut last_emit = Instant::now();

    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut process_dir = |entries: std::fs::ReadDir,
                           depth: usize,
                           stats: &mut FolderStats,
                           queue: &mut VecDeque<(PathBuf, usize)>,
                           last_emit: &mut Instant|
     -> CommandResult<()> {
        for entry in entries {
            check_cancelled(token)?;
            let Ok(entry) = entry else {
                stats.skipped_unreadable += 1;
                continue;
            };
            let child_path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&child_path) else {
                stats.skipped_unreadable += 1;
                continue;
            };
            if safety::is_reparse_point(&meta) {
                stats.skipped_links += 1;
                continue;
            }
            if meta.is_dir() {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    if !visited_inodes.insert((meta.dev(), meta.ino())) {
                        stats.skipped_links += 1;
                        continue;
                    }
                }
                stats.folders += 1;
                if depth + 1 > max_depth {
                    stats.truncated = true;
                } else {
                    queue.push_back((child_path, depth + 1));
                }
            } else if meta.is_file() {
                stats.files += 1;
                stats.total_bytes = stats.total_bytes.saturating_add(meta.len());
            }
            if last_emit.elapsed() >= PROGRESS_INTERVAL {
                on_progress(stats.to_progress(request_id));
                *last_emit = Instant::now();
            }
        }
        Ok(())
    };

    process_dir(root_entries, 0, &mut stats, &mut queue, &mut last_emit)?;
    while let Some((dir, depth)) = queue.pop_front() {
        check_cancelled(token)?;
        // Never walk into FTPeach's protected application/data directory when
        // inspecting an ancestor folder such as %APPDATA% or $HOME.
        if safety::validate_read_source_sync(&dir).is_err() {
            stats.skipped_unreadable += 1;
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            stats.skipped_unreadable += 1;
            continue;
        };
        process_dir(entries, depth, &mut stats, &mut queue, &mut last_emit)?;
    }

    check_cancelled(token)?;
    Ok(stats)
}

#[derive(Clone, Copy)]
struct RemoteWalkLimits {
    max_depth: usize,
    max_dirs: usize,
}

impl Default for RemoteWalkLimits {
    fn default() -> Self {
        Self {
            max_depth: MAX_REMOTE_DEPTH,
            max_dirs: MAX_REMOTE_DIRS,
        }
    }
}

fn normalize_remote_dir(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn join_remote_dir(parent: &str, child: &str) -> String {
    let base = parent.trim_end_matches('/');
    if base.is_empty() {
        format!("/{child}")
    } else {
        format!("{base}/{child}")
    }
}

async fn list_remote_dir(
    pool: &TransferPool,
    sessions: &Sessions,
    timeout: Duration,
    path: &str,
    token: &CancellationToken,
) -> CommandResult<StatsListing> {
    check_cancelled(token)?;
    validate_remote_path(path).map_err(|error| CommandError::from_anyhow(&error))?;
    let found: Arc<Mutex<Option<StatsListing>>> = Arc::new(Mutex::new(None));
    let found_by_task = found.clone();
    let list_path = path.to_owned();
    let task_id = uuid::Uuid::new_v4().to_string();
    let work = pool.run_unmetered(
        task_id.clone(),
        Box::new(move |backend| {
            Box::pin(async move {
                let listing = tokio::time::timeout(timeout, backend.list_for_stats(&list_path))
                    .await
                    .map_err(anyhow::Error::from)??;
                validate_listing(&listing.entries)?;
                *found_by_task.lock().unwrap() = Some(listing);
                Ok(())
            })
        }),
    );
    tokio::pin!(work);
    tokio::select! {
        biased;
        _ = token.cancelled() => {
            pool.cancel(&task_id);
            if !sessions.is_shutting_down() {
                let _ = work.await;
            }
            return Err(CommandError::new(ErrorCode::Cancelled, "Operation cancelled"));
        }
        result = &mut work => {
            result.map_err(|error| CommandError::from_anyhow(&error))?;
        }
    }
    found.lock().unwrap().take().ok_or_else(|| {
        CommandError::new(ErrorCode::Internal, "Remote listing did not return entries")
    })
}

struct RemoteWalkState {
    limits: RemoteWalkLimits,
    stats: FolderStats,
    visited: HashSet<String>,
    dirs_queued: usize,
}

impl RemoteWalkState {
    fn new(root: &str, limits: RemoteWalkLimits) -> Self {
        Self {
            limits,
            stats: FolderStats::default(),
            visited: HashSet::from([root.to_owned()]),
            dirs_queued: 1,
        }
    }

    fn absorb(
        &mut self,
        parent: &str,
        depth: usize,
        listing: StatsListing,
        next_level: &mut Vec<(String, usize)>,
    ) {
        self.stats.skipped_links = self
            .stats
            .skipped_links
            .saturating_add(listing.skipped_links);
        for child in listing.entries {
            if !is_safe_path_segment(&child.name) {
                self.stats.skipped_unreadable += 1;
                continue;
            }
            if child.is_directory {
                let child_path = join_remote_dir(parent, &child.name);
                let normalized = normalize_remote_dir(&child_path);
                if !self.visited.insert(normalized) {
                    self.stats.skipped_links += 1;
                    continue;
                }
                self.stats.folders += 1;
                // shortcut: depth and directory caps share the single `truncated` flag.
                if depth + 1 > self.limits.max_depth || self.dirs_queued >= self.limits.max_dirs {
                    self.stats.truncated = true;
                } else {
                    self.dirs_queued += 1;
                    next_level.push((child_path, depth + 1));
                }
            } else {
                self.stats.files += 1;
                self.stats.total_bytes = self.stats.total_bytes.saturating_add(child.size);
            }
        }
    }
}

pub(crate) async fn count_remote<R: Runtime>(
    app: &AppHandle<R>,
    sessions: &Sessions,
    request_id: &str,
    connection_id: &str,
    remote_path: &str,
) -> CommandResult<FolderStats> {
    let app = app.clone();
    count_remote_with_progress(
        sessions,
        request_id,
        connection_id,
        remote_path,
        RemoteWalkLimits::default(),
        move |progress| emit_progress(&app, progress),
    )
    .await
}

async fn count_remote_with_progress<F>(
    sessions: &Sessions,
    request_id: &str,
    connection_id: &str,
    remote_path: &str,
    limits: RemoteWalkLimits,
    on_progress: F,
) -> CommandResult<FolderStats>
where
    F: Fn(FolderStatsProgress),
{
    validate_remote_path(remote_path).map_err(|error| CommandError::from_anyhow(&error))?;
    if !is_safe_remote_path_argument(remote_path) {
        return Err(CommandError::new(
            ErrorCode::InvalidInput,
            "Path must not contain carriage return or newline characters",
        ));
    }
    let (_guard, token) = register_operation(sessions, request_id, Some(connection_id.to_owned()))?;
    let Some(pool) = sessions.pool_for(connection_id).await else {
        return Err(CommandError::new(ErrorCode::ConnectionLost, NO_SESSION));
    };
    let timeout_ms = sessions.browse_timeout_ms_for(connection_id).await;
    let timeout = Duration::from_millis(if timeout_ms == 0 {
        DEFAULT_REMOTE_LIST_TIMEOUT_MS
    } else {
        timeout_ms
    });
    let concurrency = pool.max_concurrency().clamp(1, 4);

    let root = normalize_remote_dir(remote_path);
    let root_listing = list_remote_dir(&pool, sessions, timeout, &root, &token).await?;

    let mut state = RemoteWalkState::new(&root, limits);
    let mut current_level: Vec<(String, usize)> = Vec::new();
    let mut last_emit = Instant::now();

    state.absorb(&root, 0, root_listing, &mut current_level);

    if !current_level.is_empty() {
        on_progress(state.stats.to_progress(request_id));
        last_emit = Instant::now();
    }

    while !current_level.is_empty() {
        check_cancelled(&token)?;
        let mut next_level: Vec<(String, usize)> = Vec::new();
        let level_token = token.child_token();
        let mut in_flight = tokio::task::JoinSet::new();
        let mut iter = current_level.into_iter();
        let mut fatal_error: Option<CommandError> = None;

        while fatal_error.is_none() {
            while in_flight.len() < concurrency {
                let Some((dir_path, depth)) = iter.next() else {
                    break;
                };
                let pool = pool.clone();
                let sessions = sessions.clone();
                let child_token = level_token.clone();
                in_flight.spawn(async move {
                    let result =
                        list_remote_dir(&pool, &sessions, timeout, &dir_path, &child_token).await;
                    (dir_path, depth, result)
                });
            }
            if in_flight.is_empty() {
                break;
            }
            let joined = tokio::select! {
                biased;
                _ = token.cancelled() => {
                    fatal_error = Some(CommandError::new(ErrorCode::Cancelled, "Operation cancelled"));
                    break;
                }
                next = in_flight.join_next() => next,
            };
            match joined {
                Some(Ok((dir_path, depth, Ok(listing)))) => {
                    state.absorb(&dir_path, depth, listing, &mut next_level);
                    if last_emit.elapsed() >= PROGRESS_INTERVAL {
                        on_progress(state.stats.to_progress(request_id));
                        last_emit = Instant::now();
                    }
                }
                Some(Ok((_, _, Err(error)))) => match error.code {
                    ErrorCode::PermissionDenied | ErrorCode::NotFound => {
                        state.stats.skipped_unreadable += 1;
                    }
                    ErrorCode::LinkNotFollowed => {
                        state.stats.folders = state.stats.folders.saturating_sub(1);
                        state.stats.skipped_links += 1;
                    }
                    _ => {
                        fatal_error = Some(error);
                    }
                },
                Some(Err(join_err)) => {
                    fatal_error = Some(CommandError::new(
                        ErrorCode::Internal,
                        format!("Remote folder stats task failed: {join_err}"),
                    ));
                }
                None => break,
            }
        }

        if let Some(error) = fatal_error {
            level_token.cancel();
            while in_flight.join_next().await.is_some() {}
            return Err(error);
        }
        current_level = next_level;
    }

    check_cancelled(&token)?;
    Ok(state.stats)
}

#[cfg(test)]
pub(crate) async fn count_local_for_test(
    sessions: &Sessions,
    request_id: &str,
    local_path: &Path,
) -> CommandResult<FolderStats> {
    count_local_with_progress(sessions, request_id, local_path, MAX_LOCAL_DEPTH, |_| {}).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::memory_backend::{MemoryBackend, Remote};
    use crate::protocol::EntryInfo;
    use crate::session::{Session, SessionMeta};
    use crate::transfer::transfer_pool::{BoxBackend, PoolSize};
    use std::sync::atomic::Ordering;

    fn file_entry(name: &str, size: u64) -> EntryInfo {
        EntryInfo {
            name: name.to_owned(),
            is_directory: false,
            size,
            modified_at: None,
            modified_at_precision: None,
            permissions: None,
            owner: None,
            group: None,
        }
    }

    fn dir_entry(name: &str) -> EntryInfo {
        EntryInfo {
            name: name.to_owned(),
            is_directory: true,
            size: 0,
            modified_at: None,
            modified_at_precision: None,
            permissions: None,
            owner: None,
            group: None,
        }
    }

    fn listing(entries: Vec<EntryInfo>, skipped_links: u64) -> StatsListing {
        StatsListing {
            entries,
            skipped_links,
        }
    }

    async fn mount_memory_session(
        sessions: &Sessions,
        connection_id: &str,
        remote: Arc<Remote>,
        pool_size: PoolSize,
    ) -> crate::session::SessionSlot {
        let slot = sessions.slot_for(connection_id);
        let pool_remote = remote.clone();
        let pool = TransferPool::new(
            Arc::new(move || {
                let remote = pool_remote.clone();
                Box::pin(async move {
                    Ok(Box::new(MemoryBackend::over_server(remote, "mem")) as BoxBackend)
                })
            }),
            pool_size,
        );
        assert!(sessions.register_pool(connection_id, &slot, pool.clone()));
        assert!(sessions.register_metadata(
            connection_id,
            &slot,
            SessionMeta {
                server: "mem".to_owned(),
                origin_base: "sftp://mem".to_owned(),
                browse_timeout_ms: 5_000,
            },
        ));
        *slot.lock().await = Some(Session {
            browse_client: Box::new(MemoryBackend::over_server(remote, "mem")),
            server: "mem".to_owned(),
            origin_base: "sftp://mem".to_owned(),
            transfer_pool: pool,
            browse_timeout_ms: 5_000,
            browse_config: None,
        });
        slot
    }

    #[cfg(windows)]
    fn create_dir_link(target: &Path, link: &Path) {
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .expect("spawn mklink /J");
        assert!(
            status.status.success(),
            "mklink /J failed: {}",
            String::from_utf8_lossy(&status.stderr)
        );
    }

    #[cfg(unix)]
    fn create_dir_link(target: &Path, link: &Path) {
        std::os::unix::fs::symlink(target, link).expect("create directory symlink");
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("ftpeach-folder-stats-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn local_counts_nested_folders_files_and_bytes_and_skips_symlink_cycles() {
        let dir = TempDir::new();
        let root = dir.path().join("project");
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        std::fs::create_dir_all(root.join("empty")).unwrap();
        std::fs::write(root.join("top.bin"), vec![1u8; 100]).unwrap();
        std::fs::write(root.join("a/mid.bin"), vec![2u8; 250]).unwrap();
        std::fs::write(root.join("a/b/leaf.bin"), vec![3u8; 50]).unwrap();
        // Self-referential link back to root must never recurse or double-count.
        let loop_link = root.join("a").join("loop_to_root");
        create_dir_link(&root, &loop_link);

        let sessions = Sessions::default();
        let id = uuid::Uuid::new_v4().to_string();
        let stats = count_local_with_progress(&sessions, &id, &root, MAX_LOCAL_DEPTH, |_| {})
            .await
            .unwrap();
        let _ = std::fs::remove_dir(&loop_link).or_else(|_| std::fs::remove_file(&loop_link));

        assert_eq!(
            stats,
            FolderStats {
                folders: 3, // a, a/b, empty
                files: 3,
                total_bytes: 400,
                skipped_links: 1,
                skipped_unreadable: 0,
                truncated: false,
            }
        );
    }

    #[tokio::test]
    async fn local_refuses_symlink_root_and_missing_or_file_root() {
        let dir = TempDir::new();
        let real = dir.path().join("real");
        std::fs::create_dir(&real).unwrap();
        let link = dir.path().join("link_root");
        create_dir_link(&real, &link);
        let file = dir.path().join("plain.txt");
        std::fs::write(&file, b"hi").unwrap();

        let sessions = Sessions::default();
        let err = count_local_with_progress(
            &sessions,
            &uuid::Uuid::new_v4().to_string(),
            &link,
            MAX_LOCAL_DEPTH,
            |_| {},
        )
        .await
        .unwrap_err();
        let _ = std::fs::remove_dir(&link).or_else(|_| std::fs::remove_file(&link));
        assert_eq!(err.code, ErrorCode::LinkNotFollowed);

        let err = count_local_with_progress(
            &sessions,
            &uuid::Uuid::new_v4().to_string(),
            &file,
            MAX_LOCAL_DEPTH,
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);

        let err = count_local_with_progress(
            &sessions,
            &uuid::Uuid::new_v4().to_string(),
            &dir.path().join("missing"),
            MAX_LOCAL_DEPTH,
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::NotFound);
    }

    #[tokio::test]
    async fn local_depth_cap_marks_truncated_instead_of_recursing_unboundedly() {
        let dir = TempDir::new();
        let root = dir.path().join("deep");
        std::fs::create_dir_all(root.join("l1/l2/l3")).unwrap();
        std::fs::write(root.join("l1/l2/l3/hidden.bin"), vec![0u8; 99]).unwrap();

        let sessions = Sessions::default();
        let stats = count_local_with_progress(
            &sessions,
            &uuid::Uuid::new_v4().to_string(),
            &root,
            2,
            |_| {},
        )
        .await
        .unwrap();

        assert_eq!(stats.folders, 3); // l1, l2, l3 (l3 discovered at depth 3 > max_depth 2)
        assert_eq!(stats.files, 0);
        assert!(stats.truncated);
        assert_eq!(stats.skipped_unreadable, 0);
    }

    #[tokio::test]
    async fn cancel_before_start_aborts_immediately() {
        let dir = TempDir::new();
        let sessions = Sessions::default();
        let id = uuid::Uuid::new_v4().to_string();
        cancel(&id);

        let err = count_local_with_progress(&sessions, &id, dir.path(), MAX_LOCAL_DEPTH, |_| {})
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Cancelled);
    }

    #[tokio::test]
    async fn remote_counts_via_transfer_pool_without_blocking_browse_client() {
        let remote = Arc::new(Remote::default());
        {
            let mut tree = remote.tree.lock().unwrap();
            tree.insert(
                "/site".to_owned(),
                listing(
                    vec![
                        dir_entry("assets"),
                        dir_entry("logs"),
                        file_entry("index.html", 120),
                    ],
                    1,
                ),
            );
            tree.insert(
                "/site/assets".to_owned(),
                listing(
                    vec![file_entry("app.js", 400), file_entry("app.css", 80)],
                    0,
                ),
            );
            tree.insert(
                "/site/logs".to_owned(),
                listing(vec![file_entry("access.log", 1_000)], 2),
            );
        }

        let sessions = Sessions::default();
        let slot =
            mount_memory_session(&sessions, "conn-1", remote.clone(), PoolSize::Capped(2)).await;

        // Hold the browse slot lock for the entire count to prove remote stats
        // uses only the transfer pool and never blocks pane navigation.
        let _browse_held = slot.lock().await;

        let progress_events = Arc::new(Mutex::new(Vec::new()));
        let captured = progress_events.clone();
        let stats = count_remote_with_progress(
            &sessions,
            &uuid::Uuid::new_v4().to_string(),
            "conn-1",
            "/site",
            RemoteWalkLimits::default(),
            move |progress| captured.lock().unwrap().push(progress),
        )
        .await
        .unwrap();

        assert_eq!(
            stats,
            FolderStats {
                folders: 2,
                files: 4,
                total_bytes: 1_600,
                skipped_links: 3,
                skipped_unreadable: 0,
                truncated: false,
            }
        );
        assert!(
            !progress_events.lock().unwrap().is_empty(),
            "expected at least one live progress update before subfolders finish"
        );
    }

    #[tokio::test]
    async fn remote_skips_unreadable_subfolder_but_fails_on_connection_loss() {
        let remote = Arc::new(Remote::default());
        {
            let mut tree = remote.tree.lock().unwrap();
            tree.insert(
                "/root".to_owned(),
                listing(
                    vec![
                        dir_entry("ok"),
                        dir_entry("secret"),
                        file_entry("a.txt", 10),
                    ],
                    0,
                ),
            );
            tree.insert(
                "/root/ok".to_owned(),
                listing(vec![file_entry("b.txt", 25)], 0),
            );
            remote.list_errors.lock().unwrap().insert(
                "/root/secret".to_owned(),
                (ErrorCode::PermissionDenied, "denied"),
            );
        }

        let sessions = Sessions::default();
        let _slot =
            mount_memory_session(&sessions, "conn-2", remote.clone(), PoolSize::Capped(2)).await;

        let stats = count_remote_with_progress(
            &sessions,
            &uuid::Uuid::new_v4().to_string(),
            "conn-2",
            "/root",
            RemoteWalkLimits::default(),
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(stats.folders, 2);
        assert_eq!(stats.files, 2);
        assert_eq!(stats.total_bytes, 35);
        assert_eq!(stats.skipped_unreadable, 1);

        // Connection loss on a subfolder must fail the entire count rather than
        // reporting partial numbers as complete.
        remote.list_errors.lock().unwrap().insert(
            "/root/secret".to_owned(),
            (ErrorCode::ConnectionLost, "connection dropped"),
        );
        let err = count_remote_with_progress(
            &sessions,
            &uuid::Uuid::new_v4().to_string(),
            "conn-2",
            "/root",
            RemoteWalkLimits::default(),
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::ConnectionLost);
    }

    #[tokio::test]
    async fn remote_cancel_and_disconnect_abort_stalled_walk_promptly() {
        let remote = Arc::new(Remote::default());
        remote.stall_list.store(true, Ordering::SeqCst);

        let sessions = Sessions::default();
        let _slot =
            mount_memory_session(&sessions, "conn-3", remote.clone(), PoolSize::Capped(1)).await;

        let req_id = uuid::Uuid::new_v4().to_string();
        let sessions_clone = sessions.clone();
        let req_clone = req_id.clone();
        let started = remote.list_started.notified();
        let handle = tokio::spawn(async move {
            count_remote_with_progress(
                &sessions_clone,
                &req_clone,
                "conn-3",
                "/slow",
                RemoteWalkLimits::default(),
                |_| {},
            )
            .await
        });
        started.await;
        cancel(&req_id);
        let err = tokio::time::timeout(Duration::from_secs(2), handle)
            .await
            .expect("cancel should unwind stalled remote count promptly")
            .unwrap()
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Cancelled);

        // Closing the connection cancels active remote counts too.
        let req_id2 = uuid::Uuid::new_v4().to_string();
        let sessions_clone2 = sessions.clone();
        let started2 = remote.list_started.notified();
        let handle2 = tokio::spawn(async move {
            count_remote_with_progress(
                &sessions_clone2,
                &req_id2,
                "conn-3",
                "/slow",
                RemoteWalkLimits::default(),
                |_| {},
            )
            .await
        });
        started2.await;
        close_connection("conn-3");
        let err = tokio::time::timeout(Duration::from_secs(2), handle2)
            .await
            .expect("close_connection should unwind stalled remote count promptly")
            .unwrap()
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Cancelled);
    }

    #[tokio::test]
    async fn remote_depth_limit_stops_transparent_server_cycle() {
        let remote = Arc::new(Remote::default());
        // Simulate a server that hides a symlink loop as a normal directory at every depth.
        *remote.entries.lock().unwrap() = vec![dir_entry("loop"), file_entry("f.txt", 4)];

        let sessions = Sessions::default();
        let _slot =
            mount_memory_session(&sessions, "conn-4", remote.clone(), PoolSize::Capped(2)).await;

        let stats = count_remote_with_progress(
            &sessions,
            &uuid::Uuid::new_v4().to_string(),
            "conn-4",
            "/cyclic",
            RemoteWalkLimits {
                max_depth: 3,
                max_dirs: 100,
            },
            |_| {},
        )
        .await
        .unwrap();

        assert!(stats.truncated);
        assert_eq!(stats.folders, 4); // depth 1, 2, 3, and depth-4 child discovered & not entered
        assert_eq!(stats.files, 4); // depths 0, 1, 2, 3
        assert_eq!(stats.total_bytes, 16);
        assert_eq!(stats.skipped_unreadable, 0);
    }

    #[tokio::test]
    async fn remote_link_discovered_on_enter_does_not_inflate_folder_count() {
        let remote = Arc::new(Remote::default());
        {
            let mut tree = remote.tree.lock().unwrap();
            tree.insert(
                "/root".to_owned(),
                listing(
                    vec![
                        dir_entry("real"),
                        dir_entry("proftpd_link"),
                        file_entry("a.txt", 10),
                    ],
                    0,
                ),
            );
            tree.insert(
                "/root/real".to_owned(),
                listing(vec![file_entry("b.txt", 20)], 0),
            );
            remote.list_errors.lock().unwrap().insert(
                "/root/proftpd_link".to_owned(),
                (ErrorCode::LinkNotFollowed, "symlink"),
            );
        }

        let sessions = Sessions::default();
        let _slot =
            mount_memory_session(&sessions, "conn-5", remote.clone(), PoolSize::Capped(2)).await;

        let stats = count_remote_with_progress(
            &sessions,
            &uuid::Uuid::new_v4().to_string(),
            "conn-5",
            "/root",
            RemoteWalkLimits::default(),
            |_| {},
        )
        .await
        .unwrap();

        assert_eq!(
            stats,
            FolderStats {
                folders: 1, // only "real"; "proftpd_link" was deducted on LinkNotFollowed
                files: 2,
                total_bytes: 30,
                skipped_links: 1,
                skipped_unreadable: 0,
                truncated: false,
            }
        );
    }
}
