use crate::protocol::{BackendResult, ProgressInfo, ProgressSink};
use crate::transfer::transfer_pool::BoxBackend;

use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::task::{Context, Poll};
use tokio::io::{AsyncWrite, DuplexStream};
use tokio::sync::oneshot;

pub const RELAY_BUF_SIZE: usize = 512 * 1024;

struct CountingWriter {
    inner: DuplexStream,
    /// The target side stopped reading: its own connection is what failed.
    partner_gone: bool,
    transferred: Arc<AtomicU64>,
    total: u64,
    progress: ProgressSink,
}

impl AsyncWrite for CountingWriter {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let this = self.get_mut();
        let res = Pin::new(&mut this.inner).poll_write(cx, buf);
        this.partner_gone |= matches!(res, Poll::Ready(Err(_)));
        if let Poll::Ready(Ok(n)) = res {
            let transferred = this.transferred.fetch_add(n as u64, Ordering::SeqCst) + n as u64;
            (this.progress)(ProgressInfo::Progress {
                bytes: transferred,
                total: this.total,
            });
        }
        res
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

/// Metadata read from the relay source before streaming bytes to the target.
#[derive(Clone, Copy, Debug, Default)]
pub struct RelayMetadata {
    pub size: Option<u64>,
    pub modified_at: Option<jiff::Timestamp>,
}

/// Pipes the source into the bounded relay stream and preserves unknown size
/// separately from an empty file. EOF alone does not authorize commit: the
/// application service also waits for successful source completion.
pub async fn relay_download(
    source_backend: &mut BoxBackend,
    source_path: &str,
    writer: DuplexStream,
    meta_tx: oneshot::Sender<RelayMetadata>,
    progress: ProgressSink,
) -> BackendResult<()> {
    let total = source_backend.known_size(source_path).await;
    let modified_at = if crate::protocol::preserve_timestamps_enabled() {
        source_backend.modified_time(source_path).await
    } else {
        None
    };
    let _ = meta_tx.send(RelayMetadata {
        size: total,
        modified_at,
    });
    let mut counting = CountingWriter {
        inner: writer,
        partner_gone: false,
        transferred: Arc::new(AtomicU64::new(0)),
        total: total.unwrap_or(0),
        progress,
    };
    let result = source_backend
        .download_to_writer(source_path, &mut counting)
        .await;
    if counting.partner_gone {
        return result.map_err(|error| error.context(PartnerGone));
    }
    result
}

/// Marks a source side that failed only because the target side stopped
/// reading, so the connection that was lost is told apart from its partner.
#[derive(Debug)]
pub struct PartnerGone;

impl std::fmt::Display for PartnerGone {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Relay target stopped reading")
    }
}

