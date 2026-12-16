use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const FLUSH_INTERVAL_MS: u64 = 100;
/// How long a row that was at work must wait before it reads Queued.
const QUEUED_AFTER_WORK: Duration = Duration::from_secs(1);

#[allow(unused_imports)]
pub use crate::protocol::ProgressInfo;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgressPayload {
    pub id: String,
    pub connection_id: String,
    /// "queued" while the transfer waits for a connection or a free slot,
    /// "progress" while it is at work, then "done" or "error". The first two
    /// may come without numbers, which leaves the row's own as they stand.
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<&'static str>,
    /// How many folders and files a folder walk has put in place on its target
    /// so far. The pane showing that target lists it again when this moves, so
    /// what the walk writes shows up while it runs, not only once it ends.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub landed: Option<u64>,
    /// The file a folder walk is on, so its row shows more than the bytes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<FolderFile>,
}

impl TransferProgressPayload {
    /// A notice of `status` without numbers, error or file; set the fields
    /// a notice carries over this one.
    pub fn status(
        id: impl Into<String>,
        connection_id: impl Into<String>,
        status: &'static str,
    ) -> Self {
        Self {
            id: id.into(),
            connection_id: connection_id.into(),
            status,
            bytes: None,
            total: None,
            error: None,
            error_code: None,
            landed: None,
            file: None,
        }
    }
}

/// The file a folder walk is on: its place among the walk's files, from one,
/// and its path inside the folder.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct FolderFile {
    pub number: u64,
    pub count: u64,
    pub path: String,
}

/// Where a child transfer's byte count belongs in its parent's running total.
#[derive(Clone)]
pub struct Aggregate {
    pub parent_id: String,
    pub connection_id: String,
    /// Bytes the parent had already finished before this child started.
    pub base: u64,
    /// Bytes already on target for this child before this attempt started (resume).
    pub initial_bytes: u64,
    pub total: u64,
    /// What the parent had put in place before this child started.
    pub landed: u64,
    pub file: FolderFile,
}

struct ChildProgress {
    bytes: u64,
    file: FolderFile,
}

struct ParentAggregate {
    connection_id: String,
    base: u64,
    total: u64,
    landed: u64,
    high_water: u64,
    /// Held open by an `AggregateParentGuard` for the full folder walk so
    /// `high_water` never resets during gaps between files.
    scoped: bool,
    children: HashMap<String, ChildProgress>,
}

enum RollupOutcome {
    NotChild,
    Suppressed,
    RolledUp(TransferProgressPayload),
}

#[derive(Default)]
struct AggregateState {
    parents: HashMap<String, ParentAggregate>,
    child_to_parent: HashMap<String, String>,
}

/// The children currently reporting on some parent's behalf.
///
/// A recursive walk copies files under private `{id}:file:{n}` progress ids,
/// which no queue row is listening for, so the walk's own row would otherwise
/// only move at file boundaries — a single large file leaves it sitting at
/// "0 B" for the whole transfer and then jumping straight to the total.
/// Multiple concurrent children of the same parent are summed into one
/// monotonic byte total.
#[derive(Clone, Default)]
struct AggregateIndex(Arc<Mutex<AggregateState>>);

impl AggregateIndex {
    fn begin_parent(
        &self,
        parent_id: String,
        connection_id: String,
        base: u64,
        initial_high_water: u64,
        total: u64,
        landed: u64,
    ) -> AggregateParentGuard {
        let mut state = self.0.lock().unwrap();
        let high_water = base.max(initial_high_water);
        let parent = state
            .parents
            .entry(parent_id.clone())
            .or_insert_with(|| ParentAggregate {
                connection_id: connection_id.clone(),
                base,
                total,
                landed,
                high_water,
                scoped: true,
                children: HashMap::new(),
            });
        parent.base = parent.base.max(base);
        parent.landed = parent.landed.max(landed);
        parent.total = total;
        parent.high_water = parent.high_water.max(high_water);
        parent.scoped = true;
        AggregateParentGuard {
            index: self.clone(),
            parent_id,
        }
    }

    fn end_parent(&self, parent_id: &str) {
        let mut state = self.0.lock().unwrap();
        state.parents.remove(parent_id);
        state.child_to_parent.retain(|_, pid| pid != parent_id);
    }

