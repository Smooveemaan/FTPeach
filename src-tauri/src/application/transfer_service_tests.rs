use super::*;
use crate::application::memory_backend::{MemoryBackend as Backend, Remote};
use crate::transfer::transfer_pool::{BoxBackend, PoolSize, TransferPool};
use std::sync::Mutex;
use std::sync::atomic::Ordering::SeqCst;
use tokio::io::AsyncWriteExt;

fn backend(remote: &Arc<Remote>) -> BoxBackend {
    Box::new(Backend::over_server(remote.clone(), "test"))
}
fn backend_on(remote: &Arc<Remote>, server: &str) -> BoxBackend {
    Box::new(Backend::over_server(remote.clone(), server))
}
fn fixture(stall: bool, reject_rename: bool) -> Arc<Remote> {
    let remote = Arc::new(Remote {
        stall,
        reject_rename,
        ..Remote::default()
    });
    remote
        .files
        .lock()
        .unwrap()
        .insert("/target".into(), b"old".to_vec());
    remote
}
/// A pool of one connection to `remote`.
fn one_connection_pool(remote: &Arc<Remote>) -> TransferPool {
    one_connection_pool_on(remote, "test")
}
fn one_connection_pool_on(remote: &Arc<Remote>, server: &str) -> TransferPool {
    let remote = remote.clone();
    let server = server.to_owned();
    TransferPool::new(
        Arc::new(move || {
            let remote = remote.clone();
            let server = server.clone();
            Box::pin(async move { Ok(backend_on(&remote, &server)) })
        }),
        PoolSize::Fixed(1),
    )
}
/// Sessions holding one, "test", browsing `remote` beside `pool`.
async fn sessions_with(remote: &Arc<Remote>, pool: &TransferPool) -> Sessions {
    let sessions = Sessions::default();
    *sessions.slot_for("test").lock().await = Some(crate::session::Session {
        browse_client: backend(remote),
        server: "test".into(),
        origin_base: String::new(),
        transfer_pool: pool.clone(),
        browse_timeout_ms: 1000,
        browse_config: None,
    });
    sessions
}
/// A local file to upload, removed when dropped.
struct Source(PathBuf);
impl Source {
    fn new() -> Self {
        Self::with_bytes(b"abc")
    }
    fn with_bytes(bytes: &[u8]) -> Self {
        let path = std::env::temp_dir().join(format!("ftpeach-source-{}", uuid::Uuid::new_v4()));
        std::fs::write(&path, bytes).unwrap();
        Self(path)
    }
}
impl Drop for Source {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}
fn assert_old(remote: &Remote) {
    assert_eq!(remote.files.lock().unwrap()["/target"], b"old");
}

#[tokio::test]
async fn upload_commit_reports_done_only_after_successful_rename() {
    for reject in [false, true] {
        let remote = fixture(false, reject);
        let mut backend = backend(&remote);
        let partial = remote_partial_path("/target");
        let events = Arc::new(Mutex::new(Vec::new()));
        let events_for_sink = events.clone();
        let staged_whole = std::sync::atomic::AtomicBool::new(false);
        let receipt = std::sync::Mutex::new(None);
        let source = Source::new();
        let upload = upload_staged(
            &mut backend,
            &source.0,
            &partial,
            "/target",
            false,
            Arc::new(move |event| events_for_sink.lock().unwrap().push(event)),
            &staged_whole,
            &receipt,
        );
        let result = crate::protocol::ALLOW_OVERWRITE.scope(true, upload).await;
        assert_eq!(result.is_err(), reject);
        assert_eq!(
            events
                .lock()
                .unwrap()
                .iter()
                .filter(|event| matches!(event, ProgressInfo::Done))
                .count(),
            usize::from(!reject)
        );
        if reject {
            assert_old(&remote);
        } else {
            assert_eq!(remote.files.lock().unwrap()["/target"], b"new");
        }
    }
}

