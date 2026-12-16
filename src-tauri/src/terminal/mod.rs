//! Interactive SSH terminal channels multiplexed over live SFTP sessions.
//!
//! Terminal input and output never pass through `LogEmitter` or file logs
//! because interactive shells carry sudo passwords, API tokens and environment
//! secrets.

mod session;
#[cfg(test)]
mod tests;

use crate::ipc::{CommandError, CommandResult, ErrorCode};
use crate::protocol::SshSessionHandle;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::sync::{Notify, mpsc, oneshot};

/// Maximum number of concurrent PTY channels across the process.
pub const MAX_TERMINALS: usize = 16;
pub const MIN_COLS: u32 = 2;
pub const MAX_COLS: u32 = 500;
pub const MIN_ROWS: u32 = 1;
pub const MAX_ROWS: u32 = 200;
/// Maximum payload size accepted by a single `terminal_write` IPC call.
pub const MAX_WRITE_BYTES: usize = 64 * 1024;
/// Unacknowledged bytes allowed in flight to the renderer before reads pause.
pub const MAX_IN_FLIGHT_BYTES: usize = 128 * 1024;
/// Bounded queue for renderer -> SSH input/resize/close control messages.
const INPUT_QUEUE_CAPACITY: usize = 64;
/// Upper bound before `stop_entry` aborts a task stuck on a wedged SSH channel.
const STOP_ABORT_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum TerminalEvent {
    /// Base64-encoded raw PTY bytes along with the decoded byte count to ack.
    Output { data: String, bytes: usize },
    /// Remote shell exited (with optional POSIX exit code).
    Exit { code: Option<u32> },
    /// Terminal was closed locally or because its SSH connection ended.
    Closed { reason: Option<String> },
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum TerminalOpenOutcome {
    #[serde(rename_all = "camelCase")]
    Opened { terminal_id: String },
    #[serde(rename_all = "camelCase")]
    ShellRefused { message: String },
}

pub type TerminalEventSink = Arc<dyn Fn(TerminalEvent) -> Result<(), String> + Send + Sync>;

pub(crate) enum TerminalInput {
    Write(Vec<u8>),
    Resize { cols: u32, rows: u32 },
    Close,
}

pub(crate) struct CreditState {
    pub in_flight: AtomicUsize,
    pub notify: Notify,
}

impl Default for CreditState {
    fn default() -> Self {
        Self {
            in_flight: AtomicUsize::new(0),
            notify: Notify::new(),
        }
    }
}

struct TerminalEntry {
    connection_id: String,
    input_tx: mpsc::Sender<TerminalInput>,
    close_tx: Option<oneshot::Sender<()>>,
    credit: Arc<CreditState>,
    task: tokio::task::JoinHandle<()>,
}

#[derive(Default)]
struct TerminalState {
    entries: HashMap<String, TerminalEntry>,
    /// In-flight PTY/shell handshakes, keyed by unique id so `close_for_connection`
    /// and `close_all` can cancel them before registration.
    pending: HashMap<u64, (String, Arc<AtomicBool>)>,
    next_pending_id: u64,
}

/// Process-wide registry of live SSH terminal channels.
#[derive(Clone, Default)]
pub struct Terminals {
    state: Arc<StdMutex<TerminalState>>,
}

struct PendingGuard {
    state: Arc<StdMutex<TerminalState>>,
    id: u64,
    cancelled: Arc<AtomicBool>,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.state.lock().unwrap().pending.remove(&self.id);
    }
}

pub(crate) fn validate_dimensions(cols: u32, rows: u32) -> CommandResult<()> {
    if !(MIN_COLS..=MAX_COLS).contains(&cols) || !(MIN_ROWS..=MAX_ROWS).contains(&rows) {
        return Err(CommandError::new(
            ErrorCode::InvalidInput,
            format!(
                "Terminal size must be within {MIN_COLS}..={MAX_COLS} cols and {MIN_ROWS}..={MAX_ROWS} rows"
            ),
        ));
    }
    Ok(())
}