    fn track(&self, child_id: String, aggregate: Aggregate) -> AggregateGuard {
        let mut state = self.0.lock().unwrap();
        let parent_id = aggregate.parent_id;
        let parent = state
            .parents
            .entry(parent_id.clone())
            .or_insert_with(|| ParentAggregate {
                connection_id: aggregate.connection_id.clone(),
                base: aggregate.base,
                total: aggregate.total,
                landed: aggregate.landed,
                high_water: aggregate.base,
                scoped: false,
                children: HashMap::new(),
            });
        parent.base = parent.base.max(aggregate.base);
        parent.landed = parent.landed.max(aggregate.landed);
        parent.total = aggregate.total;
        parent.children.insert(
            child_id.clone(),
            ChildProgress {
                bytes: aggregate.initial_bytes,
                file: aggregate.file,
            },
        );
        state.child_to_parent.insert(child_id.clone(), parent_id);
        AggregateGuard {
            index: self.clone(),
            child_id,
            active: true,
        }
    }

    fn complete_child(&self, child_id: &str, new_base: u64, new_landed: u64) -> Option<u64> {
        let mut state = self.0.lock().unwrap();
        let parent_id = state.child_to_parent.remove(child_id)?;
        let parent = state.parents.get_mut(&parent_id)?;
        parent.children.remove(child_id);
        parent.base = parent.base.max(new_base);
        parent.landed = parent.landed.max(new_landed);
        let sum = parent.base.saturating_add(
            parent
                .children
                .values()
                .fold(0u64, |acc, child| acc.saturating_add(child.bytes)),
        );
        parent.high_water = parent.high_water.max(sum);
        let reported = parent.high_water;
        if parent.children.is_empty() && !parent.scoped {
            state.parents.remove(&parent_id);
        }
        Some(reported)
    }

    fn remove_child(&self, child_id: &str) {
        let mut state = self.0.lock().unwrap();
        if let Some(parent_id) = state.child_to_parent.remove(child_id)
            && let Some(parent) = state.parents.get_mut(&parent_id)
        {
            parent.children.remove(child_id);
            if parent.children.is_empty() && !parent.scoped {
                state.parents.remove(&parent_id);
            }
        }
    }

    /// Rolls a child payload up into its parent's payload. Private child ids
    /// never leak to the WebView: non-progress child events are suppressed.
    fn roll_up(&self, payload: &TransferProgressPayload) -> RollupOutcome {
        let mut state = self.0.lock().unwrap();
        let Some(parent_id) = state.child_to_parent.get(&payload.id).cloned() else {
            return RollupOutcome::NotChild;
        };
        if payload.status != "progress" {
            return RollupOutcome::Suppressed;
        }
        let Some(parent) = state.parents.get_mut(&parent_id) else {
            return RollupOutcome::Suppressed;
        };
        let Some(file) = ({
            let Some(child) = parent.children.get_mut(&payload.id) else {
                return RollupOutcome::Suppressed;
            };
            if let Some(bytes) = payload.bytes {
                child.bytes = child.bytes.max(bytes);
            }
            Some(child.file.clone())
        }) else {
            return RollupOutcome::Suppressed;
        };
        // A child's notice that it has started carries no byte count. It
        // puts the parent to work and leaves its count alone: read as
        // nothing done, it would drop the parent back to its base just as
        // a resumed file is about to carry on from its partial.
        let bytes = payload.bytes.map(|_| {
            let sum = parent.base.saturating_add(
                parent
                    .children
                    .values()
                    .fold(0u64, |acc, child| acc.saturating_add(child.bytes)),
            );
            parent.high_water = parent.high_water.max(sum);
            parent.high_water
        });
        RollupOutcome::RolledUp(TransferProgressPayload {
            bytes,
            total: Some(parent.total),
            // Carried along, or a child's report overtaking the parent's own
            // in the flush window would lose the count the parent just sent.
            landed: Some(parent.landed),
            file: Some(file),
            ..TransferProgressPayload::status(parent_id, parent.connection_id.clone(), "progress")
        })
    }

    #[cfg(test)]
    fn rolled_up(&self, payload: &TransferProgressPayload) -> Option<TransferProgressPayload> {
        match self.roll_up(payload) {
            RollupOutcome::RolledUp(rolled) => Some(rolled),
            _ => None,
        }
    }
}