#[tokio::test]
async fn a_source_saved_over_while_uploading_is_not_put_in_place_and_says_so() {
    for lengthen in [false, true] {
        let remote = Arc::new(Remote {
            rewrite_source: !lengthen,
            lengthen_source: lengthen,
            ..Remote::default()
        });
        remote
            .files
            .lock()
            .unwrap()
            .insert("/target".into(), b"old".to_vec());
        let mut backend = backend(&remote);
        let partial = remote_partial_path("/target");
        let source = Source::new();
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done_for_sink = done.clone();
        let staged_whole = std::sync::atomic::AtomicBool::new(false);
        let receipt = std::sync::Mutex::new(None);
        let upload = upload_staged(
            &mut backend,
            &source.0,
            &partial,
            "/target",
            false,
            Arc::new(move |event| {
                if matches!(event, ProgressInfo::Done) {
                    done_for_sink.store(true, SeqCst);
                }
            }),
            &staged_whole,
            &receipt,
        );
        let error = crate::protocol::ALLOW_OVERWRITE
            .scope(true, upload)
            .await
            .unwrap_err();
        // At its own length or not, the error names the source as what changed.
        assert_eq!(
            CommandError::from_anyhow(&error).code,
            ErrorCode::SourceChanged
        );
        assert!(!done.load(SeqCst));
        assert_old(&remote);
    }
}

#[cfg(unix)]
#[tokio::test]
async fn metadata_ctime_update_during_large_upload_does_not_fail_as_source_changed() {
    use std::os::unix::fs::MetadataExt;
    let payload = vec![0x5Au8; 1024 * 1024 + 64];
    let source = Source::with_bytes(&payload);
    let before = std::fs::metadata(&source.0).unwrap();
    let before_ctime = (before.ctime(), before.ctime_nsec());
    let before_mtime = (before.mtime(), before.mtime_nsec());

    let remote = fixture(false, false);
    *remote.on_upload_local.lock().unwrap() = Some(Box::new(|path| {
        std::thread::sleep(std::time::Duration::from_millis(5));
        #[cfg(target_os = "macos")]
        {
            use std::ffi::CString;
            use std::os::unix::ffi::OsStrExt;
            let c_path = CString::new(path.as_os_str().as_bytes()).unwrap();
            let c_name = CString::new("user.ftpeach.test").unwrap();
            let value = b"1";
            // SAFETY: NUL-terminated path and xattr name with valid byte slice.
            let rc = unsafe {
                libc::setxattr(
                    c_path.as_ptr(),
                    c_name.as_ptr(),
                    value.as_ptr().cast(),
                    value.len(),
                    0,
                    0,
                )
            };
            assert_eq!(
                rc,
                0,
                "setxattr failed: {}",
                std::io::Error::last_os_error()
            );
        }
        #[cfg(not(target_os = "macos"))]
        {
            let perms = std::fs::metadata(path).unwrap().permissions();
            std::fs::set_permissions(path, perms).unwrap();
        }
    }));

    run_staged_overwrite(&remote, &source.0).await.unwrap();

    let after = std::fs::metadata(&source.0).unwrap();
    assert_ne!((after.ctime(), after.ctime_nsec()), before_ctime);
    assert_eq!((after.mtime(), after.mtime_nsec()), before_mtime);
    assert_eq!(remote.files.lock().unwrap()["/target"], b"new");
}

async fn run_staged_overwrite(
    remote: &Arc<Remote>,
    source: &std::path::Path,
) -> crate::protocol::BackendResult<()> {
    let mut backend = backend(remote);
    let partial = remote_partial_path("/target");
    let staged_whole = std::sync::atomic::AtomicBool::new(false);
    let receipt = std::sync::Mutex::new(None);
    let upload = upload_staged(
        &mut backend,
        source,
        &partial,
        "/target",
        false,
        Arc::new(|_| {}),
        &staged_whole,
        &receipt,
    );
    crate::protocol::ALLOW_OVERWRITE.scope(true, upload).await
}

#[tokio::test]
async fn large_source_content_edit_while_uploading_still_reports_source_changed() {
    let payload = vec![0x5Au8; 1024 * 1024 + 64];
    let source = Source::with_bytes(&payload);
    let remote = fixture(false, false);
    *remote.on_upload_local.lock().unwrap() = Some(Box::new(|path| {
        std::thread::sleep(std::time::Duration::from_millis(5));
        let edited = vec![0xA5u8; 1024 * 1024 + 64];
        std::fs::write(path, edited).unwrap();
    }));

    let error = run_staged_overwrite(&remote, &source.0).await.unwrap_err();
    assert_eq!(
        CommandError::from_anyhow(&error).code,
        ErrorCode::SourceChanged
    );
    assert_old(&remote);
}