/// Target-side half: pipes `reader` into `target_path`, then verifies the
/// full file actually landed and returns the source's modification time.
pub async fn relay_upload(
    target_backend: &mut BoxBackend,
    target_path: &str,
    reader: DuplexStream,
    meta_rx: oneshot::Receiver<RelayMetadata>,
) -> BackendResult<Option<jiff::Timestamp>> {
    let mut reader = reader;
    crate::transfer::rate_limiter::prepaid(
        target_backend.upload_from_reader(&mut reader, target_path),
    )
    .await?;
    drop(reader);

    let meta = meta_rx.await.map_err(|_| {
        crate::protocol::fail(
            crate::ipc::ErrorCode::Cancelled,
            "Relay source did not report metadata",
        )
    })?;
    if let Some(total) = meta.size
        && let Some(target_size) = target_backend.known_size(target_path).await
        && target_size != total
    {
        return Err(crate::protocol::fail(
            crate::ipc::ErrorCode::IntegrityMismatch,
            format!(
                "File copied incompletely: destination server has {target_size} bytes instead of {total}."
            ),
        ));
    }
    Ok(meta.modified_at)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{EntryInfo, ProtocolBackend};
    use async_trait::async_trait;
    use std::sync::Mutex as StdMutex;
    use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

    struct FakeBackend {
        data: Arc<StdMutex<Vec<u8>>>,
        mtime: Option<jiff::Timestamp>,
        // Simulates a server silently truncating a write (the exact failure
        // remote_upload's post-transfer size check exists to catch).
        truncate_upload_at: Option<usize>,
    }

    #[async_trait]
    impl ProtocolBackend for FakeBackend {
        async fn connect(
            &mut self,
            _config: &crate::protocol::config::ConnectionConfig,
        ) -> BackendResult<()> {
            unimplemented!()
        }
        async fn disconnect(&mut self) -> BackendResult<()> {
            unimplemented!()
        }
        fn is_connected(&self) -> bool {
            true
        }
        fn set_log_sink(
            &mut self,
            _sink: Option<
                Arc<dyn Fn(crate::protocol::LogText, crate::protocol::LogKind) + Send + Sync>,
            >,
        ) {
        }
        async fn list(&mut self, _path: &str) -> BackendResult<Vec<EntryInfo>> {
            unimplemented!()
        }
        async fn mkdir(&mut self, _path: &str) -> BackendResult<()> {
            unimplemented!()
        }
        async fn create_file(&mut self, _path: &str) -> BackendResult<()> {
            unimplemented!()
        }
        async fn remove(&mut self, _path: &str, _is_dir: bool) -> BackendResult<()> {
            unimplemented!()
        }
        async fn rename(&mut self, _old_path: &str, _new_path: &str) -> BackendResult<()> {
            unimplemented!()
        }
        async fn known_size(&mut self, _path: &str) -> Option<u64> {
            Some(self.data.lock().unwrap().len() as u64)
        }
        async fn modified_time(&mut self, _path: &str) -> Option<jiff::Timestamp> {
            self.mtime
        }
        async fn upload(
            &mut self,
            _local_path: &std::path::Path,
            _remote_path: &str,
            _resume: bool,
            _progress: ProgressSink,
        ) -> BackendResult<()> {
            unimplemented!()
        }
        async fn download(
            &mut self,
            _remote_path: &str,
            _local_path: &std::path::Path,
            _resume: bool,
            _progress: ProgressSink,
        ) -> BackendResult<()> {
            unimplemented!()
        }

        async fn download_to_writer(
            &mut self,
            _remote_path: &str,
            writer: &mut (dyn AsyncWrite + Unpin + Send),
        ) -> BackendResult<()> {
            let data = self.data.lock().unwrap().clone();
            writer.write_all(&data).await?;
            Ok(())
        }

        async fn upload_from_reader(
            &mut self,
            reader: &mut (dyn AsyncRead + Unpin + Send),
            _remote_path: &str,
        ) -> BackendResult<()> {
            let mut buf = Vec::new();
            reader.read_to_end(&mut buf).await?;
            // A real backend charges the speed limit for what it sends. At a
            // byte a second, charging the relayed bytes again never finishes.
            crate::transfer::rate_limiter::RateLimiter::new(1)
                .acquire(buf.len() as u64)
                .await;
            if let Some(limit) = self.truncate_upload_at {
                buf.truncate(limit);
            }
            *self.data.lock().unwrap() = buf;
            Ok(())
        }
    }

    fn boxed(data: Arc<StdMutex<Vec<u8>>>, truncate_upload_at: Option<usize>) -> BoxBackend {
        Box::new(FakeBackend {
            data,
            mtime: None,
            truncate_upload_at,
        })
    }

    async fn run_relay(
        payload: Vec<u8>,
        truncate_upload_at: Option<usize>,
    ) -> (
        BackendResult<()>,
        BackendResult<Option<jiff::Timestamp>>,
        Vec<u8>,
    ) {
        let target_data = Arc::new(StdMutex::new(Vec::new()));
        let mut source = boxed(Arc::new(StdMutex::new(payload)), None);
        let mut target = boxed(target_data.clone(), truncate_upload_at);
        let (writer, reader) = tokio::io::duplex(RELAY_BUF_SIZE);
        let (total_tx, total_rx) = oneshot::channel();
        let progress: ProgressSink = Arc::new(|_| {});
        let (dl, ul) = tokio::join!(
            relay_download(&mut source, "/src", writer, total_tx, progress),
            relay_upload(&mut target, "/dst", reader, total_rx),
        );
        let written = target_data.lock().unwrap().clone();
        (dl, ul, written)
    }

    #[tokio::test]
    async fn relays_source_mtime_when_preservation_is_enabled() {
        let expected = "2024-03-15T10:20:30Z".parse::<jiff::Timestamp>().unwrap();
        for (preserve, want) in [(true, Some(expected)), (false, None)] {
            let target_data = Arc::new(StdMutex::new(Vec::new()));
            let mut source: BoxBackend = Box::new(FakeBackend {
                data: Arc::new(StdMutex::new(b"timed".to_vec())),
                mtime: Some(expected),
                truncate_upload_at: None,
            });
            let mut target = boxed(target_data, None);
            let (writer, reader) = tokio::io::duplex(RELAY_BUF_SIZE);
            let (meta_tx, meta_rx) = oneshot::channel();
            let progress: ProgressSink = Arc::new(|_| {});
            let (dl, ul) = crate::protocol::PRESERVE_TIMESTAMPS_OVERRIDE
                .scope(preserve, async {
                    tokio::join!(
                        relay_download(&mut source, "/src", writer, meta_tx, progress),
                        relay_upload(&mut target, "/dst", reader, meta_rx),
                    )
                })
                .await;
            dl.unwrap();
            assert_eq!(ul.unwrap(), want);
        }
    }

    #[tokio::test]
    async fn relays_bytes_end_to_end() {
        let payload = b"hello relay world".to_vec();
        let (dl, ul, written) = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            run_relay(payload.clone(), None),
        )
        .await
        .expect("the target half must not be charged the speed limit again");
        dl.expect("download half should succeed");
        ul.expect("upload half should succeed");
        assert_eq!(written, payload);
    }

    #[tokio::test]
    async fn unknown_and_zero_totals_have_different_integrity_contracts() {
        for (total, bytes, valid) in [
            (None, b"abc".as_slice(), true),
            (Some(0), b"".as_slice(), true),
            (Some(0), b"abc".as_slice(), false),
        ] {
            let data = Arc::new(StdMutex::new(Vec::new()));
            let mut target = boxed(data.clone(), None);
            let (mut writer, reader) = tokio::io::duplex(RELAY_BUF_SIZE);
            writer.write_all(bytes).await.unwrap();
            drop(writer);
            let (tx, rx) = oneshot::channel();
            tx.send(RelayMetadata {
                size: total,
                modified_at: None,
            })
            .unwrap();
            let result = relay_upload(&mut target, "/dst", reader, rx).await;
            assert_eq!(result.is_ok(), valid);
            assert_eq!(data.lock().unwrap().as_slice(), bytes);
            if let Err(error) = result {
                assert_eq!(
                    crate::ipc::CommandError::from_anyhow(&error).code,
                    crate::ipc::ErrorCode::IntegrityMismatch
                );
            }
        }
    }

    #[tokio::test]
    async fn detects_truncated_upload_via_size_check() {
        let (dl, ul, _) = run_relay(b"a file longer than three bytes".to_vec(), Some(3)).await;
        dl.expect("download half should succeed");
        let err =
            ul.expect_err("a truncated upload must be caught by the post-transfer size check");
        assert!(
            err.to_string().contains("copied incompletely"),
            "unexpected error: {err}"
        );
    }

    #[tokio::test]
    async fn relays_files_smaller_and_larger_than_buffer_size() {
        for size in [0usize, 1024, RELAY_BUF_SIZE, RELAY_BUF_SIZE + 131_073] {
            let payload: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
            let (dl, ul, written) = run_relay(payload.clone(), None).await;
            dl.unwrap_or_else(|e| panic!("download failed for size {size}: {e}"));
            ul.unwrap_or_else(|e| panic!("upload failed for size {size}: {e}"));
            assert_eq!(written, payload, "size={size}");
        }
    }

    #[tokio::test]
    async fn target_disconnect_marks_source_failure_as_partner_gone() {
        let payload = vec![0xABu8; RELAY_BUF_SIZE + 65_536];
        let source_data = Arc::new(StdMutex::new(payload));
        let mut source = boxed(source_data, None);

        let (writer, reader) = tokio::io::duplex(RELAY_BUF_SIZE);
        let (total_tx, _total_rx) = oneshot::channel();
        let progress: ProgressSink = Arc::new(|_| {});
        drop(reader);

        let err = relay_download(&mut source, "/src", writer, total_tx, progress)
            .await
            .expect_err("writing to a dropped relay reader must fail");
        assert!(
            err.is::<PartnerGone>(),
            "expected PartnerGone in error chain, got: {err:#}"
        );
    }

    #[tokio::test]
    async fn source_cancellation_reports_cancelled_on_target_half() {
        let target_data = Arc::new(StdMutex::new(Vec::new()));
        let mut target = boxed(target_data, None);
        let (writer, reader) = tokio::io::duplex(RELAY_BUF_SIZE);
        let (total_tx, total_rx) = oneshot::channel();
        // Drop both writer and metadata sender as if the source task was cancelled.
        drop(writer);
        drop(total_tx);

        let err = relay_upload(&mut target, "/dst", reader, total_rx)
            .await
            .expect_err("missing source metadata must fail target half");
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&err).code,
            crate::ipc::ErrorCode::Cancelled
        );
    }
}
