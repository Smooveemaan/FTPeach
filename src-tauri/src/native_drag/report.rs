//! How a drag-out download shows up in the Transfers panel like any other
//! transfer: its row appears when the drop starts pulling, then progress.

use super::DragOutFile;
use crate::ipc::CommandError;
use crate::transfer::error_kind::transfer_error_kind;
#[cfg(target_os = "macos")]
use crate::transfer::progress::FolderFile;
use crate::transfer::progress::{ProgressEmitter, TransferProgressPayload};
use serde::Serialize;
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

#[cfg(test)]
pub type RecordedStarted = Arc<Mutex<Vec<DragOutStartedPayload>>>;
#[cfg(test)]
pub type RecordedProgress = Arc<Mutex<Vec<TransferProgressPayload>>>;

#[derive(Clone)]
enum StartedSink {
    App(AppHandle),
    #[cfg(test)]
    Callback(Arc<dyn Fn(DragOutStartedPayload) + Send + Sync>),
}

/// Everything a drag-out download needs to show up in the Transfers panel
/// like any other transfer.
#[derive(Clone)]
pub struct TransferReporter {
    started_sink: StartedSink,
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
            started_sink: StartedSink::App(app),
            progress,
            connection_id,
            protocol,
        }
    }

    #[cfg(test)]
    pub fn for_tests(
        connection_id: impl Into<String>,
        protocol: impl Into<String>,
        on_started: impl Fn(DragOutStartedPayload) + Send + Sync + 'static,
        on_progress: impl Fn(TransferProgressPayload) + Send + Sync + 'static,
    ) -> Self {
        Self {
            started_sink: StartedSink::Callback(Arc::new(on_started)),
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
        let started = Arc::new(Mutex::new(Vec::new()));
        let progress = Arc::new(Mutex::new(Vec::new()));
        let started_sink = started.clone();
        let progress_sink = progress.clone();
        let reporter = Self::for_tests(
            connection_id,
            protocol,
            move |payload| started_sink.lock().unwrap().push(payload),
            move |payload| progress_sink.lock().unwrap().push(payload),
        );
        (reporter, started, progress)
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
        match &self.started_sink {
            StartedSink::App(app) => {
                let _ = app.emit("transfer:dragOutStarted", payload);
            }
            #[cfg(test)]
            StartedSink::Callback(callback) => callback(payload),
        }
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
}