#[tokio::test]
async fn queued_and_active_upload_cancellation_preserve_old_target_and_cleanup_only_staging() {
    for queued in [false, true] {
        let remote = fixture(true, false);
        let pool = one_connection_pool(&remote);
        let partial = remote_partial_path("/target");
        let task_partial = partial.clone();
        let source = Source::new();
        let task_source = source.0.clone();
        let task: TaskFn = Box::new(move |backend| {
            Box::pin(async move {
                upload_staged(
                    backend,
                    &task_source,
                    &task_partial,
                    "/target",
                    false,
                    Arc::new(|_| {}),
                    &std::sync::atomic::AtomicBool::new(false),
                    &std::sync::Mutex::new(None),
                )
                .await
            })
        });
        if queued {
            pool.cancel("upload");
        }
        let running_pool = pool.clone();
        let running = tokio::spawn(async move { running_pool.run("upload".into(), task).await });
        if !queued {
            tokio::time::timeout(std::time::Duration::from_secs(2), remote.writing.notified())
                .await
                .unwrap();
            pool.cancel("upload");
        }
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(2), running)
                .await
                .unwrap()
                .unwrap()
                .is_err()
        );
        assert_old(&remote);
        let sessions = sessions_with(&remote, &pool).await;
        cleanup_remote_partial(&sessions, "test", "test", &partial).await;
        assert_eq!(remote.files.lock().unwrap().len(), 1);
        assert_old(&remote);
        pool.destroy().await;
    }
}

#[tokio::test]
async fn staging_cleanup_outlasts_a_server_still_holding_the_stopped_upload() {
    let remote = fixture(false, false);
    let partial = remote_partial_path("/target");
    remote
        .files
        .lock()
        .unwrap()
        .insert(partial.clone(), b"ne".to_vec());
    remote.held_removals.store(3, SeqCst);
    let pool = one_connection_pool(&remote);
    let sessions = sessions_with(&remote, &pool).await;

    cleanup_remote_partial(&sessions, "test", "test", &partial).await;

    assert!(!remote.files.lock().unwrap().contains_key(&partial));
    assert_old(&remote);
    pool.destroy().await;
}

async fn spawn_target_upload(
    remote: &Arc<Remote>,
    server: &str,
    connection_id: &str,
    transfer_id: &str,
    source: &Source,
) -> (
    Sessions,
    TransferPool,
    tokio::task::JoinHandle<crate::ipc::CommandResult<()>>,
) {
    let pool = one_connection_pool_on(remote, server);
    let sessions = Sessions::default();
    let slot = sessions.slot_for(connection_id);
    assert!(sessions.register_pool(connection_id, &slot, pool.clone()));
    *slot.lock().await = Some(crate::session::Session {
        browse_client: backend_on(remote, server),
        server: server.to_owned(),
        origin_base: String::new(),
        transfer_pool: pool.clone(),
        browse_timeout_ms: 1000,
        browse_config: None,
    });
    let progress = ProgressEmitter::for_tests(|_| {});
    let upload_sessions = sessions.clone();
    let upload_conn = connection_id.to_owned();
    let upload_xfer = transfer_id.to_owned();
    let upload_local = source.0.to_string_lossy().into_owned();
    let upload = tokio::spawn(async move {
        transfer_upload(
            &upload_sessions,
            &progress,
            upload_conn,
            upload_xfer,
            upload_local,
            "/target".into(),
            false,
            Some(true),
        )
        .await
    });
    (sessions, pool, upload)
}