/// Keeps a parent's monotonic high-water mark alive for the full folder walk.
pub struct AggregateParentGuard {
    index: AggregateIndex,
    parent_id: String,
}

impl Drop for AggregateParentGuard {
    fn drop(&mut self) {
        self.index.end_parent(&self.parent_id);
    }
}

/// Reports one child id's progress as part of its parent's until dropped.
pub struct AggregateGuard {
    index: AggregateIndex,
    child_id: String,
    active: bool,
}

impl AggregateGuard {
    /// Atomically removes this child and advances the parent's completed base
    /// and landed count, returning the parent's current monotonic byte total.
    pub fn complete(mut self, new_base: u64, new_landed: u64) -> Option<u64> {
        self.active = false;
        self.index
            .complete_child(&self.child_id, new_base, new_landed)
    }
}

impl Drop for AggregateGuard {
    fn drop(&mut self) {
        if self.active {
            self.index.remove_child(&self.child_id);
        }
    }
}

#[derive(Clone)]
pub struct ProgressEmitter {
    emit: Arc<dyn Fn(TransferProgressPayload) + Send + Sync>,
    pending: Arc<Mutex<HashMap<String, TransferProgressPayload>>>,
    /// Rows whose wait came after work in the window being batched, to be
    /// sent as queued in the next window unless work supersedes it.
    queued_after: Arc<Mutex<HashMap<String, std::time::Instant>>>,
    aggregates: AggregateIndex,
}

impl ProgressEmitter {
    pub fn new(app: AppHandle) -> Self {
        Self::emitting(move |payload| {
            let _ = app.emit("transfer:progress", payload);
        })
    }

    /// An emitter that hands its payloads to `emit`, for tests that drive a
    /// transfer with no window to report to.
    #[cfg(any(test, feature = "test-utils"))]
    pub fn for_tests(emit: impl Fn(TransferProgressPayload) + Send + Sync + 'static) -> Self {
        Self::emitting(emit)
    }

    fn emitting(emit: impl Fn(TransferProgressPayload) + Send + Sync + 'static) -> Self {
        Self {
            emit: Arc::new(emit),
            pending: Arc::new(Mutex::new(HashMap::new())),
            queued_after: Arc::default(),
            aggregates: AggregateIndex::default(),
        }
    }

    /// Holds the parent's monotonic aggregate state for the duration of a
    /// folder walk so resumed partial bytes and gaps between files never reset
    /// the high-water mark.
    pub fn begin_aggregate_parent(
        &self,
        parent_id: String,
        connection_id: String,
        base: u64,
        initial_high_water: u64,
        total: u64,
        landed: u64,
    ) -> AggregateParentGuard {
        self.aggregates.begin_parent(
            parent_id,
            connection_id,
            base,
            initial_high_water,
            total,
            landed,
        )
    }

    /// Starts folding progress sent under `child_id` into its parent's own
    /// running total. The guard stops it again, so an early return cannot
    /// leave a stale entry behind.
    pub fn aggregate_into(&self, child_id: String, aggregate: Aggregate) -> AggregateGuard {
        self.aggregates.track(child_id, aggregate)
    }

    pub fn send(&self, payload: TransferProgressPayload) {
        match self.aggregates.roll_up(&payload) {
            RollupOutcome::NotChild => self.enqueue(payload),
            RollupOutcome::Suppressed => {}
            RollupOutcome::RolledUp(rolled_up) => self.enqueue(rolled_up),
        }
    }

