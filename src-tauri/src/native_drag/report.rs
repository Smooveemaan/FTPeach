//! How a drag-out download shows up in the Transfers panel like any other
//! transfer: its row appears when the drop starts pulling, then progress.

use super::DragOutFile;
use crate::ipc::CommandError;
use crate::transfer::error_kind::transfer_error_kind;
#[cfg(target_os = "macos")]
use crate::transfer::progress::FolderFile;
use crate::transfer::progress::{ProgressEmitter, TransferProgressPayload};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(test)]
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

/// Emitted once per row when a target first requests the files so the Transfers panel
/// can add it — the frontend only tracks rows it knows about, and unlike
/// every other transfer, it isn't the frontend that starts this one. A file
/// dragged out on its own gets a row; one inside a folder dragged out whole
/// reports through that folder's row instead (see `FolderRow`). Subsequent updates ride the ordinary `transfer:progress`
/// event under the same id.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DragOutStartedPayload {
    pub is_directory: bool,
    pub id: String,
    pub connection_id: String,
    pub protocol: String,
    pub name: String,
    pub remote_file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
}

/// Marks the start and end of one native OS drag-out operation so the frontend
/// holds notifications and taskbar/tray transfer activity across sequential
/// items in the same drop.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DragOutBatchPayload {
    pub id: String,
    pub open: bool,
}

#[cfg(test)]
pub type RecordedStarted = Arc<Mutex<Vec<DragOutStartedPayload>>>;
#[cfg(test)]
pub type RecordedProgress = Arc<Mutex<Vec<TransferProgressPayload>>>;
#[cfg(test)]
pub type RecordedBatches = Arc<Mutex<Vec<DragOutBatchPayload>>>;

#[derive(Clone)]
enum EventSink {
    App(AppHandle),
    #[cfg(test)]
    Callback {
        on_started: Arc<dyn Fn(DragOutStartedPayload) + Send + Sync>,
        on_batch: Arc<dyn Fn(DragOutBatchPayload) + Send + Sync>,
    },
}

impl EventSink {
    fn emit_started(&self, payload: DragOutStartedPayload) {
        match self {
            Self::App(app) => {
                let _ = app.emit("transfer:dragOutStarted", payload);
            }
            #[cfg(test)]
            Self::Callback { on_started, .. } => on_started(payload),
        }
    }

    fn emit_batch(&self, payload: DragOutBatchPayload) {
        match self {
            Self::App(app) => {
                let _ = app.emit("transfer:dragOutBatch", payload);
            }
            #[cfg(test)]
            Self::Callback { on_batch, .. } => on_batch(payload),
        }
    }
}

/// RAII guard for a `transfer:dragOutBatch` pair. Closing explicitly or
/// dropping emits `{ id, open: false }` once.
pub struct DragOutBatchGuard {
    sink: EventSink,
    id: String,
    closed: AtomicBool,
}

impl DragOutBatchGuard {
    #[allow(dead_code)]
    pub fn close(&self) {
        if !self.closed.swap(true, Ordering::SeqCst) {
            self.sink.emit_batch(DragOutBatchPayload {
                id: self.id.clone(),
                open: false,
            });
        }
    }
}

impl Drop for DragOutBatchGuard {
    fn drop(&mut self) {
        self.close();
    }
}

/// Everything a drag-out download needs to show up in the Transfers panel
/// like any other transfer.
#[derive(Clone)]
pub struct TransferReporter {
    sink: EventSink,
    progress: ProgressEmitter,
    connection_id: String,
    protocol: String,
}

impl TransferReporter {
    pub fn new(
        app: AppHandle,
        progress: ProgressEmitter,
        connection_id: String,
        protocol: String,
    ) -> Self {
        Self {
            sink: EventSink::App(app),
            progress,
            connection_id,
            protocol,
        }
    }

    #[cfg(test)]
    pub fn for_tests_with_batches(
        connection_id: impl Into<String>,
        protocol: impl Into<String>,
        on_started: impl Fn(DragOutStartedPayload) + Send + Sync + 'static,
        on_progress: impl Fn(TransferProgressPayload) + Send + Sync + 'static,
        on_batch: impl Fn(DragOutBatchPayload) + Send + Sync + 'static,
    ) -> Self {
        Self {
            sink: EventSink::Callback {
                on_started: Arc::new(on_started),
                on_batch: Arc::new(on_batch),
            },
            progress: ProgressEmitter::for_tests(on_progress),
            connection_id: connection_id.into(),
            protocol: protocol.into(),
        }
    }

    #[cfg(test)]
    pub fn recording_for_tests(
        connection_id: impl Into<String>,
        protocol: impl Into<String>,
    ) -> (Self, RecordedStarted, RecordedProgress) {
        let (reporter, started, progress, _) =
            Self::recording_with_batches_for_tests(connection_id, protocol);
        (reporter, started, progress)
    }

    #[cfg(test)]
    pub fn recording_with_batches_for_tests(
        connection_id: impl Into<String>,
        protocol: impl Into<String>,
    ) -> (Self, RecordedStarted, RecordedProgress, RecordedBatches) {
        let started = Arc::new(Mutex::new(Vec::new()));
        let progress = Arc::new(Mutex::new(Vec::new()));
        let batches = Arc::new(Mutex::new(Vec::new()));
        let started_sink = started.clone();
        let progress_sink = progress.clone();
        let batches_sink = batches.clone();
        let reporter = Self::for_tests_with_batches(
            connection_id,
            protocol,
            move |payload| started_sink.lock().unwrap().push(payload),
            move |payload| progress_sink.lock().unwrap().push(payload),
            move |payload| batches_sink.lock().unwrap().push(payload),
        );
        (reporter, started, progress, batches)
    }