#[tokio::test]
async fn pause_during_finalize_then_connection_loss_strands_and_recovers_on_reconnect() {
    for via_disconnect in [false, true] {
        let server = format!("pause-finalize-{}", uuid::Uuid::new_v4());
        let connection_id = format!("conn-{}", uuid::Uuid::new_v4());
        let transfer_id = format!("xfer-{}", uuid::Uuid::new_v4());
        let remote = fixture(false, false);
        remote.set_aside_stall.store(true, SeqCst);
        let source = Source::new();
        let (sessions, pool, upload) =
            spawn_target_upload(&remote, &server, &connection_id, &transfer_id, &source).await;

        // Wait until the original target is renamed aside and the second rename stalls.
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            remote.set_aside_ready.notified(),
        )
        .await
        .unwrap();

        // Pause the upload mid-finalize.
        transfer_cancel(
            &sessions,
            connection_id.clone(),
            transfer_id.clone(),
            CancelIntent::Pause,
        )
        .await
        .unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(2), upload)
                .await
                .unwrap()
                .unwrap()
                .is_err()
        );
        // Original file is currently under its hidden .old name.
        assert!(!remote.files.lock().unwrap().contains_key("/target"));

        // Now the link dies and the user either stops after session loss or disconnects.
        remote.set_aside_stall.store(false, SeqCst);
        remote.reject_restore.store(true, SeqCst);
        if via_disconnect {
            crate::application::session_service::disconnect(
                &sessions,
                &crate::session::ConnectingClients::default(),
                &crate::terminal::Terminals::default(),
                &connection_id,
            )
            .await;
        } else {
            sessions.remove(&connection_id);
            let _ = transfer_cancel(
                &sessions,
                connection_id.clone(),
                transfer_id.clone(),
                CancelIntent::Stop,
            )
            .await;
        }

        // The set-aside replacement must now be stranded for reconnect recovery.
        let stranded = crate::protocol::stranded_on(&server);
        assert_eq!(stranded.len(), 1);
        assert!(stranded[0].delete_staging);

        // Next connection to the same server puts /target back and removes the staging file.
        remote.reject_restore.store(false, SeqCst);
        let mut reconnected = Backend::over_server(remote.clone(), &server);
        crate::transfer::upload_staging::put_back_stranded(&mut reconnected, &server).await;

        assert!(crate::protocol::stranded_on(&server).is_empty());
        assert_eq!(remote.files.lock().unwrap().len(), 1);
        assert_old(&remote);
        pool.destroy().await;
    }
}

#[tokio::test]
async fn relay_does_not_commit_after_source_failure_or_disconnect() {
    for completion in [Some(true), Some(false), None] {
        let remote = fixture(false, false);
        let mut backend = backend(&remote);
        let partial = remote_partial_path("/target");
        let (mut writer, reader) = tokio::io::duplex(64);
        writer.write_all(b"new").await.unwrap();
        drop(writer);
        let (total_tx, total_rx) = tokio::sync::oneshot::channel();
        total_tx
            .send(crate::transfer::relay::RelayMetadata {
                size: Some(3),
                modified_at: None,
            })
            .unwrap();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        if let Some(done) = completion {
            done_tx.send(done).unwrap();
        } else {
            drop(done_tx);
        }
        let result = crate::protocol::ALLOW_OVERWRITE
            .scope(
                true,
                relay_staged(&mut backend, &partial, "/target", reader, total_rx, done_rx),
            )
            .await;
        assert_eq!(result.is_ok(), completion == Some(true));
        if completion != Some(true) {
            assert_old(&remote);
        }
    }
}

/// Another operation may not delete or replace a file while it is copied to
/// another server, as it may not with a folder; it may still read it.
#[tokio::test]
async fn a_file_copied_between_servers_keeps_writers_off_its_source() {
    use crate::local_fs::target_reservation::{Access, Reservation};
    let source = fixture(true, false);
    source
        .files
        .lock()
        .unwrap()
        .insert("/source".into(), b"abc".to_vec());
    let target = fixture(false, false);
    let (source_pool, target_pool) = (one_connection_pool(&source), one_connection_pool(&target));
    let sessions = sessions_with(&source, &source_pool).await;
    *sessions.slot_for("target").lock().await = Some(crate::session::Session {
        browse_client: backend_on(&target, "target"),
        server: "target".into(),
        origin_base: String::new(),
        transfer_pool: target_pool.clone(),
        browse_timeout_ms: 1000,
        browse_config: None,
    });
    let progress = ProgressEmitter::for_tests(|_| {});
    let copy = transfer_remote_copy(
        &sessions,
        &progress,
        "test".into(),
        "target".into(),
        "copy".into(),
        "/source".into(),
        "/copied".into(),
        None,
    );
    tokio::pin!(copy);
    tokio::select! {
        _ = &mut copy => panic!("the source stalls"),
        _ = source.writing.notified() => {}
    }
    let writer = Reservation::acquire_remote(&sessions, "test", "/source", Access::Write).await;
    assert_eq!(
        CommandError::from_anyhow(&writer.err().unwrap()).code,
        ErrorCode::Busy
    );
    assert!(
        Reservation::acquire_remote(&sessions, "test", "/source", Access::Read)
            .await
            .is_ok()
    );
    source_pool.cancel("copy:src");
    target_pool.cancel("copy:dst");
    assert!(copy.await.is_err());
    assert!(
        Reservation::acquire_remote(&sessions, "test", "/source", Access::Write)
            .await
            .is_ok()
    );
    source_pool.destroy().await;
    target_pool.destroy().await;
}

