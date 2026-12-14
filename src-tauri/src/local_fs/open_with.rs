//! Copies opened in an external editor with "Open with…". Each copy records
//! the signature (modification time and length) the server is known to hold:
//! the file as downloaded, then each revision the user uploaded. A copy that
//! no longer matches it carries edits nobody has uploaded, and those are never
//! deleted here; see [`super::edit_recovery`].
//!
//! The registry is mirrored to `copies.json` in the session directory, so a
//! crash leaves enough behind for the next start to tell edited copies from
//! untouched ones. It holds paths and signatures only, never credentials.
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Emitter, Runtime};

use crate::protocol::{ProgressInfo, ProgressSink};

const POLL_INTERVAL: Duration = Duration::from_secs(1);
const PROGRESS_THROTTLE: Duration = Duration::from_millis(100);
pub(crate) const MANIFEST: &str = "copies.json";

/// This process's open-with session directory. Each process gets its own, so
/// shutdown never removes copies owned by another running FTPeach instance.
/// It lives under the data directory: editor copies must survive OS
/// temporary-file cleanup.
#[derive(Clone)]
pub struct OpenWithSession {
    pub dir: PathBuf,
}

impl OpenWithSession {
    pub fn under(data_dir: &Path) -> Self {
        Self {
            dir: data_dir
                .join("edit-sessions")
                .join(uuid::Uuid::new_v4().to_string()),
        }
    }
}

/// Reports an open-with download as `openWith:progress`, at most every 100 ms.
pub fn progress_sink<R: Runtime>(
    app: AppHandle<R>,
    connection_id: String,
    id: String,
) -> ProgressSink {
    #[derive(Serialize, Clone)]
    #[serde(rename_all = "camelCase")]
    struct OpenWithProgress {
        id: String,
        connection_id: String,
        bytes: u64,
        total: u64,
    }

    let last_sent = Mutex::new(None::<std::time::Instant>);
    Arc::new(move |info: ProgressInfo| {
        let ProgressInfo::Progress { bytes, total } = info else {
            return;
        };
        let mut guard = last_sent.lock().unwrap();
        let now = std::time::Instant::now();
        if let Some(prev) = *guard
            && now.duration_since(prev) < PROGRESS_THROTTLE
        {
            return;
        }
        *guard = Some(now);
        drop(guard);
        let _ = app.emit(
            "openWith:progress",
            OpenWithProgress {
                id: id.clone(),
                connection_id: connection_id.clone(),
                bytes,
                total,
            },
        );
    })
}

/// What identifies one revision of a copy on disk.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Signature {
    secs: u64,
    nanos: u32,
    len: u64,
}

impl Signature {
    pub(crate) fn of(path: &Path) -> Option<Self> {
        let meta = std::fs::metadata(path).ok()?;
        Some(Self::from_metadata(&meta))
    }

    pub(crate) fn from_metadata(meta: &std::fs::Metadata) -> Self {
        let modified = meta
            .modified()
            .unwrap_or(SystemTime::UNIX_EPOCH)
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap_or_default();
        Self {
            secs: modified.as_secs(),
            nanos: modified.subsec_nanos(),
            len: meta.len(),
        }
    }

    /// The token the renderer hands back once this revision is uploaded.
    pub(crate) fn revision(&self) -> String {
        format!("{}.{:09}-{}", self.secs, self.nanos, self.len)
    }