    pub fn begin_batch(&self) -> DragOutBatchGuard {
        let id = uuid::Uuid::new_v4().to_string();
        self.sink.emit_batch(DragOutBatchPayload {
            id: id.clone(),
            open: true,
        });
        DragOutBatchGuard {
            sink: self.sink.clone(),
            id,
            closed: AtomicBool::new(false),
        }
    }

    #[allow(dead_code)]
    pub fn started(&self, id: &str, file: &DragOutFile, total: Option<u64>) {
        self.started_at(id, file, total, None);
    }

    pub fn started_at(
        &self,
        id: &str,
        file: &DragOutFile,
        total: Option<u64>,
        local_target: Option<String>,
    ) {
        let name = file
            .name
            .rsplit(['\\', '/'])
            .next()
            .unwrap_or(&file.name)
            .to_string();
        let payload = DragOutStartedPayload {
            is_directory: file.is_directory,
            id: id.to_string(),
            connection_id: self.connection_id.clone(),
            protocol: self.protocol.clone(),
            name,
            remote_file: file.remote_path.clone(),
            local_target,
            total,
        };
        self.sink.emit_started(payload);
    }

    /// Says what a row is doing, leaving its numbers alone: "queued" while
    /// its download waits for a connection or a free transfer slot,
    /// "progress" once it has them.
    pub fn status(&self, id: &str, status: &'static str) {
        self.progress.send(TransferProgressPayload::status(
            id.to_string(),
            self.connection_id.clone(),
            status,
        ));
    }

    #[cfg(any(windows, target_os = "macos"))]
    pub fn progress(&self, id: &str, bytes: u64, total: Option<u64>) {
        self.progress.send(TransferProgressPayload {
            bytes: Some(bytes),
            total,
            ..TransferProgressPayload::status(
                id.to_string(),
                self.connection_id.clone(),
                "progress",
            )
        });
    }

    #[cfg(target_os = "macos")]
    pub fn progress_file(
        &self,
        id: &str,
        bytes: u64,
        total: Option<u64>,
        file: Option<FolderFile>,
    ) {
        self.progress.send(TransferProgressPayload {
            bytes: Some(bytes),
            total,
            file,
            ..TransferProgressPayload::status(
                id.to_string(),
                self.connection_id.clone(),
                "progress",
            )
        });
    }

    #[cfg(any(windows, target_os = "macos"))]
    pub fn done(&self, id: &str, bytes: u64, total: Option<u64>) {
        self.progress.send(TransferProgressPayload {
            bytes: Some(bytes),
            total,
            ..TransferProgressPayload::status(id.to_string(), self.connection_id.clone(), "done")
        });
    }

    pub fn error(&self, id: &str, failure: CommandError) {
        self.progress.send(TransferProgressPayload {
            error_code: Some(transfer_error_kind(failure.code)),
            // The raw text when we have it (it names the server reply), the
            // safe sentence otherwise; the renderer localizes the code anyway.
            error: Some(failure.details.unwrap_or(failure.message)),
            ..TransferProgressPayload::status(id.to_string(), self.connection_id.clone(), "error")
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drag_out_started_payload_omits_local_target_only_when_none() {
        let without = DragOutStartedPayload {
            is_directory: false,
            id: "t1".into(),
            connection_id: "c1".into(),
            protocol: "sftp".into(),
            name: "a.txt".into(),
            remote_file: "/a.txt".into(),
            local_target: None,
            total: Some(10),
        };
        let without_json = serde_json::to_value(&without).unwrap();
        assert!(without_json.get("localTarget").is_none());

        let with = DragOutStartedPayload {
            local_target: Some("/Users/test/Desktop/a.txt".into()),
            ..without
        };
        let with_json = serde_json::to_value(&with).unwrap();
        assert_eq!(with_json["localTarget"], "/Users/test/Desktop/a.txt");
    }

    #[test]
    fn reporter_for_tests_forwards_started_and_error_events() {
        let (reporter, started, progress) = TransferReporter::recording_for_tests("conn-1", "sftp");
        let file = DragOutFile {
            remote_path: "/dir/a.txt".into(),
            name: "a.txt".into(),
            is_directory: false,
            size: Some(12),
            modified_at: None,
        };
        reporter.started("t1", &file, Some(12));
        reporter.started_at("t2", &file, Some(12), Some("/tmp/a.txt".into()));
        reporter.error(
            "t2",
            CommandError::new(crate::ipc::ErrorCode::ConnectionLost, "dropped"),
        );

        let started_events = started.lock().unwrap();
        assert_eq!(started_events.len(), 2);
        assert_eq!(started_events[0].local_target, None);
        assert_eq!(
            started_events[1].local_target.as_deref(),
            Some("/tmp/a.txt")
        );

        let progress_events = progress.lock().unwrap();
        assert_eq!(progress_events.len(), 1);
        assert_eq!(progress_events[0].status, "error");
        assert_eq!(progress_events[0].error_code, Some("connectionLost"));
    }

    #[test]
    fn drag_out_batch_guard_emits_open_and_single_close_on_drop_or_close() {
        let (reporter, _, _, batches) =
            TransferReporter::recording_with_batches_for_tests("conn-1", "sftp");
        {
            let guard = reporter.begin_batch();
            guard.close();
            guard.close();
        }
        {
            let _dropped = reporter.begin_batch();
        }

        let events = batches.lock().unwrap();
        assert_eq!(events.len(), 4);
        assert!(events[0].open);
        assert!(!events[1].open);
        assert_eq!(events[0].id, events[1].id);
        assert!(events[2].open);
        assert!(!events[3].open);
        assert_eq!(events[2].id, events[3].id);
        assert_ne!(events[0].id, events[2].id);
    }
}