    fn enqueue(&self, mut payload: TransferProgressPayload) {
        if !matches!(payload.status, "queued" | "progress") {
            self.queued_after.lock().unwrap().remove(&payload.id);
            let carried = self.pending.lock().unwrap().remove(&payload.id);
            if let Some(prev) = carried {
                payload.bytes = payload.bytes.or(prev.bytes);
                payload.total = payload.total.or(prev.total);
                payload.landed = payload.landed.or(prev.landed);
                payload.file = payload.file.or(prev.file);
            }
            (self.emit)(payload);
            return;
        }

        let mut pending = self.pending.lock().unwrap();
        if payload.status == "progress" {
            self.queued_after.lock().unwrap().remove(&payload.id);
        }
        if let Some(latest) = pending.get_mut(&payload.id) {
            // Keep the existing map key and timer; only replace the message. A
            // notice without numbers keeps the ones still waiting to be sent.
            payload.bytes = payload.bytes.or(latest.bytes);
            payload.total = payload.total.or(latest.total);
            payload.landed = payload.landed.or(latest.landed);
            payload.file = payload.file.or(latest.file.take());
            // A folder walk says it is queued before each file, and the file
            // that it has started a moment later; setting up the next file can
            // take longer than a window. Whichever came last would win, and the
            // row flickered between the two. A wait that comes after work is
            // shown only once it outlasts QUEUED_AFTER_WORK.
            if latest.status == "progress" && payload.status == "queued" {
                payload.status = "progress";
                self.queued_after
                    .lock()
                    .unwrap()
                    .insert(payload.id.clone(), std::time::Instant::now());
            }
            *latest = payload;
            return;
        }
        let id = payload.id.clone();
        pending.insert(id.clone(), payload);
        drop(pending);

        let this = self.clone();
        // Not a bare `tokio::spawn`: drag-out downloads report progress from
        // COM worker threads (native_drag::windows), which have no Tokio
        // context, and a bare spawn there panics — inside a COM callback that
        // can't unwind, taking the whole process down.
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(FLUSH_INTERVAL_MS)).await;
            let latest = this.pending.lock().unwrap().remove(&id);
            if let Some(latest) = latest {
                let connection_id = latest.connection_id.clone();
                (this.emit)(latest);
                let Some(since) = this.queued_after.lock().unwrap().get(&id).copied() else {
                    return;
                };
                tokio::time::sleep(QUEUED_AFTER_WORK).await;
                // Still the same wait: no work, ending or newer wait since.
                let mut queued_after = this.queued_after.lock().unwrap();
                if queued_after.get(&id) == Some(&since) {
                    queued_after.remove(&id);
                    drop(queued_after);
                    this.enqueue(TransferProgressPayload::status(id, connection_id, "queued"));
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload(id: &str, status: &'static str, bytes: Option<u64>) -> TransferProgressPayload {
        TransferProgressPayload {
            bytes,
            total: Some(10),
            ..TransferProgressPayload::status(id, "child-connection", status)
        }
    }

    fn aggregate() -> Aggregate {
        Aggregate {
            parent_id: "walk".into(),
            connection_id: "walk-connection".into(),
            base: 100,
            initial_bytes: 0,
            total: 900,
            landed: 3,
            file: FolderFile {
                number: 2,
                count: 5,
                path: "sub/b.bin".into(),
            },
        }
    }

    #[test]
    fn a_tracked_child_reports_its_bytes_on_top_of_the_parents_base() {
        let index = AggregateIndex::default();
        let _guard = index.track("walk:file".into(), aggregate());
        let rolled_up = index
            .rolled_up(&payload("walk:file", "progress", Some(50)))
            .expect("the child is tracked");
        assert_eq!(rolled_up.id, "walk");
        assert_eq!(rolled_up.connection_id, "walk-connection");
        assert_eq!(rolled_up.bytes, Some(150));
        assert_eq!(rolled_up.total, Some(900));
        assert_eq!(rolled_up.landed, Some(3));
        assert_eq!(
            rolled_up.file.map(|file| (file.number, file.count)),
            Some((2, 5))
        );
    }

    #[test]
    fn a_childs_own_ending_says_nothing_about_the_parent() {
        let index = AggregateIndex::default();
        let _guard = index.track("walk:file".into(), aggregate());
        assert!(
            index
                .rolled_up(&payload("walk:file", "done", None))
                .is_none()
        );
    }

    #[test]
    fn a_childs_notice_that_it_started_puts_the_parent_to_work_where_it_is() {
        let index = AggregateIndex::default();
        let _guard = index.track("walk:file".into(), aggregate());
        let rolled_up = index
            .rolled_up(&payload("walk:file", "progress", None))
            .expect("the child is tracked");
        assert_eq!(rolled_up.id, "walk");
        assert_eq!(rolled_up.status, "progress");
        assert_eq!(rolled_up.bytes, None);
    }

    #[tokio::test]
    async fn a_notice_without_numbers_keeps_the_ones_waiting_to_be_sent() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let seen = sent.clone();
        let emitter = ProgressEmitter::for_tests(move |payload| seen.lock().unwrap().push(payload));
        emitter.send(payload("walk", "progress", Some(7)));
        emitter.send(TransferProgressPayload {
            total: None,
            ..payload("walk", "queued", None)
        });
        tokio::time::sleep(Duration::from_millis(FLUSH_INTERVAL_MS * 3) + QUEUED_AFTER_WORK).await;
        let sent = sent.lock().unwrap();
        // The work in the window is reported first, and the wait that came
        // after it once it has gone on for a while.
        let sent: Vec<_> = sent.iter().map(|p| (p.status, p.bytes, p.total)).collect();
        assert_eq!(
            sent,
            [("progress", Some(7), Some(10)), ("queued", None, None)]
        );
    }

    /// A file that ends inside the batching window still reports the size the
    /// server gave it, not only how much arrived.
    #[test]
    fn an_ending_carries_the_numbers_still_waiting_to_be_sent() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let seen = sent.clone();
        let emitter = ProgressEmitter::for_tests(move |payload| seen.lock().unwrap().push(payload));
        tauri::async_runtime::block_on(async {
            emitter.send(payload("file", "progress", Some(10)));
            emitter.send(TransferProgressPayload {
                total: None,
                ..payload("file", "done", None)
            });
        });
        let sent = sent.lock().unwrap();
        assert_eq!((sent[0].bytes, sent[0].total), (Some(10), Some(10)));
    }