    fn parse(revision: &str) -> Option<Self> {
        let (time, len) = revision.split_once('-')?;
        let (secs, nanos) = time.split_once('.')?;
        Some(Self {
            secs: secs.parse().ok()?,
            nanos: nanos.parse().ok()?,
            len: len.parse().ok()?,
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CopyRecord {
    pub(crate) local_path: PathBuf,
    pub(crate) remote_path: String,
    /// `None` when the copy could not be read right after download; such a
    /// copy counts as edited whenever it exists.
    pub(crate) synced: Option<Signature>,
}

impl CopyRecord {
    /// The copy exists and differs from what the server was last given.
    pub(crate) fn has_unsynced_edits(&self) -> bool {
        match Signature::of(&self.local_path) {
            Some(current) => self.synced != Some(current),
            // A sharing/access error is not proof that an edit is clean.
            None => {
                !matches!(std::fs::metadata(&self.local_path), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
            }
        }
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Manifest {
    pub(crate) copies: BTreeMap<String, CopyRecord>,
}

impl Manifest {
    pub(crate) fn read(dir: &Path) -> Option<Self> {
        serde_json::from_slice(&std::fs::read(dir.join(MANIFEST)).ok()?).ok()
    }

    pub(crate) fn write(&self, dir: &Path) -> std::io::Result<()> {
        let staging = dir.join(format!("{MANIFEST}.{}.tmp", uuid::Uuid::new_v4()));
        std::fs::write(&staging, serde_json::to_vec(self)?)?;
        std::fs::rename(&staging, dir.join(MANIFEST)).inspect_err(|_| {
            let _ = std::fs::remove_file(&staging);
        })
    }
}

type ChangeEmitter = Arc<dyn Fn(&str, &str) + Send + Sync>;

/// A copy being watched, and the server account its file lives on.
struct WatchedEntry {
    server: String,
    local_path: PathBuf,
    last: Option<Signature>,
    emit: ChangeEmitter,
}

struct State {
    dir: PathBuf,
    manifest: Manifest,
    polls: HashMap<String, WatchedEntry>,
    ticker_running: bool,
}

#[derive(Clone)]
pub struct OpenWithWatchers {
    inner: Arc<Mutex<State>>,
    /// Serializes `copies.json` writes outside `inner` so disk I/O never holds
    /// the state mutex and a slower write can never overwrite a newer manifest.
    persist_lock: Arc<Mutex<()>>,
    wake_ticker: Arc<tokio::sync::Notify>,
    poll_interval: Duration,
}

impl OpenWithWatchers {
    pub fn watcher_count(&self) -> usize {
        self.inner.lock().unwrap().polls.len()
    }

    /// Read the files, rather than the last poll, so a save just before exit counts.
    pub fn unsynced_count(&self) -> usize {
        let copies: Vec<CopyRecord> = self
            .inner
            .lock()
            .unwrap()
            .manifest
            .copies
            .values()
            .cloned()
            .collect();
        copies
            .iter()
            .filter(|copy| copy.has_unsynced_edits())
            .count()
    }

    /// `dir` is this process's open-with session directory.
    pub fn new(dir: PathBuf) -> Self {
        Self::with_poll_interval(dir, POLL_INTERVAL)
    }

    fn with_poll_interval(dir: PathBuf, poll_interval: Duration) -> Self {
        Self {
            inner: Arc::new(Mutex::new(State {
                dir,
                manifest: Manifest::default(),
                polls: HashMap::new(),
                ticker_running: false,
            })),
            persist_lock: Arc::new(Mutex::new(())),
            wake_ticker: Arc::new(tokio::sync::Notify::new()),
            poll_interval,
        }
    }

    fn persist(&self) {
        let _write_guard = self.persist_lock.lock().unwrap();
        let (dir, snapshot) = {
            let state = self.inner.lock().unwrap();
            (state.dir.clone(), state.manifest.clone())
        };
        if let Err(error) = snapshot.write(&dir) {
            log::warn!("could not record the open-with copies: {error}");
        }
    }

    /// Records a downloaded copy before any editor can change it, so even the
    /// first save after opening differs from the recorded signature.
    pub fn register(&self, id: &str, local_path: PathBuf, remote_path: String) {
        let synced = Signature::of(&local_path);
        {
            let mut state = self.inner.lock().unwrap();
            state.manifest.copies.insert(
                id.to_string(),
                CopyRecord {
                    local_path,
                    remote_path,
                    synced,
                },
            );
        }
        self.persist();
    }

    /// Drops a copy that never reached an editor.
    pub fn forget(&self, id: &str) {
        let removed = {
            let mut state = self.inner.lock().unwrap();
            state.manifest.copies.remove(id).is_some()
        };
        if removed {
            self.persist();
        }
    }

    /// Starts reporting changes to a registered copy, measured from its
    /// recorded signature. `server` is the account the file was downloaded
    /// from, as [`crate::session::Sessions::server_for`] names it.
    pub fn start<R: Runtime>(&self, app: AppHandle<R>, id: String, server: String) {
        let emit: ChangeEmitter = Arc::new(move |copy_id: &str, revision: &str| {
            let _ = app.emit(
                "openWith:changed",
                serde_json::json!({ "id": copy_id, "revision": revision }),
            );
        });
        let should_spawn = {
            let mut state = self.inner.lock().unwrap();
            let Some(record) = state.manifest.copies.get(&id) else {
                return;
            };
            let entry = WatchedEntry {
                server,
                local_path: record.local_path.clone(),
                last: record.synced,
                emit,
            };
            state.polls.insert(id, entry);
            if state.ticker_running {
                false
            } else {
                state.ticker_running = true;
                true
            }
        };

        if should_spawn {
            let inner = Arc::clone(&self.inner);
            let wake_ticker = Arc::clone(&self.wake_ticker);
            let poll_interval = self.poll_interval;
            tokio::spawn(async move {
                let mut interval = tokio::time::interval(poll_interval);
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    tokio::select! {
                        _ = interval.tick() => {}
                        _ = wake_ticker.notified() => {}
                    }
                    let batch: Vec<(String, PathBuf, Option<Signature>)> = {
                        let mut state = inner.lock().unwrap();
                        if state.polls.is_empty() {
                            state.ticker_running = false;
                            break;
                        }
                        state
                            .polls
                            .iter()
                            .map(|(id, entry)| (id.clone(), entry.local_path.clone(), entry.last))
                            .collect()
                    };
                    let changed: Vec<(String, Signature)> =
                        tokio::task::spawn_blocking(move || {
                            let mut out = Vec::new();
                            for (id, path, last) in batch {
                                if let Some(current) = Signature::of(&path)
                                    && last != Some(current)
                                {
                                    out.push((id, current));
                                }
                            }
                            out
                        })
                        .await
                        .unwrap_or_default();

                    if changed.is_empty() {
                        continue;
                    }

                    let mut to_emit = Vec::with_capacity(changed.len());
                    {
                        let mut state = inner.lock().unwrap();
                        for (id, current) in changed {
                            if let Some(entry) = state.polls.get_mut(&id)
                                && entry.last != Some(current)
                            {
                                entry.last = Some(current);
                                to_emit.push((id, current.revision(), Arc::clone(&entry.emit)));
                            }
                        }
                    }
                    for (id, revision, emit) in to_emit {
                        emit(&id, &revision);
                    }
                }
            });
        }
    }

    /// Records that `revision` of the copy is now on the server. A later
    /// revision stays unsynced, and the watcher reports it on its own.
    pub fn mark_synced(&self, id: &str, revision: &str) -> bool {
        let Some(signature) = Signature::parse(revision) else {
            return false;
        };
        let updated = {
            let mut state = self.inner.lock().unwrap();
            let Some(record) = state.manifest.copies.get_mut(id) else {
                return false;
            };
            record.synced = Some(signature);
            true
        };
        if updated {
            self.persist();
        }
        updated
    }

    /// Stops watching. The copy and its record stay: the external app may
    /// still hold it open, and unsynced edits in it must outlive the watch.
    pub fn stop(&self, id: &str) {
        let empty = {
            let mut state = self.inner.lock().unwrap();
            state.polls.remove(id);
            state.polls.is_empty()
        };
        if empty {
            self.wake_ticker.notify_one();
        }
    }

    /// Stops every watcher during application shutdown. The coordinator then
    /// hands the session directory to [`super::edit_recovery`].
    pub fn stop_all(&self) {
        self.inner.lock().unwrap().polls.clear();
        self.wake_ticker.notify_one();
    }

    /// The watched copy of `remote_path` on `server`, whichever pane opened
    /// it. Opening the file again reuses it, so two copies never race each
    /// other back to the server.
    pub fn watched_copy(&self, server: &str, remote_path: &str) -> Option<(String, PathBuf)> {
        let state = self.inner.lock().unwrap();
        state
            .polls
            .iter()
            .filter(|(_, poll)| poll.server == server)
            .find_map(|(id, _)| {
                let record = state.manifest.copies.get(id)?;
                (record.remote_path == remote_path && record.local_path.exists())
                    .then(|| (id.clone(), record.local_path.clone()))
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_process_gets_its_own_session_directory() {
        let data = Path::new("data");
        let first = OpenWithSession::under(data);
        let second = OpenWithSession::under(data);
        assert_ne!(first.dir, second.dir);
        assert_eq!(
            first.dir.parent(),
            Some(data.join("edit-sessions").as_path())
        );
    }

    fn session() -> (PathBuf, OpenWithWatchers) {
        let dir = std::env::temp_dir().join(format!("ftpeach-open-with-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        (dir.clone(), OpenWithWatchers::new(dir))
    }

    fn edit(path: &Path, content: &[u8]) {
        std::fs::write(path, content).unwrap();
        // Filesystems with coarse timestamps still see the length change.
    }

    #[test]
    fn a_revision_token_round_trips() {
        let signature = Signature {
            secs: 1_700_000_000,
            nanos: 5,
            len: 42,
        };
        assert_eq!(Signature::parse(&signature.revision()), Some(signature));
        assert_eq!(Signature::parse("garbage"), None);
    }

    #[test]
    fn the_first_save_after_opening_counts_as_an_unsynced_edit() {
        let (dir, watchers) = session();
        let file = dir.join("page.html");
        std::fs::write(&file, b"server").unwrap();
        watchers.register("a", file.clone(), "/site/page.html".into());
        assert_eq!(watchers.unsynced_count(), 0);
        let manifest = Manifest::read(&dir).unwrap();
        assert!(!manifest.copies["a"].has_unsynced_edits());

        edit(&file, b"edited by the user");
        assert_eq!(watchers.unsynced_count(), 1);
        watchers.stop("a");
        assert_eq!(watchers.unsynced_count(), 1);
        let manifest = Manifest::read(&dir).unwrap();
        assert!(manifest.copies["a"].has_unsynced_edits());
        assert_eq!(manifest.copies["a"].remote_path, "/site/page.html");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_the_uploaded_revision_becomes_synced() {
        let (dir, watchers) = session();
        let file = dir.join("notes.txt");
        std::fs::write(&file, b"v1").unwrap();
        watchers.register("a", file.clone(), "/notes.txt".into());

        edit(&file, b"v2 edited");
        let uploaded = Signature::of(&file).unwrap().revision();
        edit(&file, b"v3 edited again while uploading");
        assert!(watchers.mark_synced("a", &uploaded));
        assert!(Manifest::read(&dir).unwrap().copies["a"].has_unsynced_edits());

        let latest = Signature::of(&file).unwrap().revision();
        assert!(watchers.mark_synced("a", &latest));
        assert_eq!(watchers.unsynced_count(), 0);
        assert!(!Manifest::read(&dir).unwrap().copies["a"].has_unsynced_edits());
        assert!(!watchers.mark_synced("missing", &latest));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_file_opened_again_reuses_its_watched_copy_until_the_watch_stops() {
        let (dir, watchers) = session();
        let file = dir.join("two.txt");
        std::fs::write(&file, b"x").unwrap();
        watchers.register("a", file.clone(), "/two.txt".into());
        assert_eq!(watchers.watched_copy("server", "/two.txt"), None);

        let app = tauri::test::mock_app();
        watchers.start(app.handle().clone(), "a".into(), "server".into());
        assert_eq!(
            watchers.watched_copy("server", "/two.txt"),
            Some(("a".into(), file))
        );
        assert_eq!(watchers.watched_copy("other server", "/two.txt"), None);
        assert_eq!(watchers.watched_copy("server", "/Two.txt"), None);

        watchers.stop("a");
        assert_eq!(watchers.watched_copy("server", "/two.txt"), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_download_reports_its_bytes_at_most_every_100_ms() {
        use tauri::Listener;
        let app = tauri::test::mock_app();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let heard = seen.clone();
        app.listen("openWith:progress", move |event| {
            heard.lock().unwrap().push(event.payload().to_owned());
        });
        let sink = progress_sink(app.handle().clone(), "server".into(), "a".into());
        sink(ProgressInfo::Progress {
            bytes: 1,
            total: 10,
        });
        sink(ProgressInfo::Progress {
            bytes: 2,
            total: 10,
        });
        sink(ProgressInfo::Done);
        assert_eq!(
            *seen.lock().unwrap(),
            [r#"{"id":"a","connectionId":"server","bytes":1,"total":10}"#],
            "within throttle window"
        );
        std::thread::sleep(PROGRESS_THROTTLE + Duration::from_millis(15));
        sink(ProgressInfo::Progress {
            bytes: 5,
            total: 10,
        });
        assert_eq!(
            *seen.lock().unwrap(),
            [
                r#"{"id":"a","connectionId":"server","bytes":1,"total":10}"#,
                r#"{"id":"a","connectionId":"server","bytes":5,"total":10}"#,
            ]
        );
    }

    #[test]
    fn stopping_a_watch_keeps_the_record() {
        let (dir, watchers) = session();
        let file = dir.join("a.txt");
        std::fs::write(&file, b"x").unwrap();
        watchers.register("a", file, "/a.txt".into());
        watchers.stop("a");
        watchers.stop_all();
        assert!(Manifest::read(&dir).unwrap().copies.contains_key("a"));
        watchers.forget("a");
        assert!(Manifest::read(&dir).unwrap().copies.is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn single_ticker_detects_multiple_edits_atomic_save_and_stops_cleanly() {
        use tauri::Listener;
        let dir = std::env::temp_dir().join(format!("ftpeach-ow-multi-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let watchers = OpenWithWatchers::with_poll_interval(dir.clone(), Duration::from_millis(20));

        let file_a = dir.join("a.txt");
        let file_b = dir.join("b.txt");
        std::fs::write(&file_a, b"init-a").unwrap();
        std::fs::write(&file_b, b"init-b").unwrap();
        watchers.register("a", file_a.clone(), "/a.txt".into());
        watchers.register("b", file_b.clone(), "/b.txt".into());

        let app = tauri::test::mock_app();
        let seen = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
        let heard = seen.clone();
        app.listen("openWith:changed", move |event| {
            let value: serde_json::Value = serde_json::from_str(event.payload()).unwrap();
            heard.lock().unwrap().push(value);
        });

        watchers.start(app.handle().clone(), "a".into(), "srv".into());
        watchers.start(app.handle().clone(), "b".into(), "srv".into());
        assert_eq!(watchers.watcher_count(), 2);
        assert!(watchers.inner.lock().unwrap().ticker_running);

        // Concurrent edits: in-place write on `a` and atomic temp+rename save on `b`.
        std::fs::write(&file_a, b"updated-a-content").unwrap();
        let tmp_b = dir.join("b.txt.tmp");
        std::fs::write(&tmp_b, b"atomically-replaced-b-content").unwrap();
        std::fs::rename(&tmp_b, &file_b).unwrap();

        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let ids: std::collections::HashSet<String> = seen
                    .lock()
                    .unwrap()
                    .iter()
                    .filter_map(|v| v.get("id").and_then(|s| s.as_str()).map(str::to_owned))
                    .collect();
                if ids.contains("a") && ids.contains("b") {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("single ticker should report both concurrent edits");

        // Stopping all watchers exits the ticker cleanly.
        watchers.stop_all();
        assert_eq!(watchers.watcher_count(), 0);
        tokio::time::timeout(Duration::from_secs(1), async {
            while watchers.inner.lock().unwrap().ticker_running {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("shared ticker should stop when no watchers remain");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn concurrent_manifest_updates_never_overwrite_newer_state_with_older_snapshot() {
        let (dir, watchers) = session();
        let count = 16usize;
        let files: Vec<PathBuf> = (0..count)
            .map(|i| {
                let p = dir.join(format!("file-{i}.txt"));
                std::fs::write(&p, format!("content-{i}")).unwrap();
                p
            })
            .collect();

        std::thread::scope(|scope| {
            for (i, path) in files.iter().enumerate() {
                let watchers = watchers.clone();
                let path = path.clone();
                scope.spawn(move || {
                    watchers.register(&format!("id-{i}"), path, format!("/file-{i}.txt"));
                });
            }
        });

        let manifest = Manifest::read(&dir).expect("manifest should be valid JSON");
        assert_eq!(manifest.copies.len(), count);
        for i in 0..count {
            assert!(manifest.copies.contains_key(&format!("id-{i}")));
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