#[test]
fn remote_staging_names_are_distinct_siblings() {
    let first = remote_partial_path("/dir/report.ftpeach-old");
    let second = remote_partial_path("/dir/report.txt");
    assert_ne!(first, second);
    assert!(first.starts_with("/dir/.ftpeach-"));
}

#[test]
fn remote_directory_move_requires_a_shared_session_and_non_nested_target() {
    assert!(
        transfer_validate_remote_copy(
            "/folder".into(),
            "/folder/child".into(),
            "same".into(),
            "same".into(),
            true
        )
        .is_err()
    );
    assert!(
        transfer_validate_remote_copy(
            "/folder".into(),
            "/alias/child".into(),
            "first".into(),
            "second".into(),
            true
        )
        .is_err()
    );
    assert!(
        transfer_validate_remote_copy(
            "/folder".into(),
            "/other/folder".into(),
            "same".into(),
            "same".into(),
            true
        )
        .is_ok()
    );
    assert!(
        transfer_validate_remote_copy(
            "/folder".into(),
            "/folder".into(),
            "first".into(),
            "second".into(),
            false
        )
        .is_ok()
    );
}

#[tokio::test]
async fn published_anyway_falls_back_to_transfer_pool_when_browse_is_dead() {
    let dead_browse = Arc::new(Remote {
        disconnected: std::sync::atomic::AtomicBool::new(true),
        ..Remote::default()
    });
    let healthy_transfer = Arc::new(Remote::default());
    let partial = remote_partial_path("/target");
    healthy_transfer
        .files
        .lock()
        .unwrap()
        .insert("/target".into(), b"hello".to_vec());
    let (sessions, id) =
        crate::application::memory_backend::sessions_with_pair(&dead_browse, &healthy_transfer)
            .await;

    assert!(published_anyway(&sessions, &id, &partial, "/target", 5).await);

    // If the staging file is still present on the server, the rename did not finish.
    healthy_transfer
        .files
        .lock()
        .unwrap()
        .insert(partial.clone(), b"hello".to_vec());
    assert!(!published_anyway(&sessions, &id, &partial, "/target", 5).await);
}

#[tokio::test]
async fn storage_full_upload_failure_cleans_staging_even_when_browse_is_dead() {
    let dead_browse = Arc::new(Remote {
        disconnected: std::sync::atomic::AtomicBool::new(true),
        ..Remote::default()
    });
    let transfer_remote = Arc::new(Remote::default());
    transfer_remote.fail_upload_storage_full.store(true, SeqCst);
    let (sessions, id) =
        crate::application::memory_backend::sessions_with_pair(&dead_browse, &transfer_remote)
            .await;
    let source = Source::new();
    let progress = ProgressEmitter::for_tests(|_| {});

    let err = transfer_upload(
        &sessions,
        &progress,
        id,
        format!("xfer-{}", uuid::Uuid::new_v4()),
        source.0.to_string_lossy().into_owned(),
        "/target".into(),
        false,
        Some(true),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, ErrorCode::StorageFull);
    // The partial file created before StorageFull must be cleaned up via the transfer pool.
    assert!(transfer_remote.files.lock().unwrap().is_empty());
}