    #[tokio::test]
    async fn a_wait_between_files_does_not_flicker_the_row() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let seen = sent.clone();
        let emitter = ProgressEmitter::for_tests(move |payload| seen.lock().unwrap().push(payload));
        // A walk of small files: a short wait before each, then work.
        for bytes in 1..=5 {
            emitter.send(payload("walk", "queued", None));
            emitter.send(payload("walk", "progress", Some(bytes)));
        }
        // The window closes on the wait before the next file, which starts in
        // the window after.
        emitter.send(payload("walk", "queued", None));
        tokio::time::sleep(Duration::from_millis(FLUSH_INTERVAL_MS * 3 / 2)).await;
        emitter.send(payload("walk", "progress", Some(6)));
        tokio::time::sleep(Duration::from_millis(FLUSH_INTERVAL_MS * 3)).await;
        let sent = sent.lock().unwrap();
        let sent: Vec<_> = sent.iter().map(|p| (p.status, p.bytes)).collect();
        assert_eq!(sent, [("progress", Some(5)), ("progress", Some(6))]);
    }

    #[test]
    fn nothing_is_rolled_up_once_the_guard_is_gone() {
        let index = AggregateIndex::default();
        drop(index.track("walk:file".into(), aggregate()));
        assert!(
            index
                .rolled_up(&payload("walk:file", "progress", Some(50)))
                .is_none()
        );
        assert!(
            index
                .rolled_up(&payload("someone-else", "progress", Some(50)))
                .is_none()
        );
    }

    #[test]
    fn parallel_children_sum_monotonically_across_completions_and_failures() {
        let index = AggregateIndex::default();
        let child_agg = |number: u64, path: &str| Aggregate {
            parent_id: "walk".into(),
            connection_id: "conn".into(),
            base: 0,
            initial_bytes: 0,
            total: 300,
            landed: 1,
            file: FolderFile {
                number,
                count: 3,
                path: path.into(),
            },
        };
        let g1 = index.track("walk:file:1".into(), child_agg(1, "a.bin"));
        let g2 = index.track("walk:file:2".into(), child_agg(2, "b.bin"));
        let g3 = index.track("walk:file:3".into(), child_agg(3, "c.bin"));

        let r1 = index
            .rolled_up(&payload("walk:file:1", "progress", Some(40)))
            .unwrap();
        assert_eq!(r1.bytes, Some(40));

        let r2 = index
            .rolled_up(&payload("walk:file:2", "progress", Some(30)))
            .unwrap();
        assert_eq!(r2.bytes, Some(70));

        let r3 = index
            .rolled_up(&payload("walk:file:3", "progress", Some(20)))
            .unwrap();
        assert_eq!(r3.bytes, Some(90));

        // Child 1 completes (100 bytes): base becomes 100, remaining children = 30 + 20 -> 150.
        let after_g1 = g1.complete(100, 2);
        assert_eq!(after_g1, Some(150));

        // Child 2 advances to 50: 100 + 50 + 20 = 170.
        let r4 = index
            .rolled_up(&payload("walk:file:2", "progress", Some(50)))
            .unwrap();
        assert_eq!(r4.bytes, Some(170));
        assert_eq!(r4.landed, Some(2));

        // Child 3 fails and is dropped without advancing base; high-water keeps bytes >= 170.
        drop(g3);
        let r5 = index
            .rolled_up(&payload("walk:file:2", "progress", Some(55)))
            .unwrap();
        assert_eq!(r5.bytes, Some(170));

        // Once child 2 advances past the high-water mark (100 + 80 = 180), progress resumes upward.
        let r6 = index
            .rolled_up(&payload("walk:file:2", "progress", Some(80)))
            .unwrap();
        assert_eq!(r6.bytes, Some(180));

        let after_g2 = g2.complete(200, 3);
        assert_eq!(after_g2, Some(200));
    }

    #[tokio::test]
    async fn aggregated_child_events_do_not_leak_to_sink() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&sent);
        let emitter = ProgressEmitter::for_tests(move |payload| seen.lock().unwrap().push(payload));
        let _guard = emitter.aggregate_into("walk:file:1".into(), aggregate());

        emitter.send(payload("walk:file:1", "queued", None));
        emitter.send(payload("walk:file:1", "progress", Some(25)));
        emitter.send(payload("walk:file:1", "error", None));
        emitter.send(payload("walk:file:1", "done", None));

        tokio::time::sleep(Duration::from_millis(FLUSH_INTERVAL_MS * 3)).await;
        let sent = sent.lock().unwrap();
        assert!(
            sent.iter().all(|p| p.id == "walk"),
            "private child ids leaked to sink: {:?}",
            sent.iter().map(|p| (&p.id, p.status)).collect::<Vec<_>>()
        );
        assert!(sent.iter().any(|p| p.id == "walk" && p.bytes == Some(125)));
    }

    #[test]
    fn scoped_parent_preserves_resumed_high_water_across_children_and_gaps() {
        let index = AggregateIndex::default();
        // Completed 100 B + 2 resumed partials (50 B + 60 B = 110 B) => initial high_water 210 B.
        let _parent = index.begin_parent("walk".into(), "conn".into(), 100, 210, 500, 2);
        let g1 = index.track(
            "walk:file:1".into(),
            Aggregate {
                parent_id: "walk".into(),
                connection_id: "conn".into(),
                base: 100,
                initial_bytes: 50,
                total: 500,
                landed: 2,
                file: FolderFile {
                    number: 1,
                    count: 3,
                    path: "a.bin".into(),
                },
            },
        );
        // First report from child 1 (55 B) before child 2 registers must stay >= 210 B.
        let r1 = index
            .rolled_up(&payload("walk:file:1", "progress", Some(55)))
            .unwrap();
        assert_eq!(r1.bytes, Some(210));

        // Child 2 registers with its 60 B partial; child 1 advances to 55 B => 100 + 55 + 60 = 215 B.
        let g2 = index.track(
            "walk:file:2".into(),
            Aggregate {
                parent_id: "walk".into(),
                connection_id: "conn".into(),
                base: 100,
                initial_bytes: 60,
                total: 500,
                landed: 2,
                file: FolderFile {
                    number: 2,
                    count: 3,
                    path: "b.bin".into(),
                },
            },
        );
        let r2 = index
            .rolled_up(&payload("walk:file:1", "progress", Some(56)))
            .unwrap();
        assert_eq!(r2.bytes, Some(216));

        // Both children drop (gap between files); high_water must NOT reset while _parent lives.
        drop(g1);
        drop(g2);
        let _g3 = index.track(
            "walk:file:3".into(),
            Aggregate {
                parent_id: "walk".into(),
                connection_id: "conn".into(),
                base: 100,
                initial_bytes: 0,
                total: 500,
                landed: 2,
                file: FolderFile {
                    number: 3,
                    count: 3,
                    path: "c.bin".into(),
                },
            },
        );
        let r3 = index
            .rolled_up(&payload("walk:file:3", "progress", Some(10)))
            .unwrap();
        assert_eq!(r3.bytes, Some(216));
    }
}