impl Terminals {
    /// Opens a new PTY + interactive shell channel on an existing SSH session.
    pub async fn open(
        &self,
        connection_id: &str,
        ssh: Arc<dyn SshSessionHandle>,
        cols: u32,
        rows: u32,
        sink: TerminalEventSink,
    ) -> CommandResult<TerminalOpenOutcome> {
        validate_dimensions(cols, rows)?;
        if ssh.is_closed() {
            return Err(CommandError::new(
                ErrorCode::ConnectionLost,
                "The SSH connection is closed",
            ));
        }

        let pending = self.reserve_slot(connection_id)?;

        let opened = tokio::time::timeout(session::HANDSHAKE_TIMEOUT, ssh.open_session_channel())
            .await
            .map_err(|_| {
                CommandError::new(
                    ErrorCode::ConnectionLost,
                    "Timed out waiting for server terminal response",
                )
            })?;
        let mut channel = match opened {
            Ok(channel) => channel,
            Err(error) => {
                if ssh.is_closed() || pending.cancelled.load(Ordering::Acquire) {
                    return Err(CommandError::new(
                        ErrorCode::ConnectionLost,
                        "The SSH connection is closed",
                    ));
                }
                return Ok(TerminalOpenOutcome::ShellRefused {
                    message: format!("{error:#}"),
                });
            }
        };

        let early_output = match session::open_pty_shell(&mut channel, cols, rows).await {
            Ok(output) => output,
            Err(session::ShellOpenError::Refused(message)) => {
                let _ = channel.close().await;
                return Ok(TerminalOpenOutcome::ShellRefused { message });
            }
            Err(session::ShellOpenError::Lost(message)) => {
                let _ = channel.close().await;
                return Err(CommandError::new(ErrorCode::ConnectionLost, message));
            }
        };

        let terminal_id = uuid::Uuid::new_v4().to_string();
        let (input_tx, input_rx) = mpsc::channel(INPUT_QUEUE_CAPACITY);
        let (close_tx, close_rx) = oneshot::channel();
        let credit = Arc::new(CreditState::default());

        let cleanup_state = self.state.clone();
        let cleanup_id = terminal_id.clone();
        let task_credit = credit.clone();

        // Hold `state` across cancellation check, spawn, and insert so neither
        // `close_for_connection` nor an immediately exiting shell can race.
        enum Reject {
            Closed(russh::Channel<russh::client::Msg>),
            Limit(russh::Channel<russh::client::Msg>),
        }
        let rejected = {
            let mut state = self.state.lock().unwrap();
            if pending.cancelled.load(Ordering::Acquire) || ssh.is_closed() {
                Some(Reject::Closed(channel))
            } else if state.entries.len() >= MAX_TERMINALS {
                Some(Reject::Limit(channel))
            } else {
                let task = tokio::spawn(async move {
                    session::run_terminal_loop(
                        channel,
                        early_output,
                        input_rx,
                        close_rx,
                        task_credit,
                        sink,
                    )
                    .await;
                    cleanup_state.lock().unwrap().entries.remove(&cleanup_id);
                });
                state.entries.insert(
                    terminal_id.clone(),
                    TerminalEntry {
                        connection_id: connection_id.to_owned(),
                        input_tx,
                        close_tx: Some(close_tx),
                        credit,
                        task,
                    },
                );
                None
            }
        };
        drop(pending);
        if let Some(reject) = rejected {
            match reject {
                Reject::Closed(channel) => {
                    let _ = channel.close().await;
                    return Err(CommandError::new(
                        ErrorCode::ConnectionLost,
                        "The SSH connection is closed",
                    ));
                }
                Reject::Limit(channel) => {
                    let _ = channel.close().await;
                    return Err(CommandError::new(
                        ErrorCode::ResourceLimit,
                        "Too many terminals are open",
                    ));
                }
            }
        }

        Ok(TerminalOpenOutcome::Opened { terminal_id })
    }

    fn reserve_slot(&self, connection_id: &str) -> CommandResult<PendingGuard> {
        let mut state = self.state.lock().unwrap();
        if state.entries.len().saturating_add(state.pending.len()) >= MAX_TERMINALS {
            return Err(CommandError::new(
                ErrorCode::ResourceLimit,
                "Too many terminals are open",
            ));
        }
        let id = state.next_pending_id;
        state.next_pending_id = id.wrapping_add(1);
        let cancelled = Arc::new(AtomicBool::new(false));
        state
            .pending
            .insert(id, (connection_id.to_owned(), cancelled.clone()));
        Ok(PendingGuard {
            state: self.state.clone(),
            id,
            cancelled,
        })
    }