#[tokio::test]
async fn stopped_upload_when_both_connections_fail_strands_staging_for_next_connect() {
    let server = format!("stop-strand-{}", uuid::Uuid::new_v4());
    let connection_id = format!("conn-{}", uuid::Uuid::new_v4());
    let transfer_id = format!("xfer-{}", uuid::Uuid::new_v4());
    let remote = fixture(true, false);
    let source = Source::new();
    let (sessions, pool, upload) =
        spawn_target_upload(&remote, &server, &connection_id, &transfer_id, &source).await;

    tokio::time::timeout(std::time::Duration::from_secs(2), remote.writing.notified())
        .await
        .unwrap();
    // Simulate link loss right before stopping so neither browse nor transfer pool can delete .part.
    remote.disconnected.store(true, SeqCst);
    transfer_cancel(
        &sessions,
        connection_id.clone(),
        transfer_id.clone(),
        CancelIntent::Stop,
    )
    .await
    .unwrap();
    let err = tokio::time::timeout(std::time::Duration::from_secs(5), upload)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::StagingLeft);
    // Staging file is still on the server and recorded as stranded.
    let stranded = crate::transfer::upload_staging::stranded_for(&server);
    assert_eq!(stranded.len(), 1);
    assert!(remote.files.lock().unwrap().contains_key(&stranded[0]));

    // Next connection to the same server removes the stranded .part file, keeping /target intact.
    remote.disconnected.store(false, SeqCst);
    let mut reconnected = Backend::over_server(remote.clone(), &server);
    crate::transfer::upload_staging::put_back_stranded(&mut reconnected, &server).await;
    assert!(crate::transfer::upload_staging::stranded_for(&server).is_empty());
    assert_eq!(remote.files.lock().unwrap().len(), 1);
    assert_old(&remote);
    pool.destroy().await;
}

#[tokio::test]
async fn upload_and_relay_propagate_source_mtime_when_enabled() {
    let expected: jiff::Timestamp = "2023-07-20T08:15:45Z".parse().unwrap();

    // Local upload -> remote target preserves local file's modification time.
    let source = Source::new();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&source.0)
        .unwrap()
        .set_modified(std::time::SystemTime::try_from(expected).unwrap())
        .unwrap();
    let remote = Arc::new(Remote::default());
    let mut backend = backend(&remote);
    let partial = remote_partial_path("/uploaded");
    let staged_whole = std::sync::atomic::AtomicBool::new(false);
    let confirmed = std::sync::Mutex::new(None);
    crate::protocol::PRESERVE_TIMESTAMPS_OVERRIDE
        .scope(
            true,
            crate::protocol::ALLOW_OVERWRITE.scope(
                true,
                upload_staged(
                    &mut backend,
                    &source.0,
                    &partial,
                    "/uploaded",
                    false,
                    Arc::new(|_| {}),
                    &staged_whole,
                    &confirmed,
                ),
            ),
        )
        .await
        .unwrap();
    let uploaded_mtime = remote
        .mtimes
        .lock()
        .unwrap()
        .get("/uploaded")
        .copied()
        .unwrap();
    assert!((uploaded_mtime.as_second() - expected.as_second()).abs() <= 1);

    // Disabled override leaves remote mtime unset.
    let partial2 = remote_partial_path("/uploaded-no-mtime");
    let staged_whole2 = std::sync::atomic::AtomicBool::new(false);
    let confirmed2 = std::sync::Mutex::new(None);
    crate::protocol::PRESERVE_TIMESTAMPS_OVERRIDE
        .scope(
            false,
            crate::protocol::ALLOW_OVERWRITE.scope(
                true,
                upload_staged(
                    &mut backend,
                    &source.0,
                    &partial2,
                    "/uploaded-no-mtime",
                    false,
                    Arc::new(|_| {}),
                    &staged_whole2,
                    &confirmed2,
                ),
            ),
        )
        .await
        .unwrap();
    assert!(
        !remote
            .mtimes
            .lock()
            .unwrap()
            .contains_key("/uploaded-no-mtime")
    );

    // Server -> Server relay preserves source mtime onto the renamed target.
    let partial3 = remote_partial_path("/relayed");
    let (mut writer, reader) = tokio::io::duplex(64);
    writer.write_all(b"abc").await.unwrap();
    drop(writer);
    let (meta_tx, meta_rx) = tokio::sync::oneshot::channel();
    meta_tx
        .send(crate::transfer::relay::RelayMetadata {
            size: Some(3),
            modified_at: Some(expected),
        })
        .unwrap();
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    done_tx.send(true).unwrap();
    crate::protocol::PRESERVE_TIMESTAMPS_OVERRIDE
        .scope(
            true,
            crate::protocol::ALLOW_OVERWRITE.scope(
                true,
                relay_staged(
                    &mut backend,
                    &partial3,
                    "/relayed",
                    reader,
                    meta_rx,
                    done_rx,
                ),
            ),
        )
        .await
        .unwrap();
    assert_eq!(
        remote.mtimes.lock().unwrap().get("/relayed"),
        Some(&expected)
    );
}