    pub async fn write(&self, terminal_id: &str, data: Vec<u8>) -> CommandResult<()> {
        if data.len() > MAX_WRITE_BYTES {
            return Err(CommandError::new(
                ErrorCode::ResourceLimit,
                format!("Terminal write exceeds the {MAX_WRITE_BYTES}-byte limit"),
            ));
        }
        if data.is_empty() {
            return Ok(());
        }
        let tx = self.sender_for(terminal_id)?;
        tx.send(TerminalInput::Write(data))
            .await
            .map_err(|_| CommandError::new(ErrorCode::ConnectionLost, "Terminal is closed"))
    }

    pub async fn resize(&self, terminal_id: &str, cols: u32, rows: u32) -> CommandResult<()> {
        validate_dimensions(cols, rows)?;
        let tx = self.sender_for(terminal_id)?;
        tx.send(TerminalInput::Resize { cols, rows })
            .await
            .map_err(|_| CommandError::new(ErrorCode::ConnectionLost, "Terminal is closed"))
    }

    pub fn ack(&self, terminal_id: &str, bytes: usize) -> CommandResult<()> {
        let credit = {
            let state = self.state.lock().unwrap();
            state
                .entries
                .get(terminal_id)
                .map(|entry| entry.credit.clone())
        };
        let Some(credit) = credit else {
            // An ack arriving just after close is harmless.
            return Ok(());
        };
        if bytes > 0 {
            let _ = credit
                .in_flight
                .try_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                    Some(current.saturating_sub(bytes))
                });
            credit.notify.notify_one();
        }
        Ok(())
    }

    pub fn close(&self, terminal_id: &str) -> CommandResult<()> {
        let entry = self.state.lock().unwrap().entries.remove(terminal_id);
        if let Some(entry) = entry {
            stop_entry(entry);
        }
        Ok(())
    }

    pub fn close_for_connection(&self, connection_id: &str) {
        let removed: Vec<TerminalEntry> = {
            let mut state = self.state.lock().unwrap();
            for (pending_conn, cancelled) in state.pending.values() {
                if pending_conn == connection_id {
                    cancelled.store(true, Ordering::Release);
                }
            }
            let ids: Vec<String> = state
                .entries
                .iter()
                .filter(|(_, entry)| entry.connection_id == connection_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| state.entries.remove(&id))
                .collect()
        };
        for entry in removed {
            stop_entry(entry);
        }
    }

    pub fn close_all(&self) {
        let removed: Vec<TerminalEntry> = {
            let mut state = self.state.lock().unwrap();
            for (_, cancelled) in state.pending.values() {
                cancelled.store(true, Ordering::Release);
            }
            state.entries.drain().map(|(_, entry)| entry).collect()
        };
        for entry in removed {
            stop_entry(entry);
        }
    }

    pub(crate) fn active_count(&self) -> usize {
        self.state.lock().unwrap().entries.len()
    }

    fn sender_for(&self, terminal_id: &str) -> CommandResult<mpsc::Sender<TerminalInput>> {
        self.state
            .lock()
            .unwrap()
            .entries
            .get(terminal_id)
            .map(|entry| entry.input_tx.clone())
            .ok_or_else(|| CommandError::new(ErrorCode::NotFound, "Terminal session not found"))
    }
}

fn stop_entry(entry: TerminalEntry) {
    stop_entry_with_timeout(entry, STOP_ABORT_TIMEOUT);
}

fn stop_entry_with_timeout(mut entry: TerminalEntry, abort_after: Duration) {
    if let Some(close_tx) = entry.close_tx.take() {
        let _ = close_tx.send(());
    }
    let _ = entry.input_tx.try_send(TerminalInput::Close);
    let mut task = entry.task;
    if !task.is_finished() {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                if tokio::time::timeout(abort_after, &mut task).await.is_err() {
                    task.abort();
                }
            });
        } else {
            task.abort();
        }
    }
}
