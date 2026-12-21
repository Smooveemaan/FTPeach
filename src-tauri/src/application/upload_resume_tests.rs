use super::*;
use crate::application::memory_backend::{MemoryBackend as Backend, Remote, session_for};
use crate::transfer::upload_staging::{MARK_CAP, discard_for_connection};
use std::path::PathBuf;
use std::sync::Arc;

struct Fixture {
    sessions: Sessions,
    remote: Arc<Remote>,
    key: Key,
    local: PathBuf,
    root: PathBuf,
    staging: String,
}

#[tokio::test]
async fn disconnect_bounds_stalled_cleanup_and_releases_staging_registry() {
    let remote = Arc::new(Remote {
        stall_cleanup: true,
        ..Remote::default()
    });
    let (sessions, connection_id) = session_for(&remote).await;
    let root = std::env::temp_dir().join(format!("ftpeach-deadline-{}", uuid::Uuid::new_v4()));
    std::fs::write(&root, b"x").unwrap();
    let source_pin = pin(&root).await.unwrap();
    let keys: Vec<_> = (0..40)
        .map(|index| Key {
            connection_id: connection_id.clone(),
            remote_path: format!("/file-{index}"),
        })
        .collect();
    for key in &keys {
        remember(
            key.clone(),
            format!("{}.part", key.remote_path),
            root.to_string_lossy().into_owned(),
            source_pin,
            1,
        );
    }
    let started = std::time::Instant::now();
    crate::application::session_service::disconnect(
        &sessions,
        &crate::session::ConnectingClients::default(),
        &crate::terminal::Terminals::default(),
        &connection_id,
    )
    .await;
    assert!(started.elapsed() < std::time::Duration::from_secs(6));
    assert!(sessions.all_slots().is_empty());
    for key in keys {
        assert!(staged_len(&key).is_none());
    }
    std::fs::remove_file(root).unwrap();
}

#[tokio::test]
async fn disconnect_bounds_stalled_backend_disconnect() {
    let remote = Arc::new(Remote {
        stall_cleanup: true,
        ..Remote::default()
    });
    let (sessions, connection_id) = session_for(&remote).await;
    let started = std::time::Instant::now();
    crate::application::session_service::disconnect(
        &sessions,
        &crate::session::ConnectingClients::default(),
        &crate::terminal::Terminals::default(),
        &connection_id,
    )
    .await;
    assert!(started.elapsed() < std::time::Duration::from_secs(6));
    assert!(sessions.all_slots().is_empty());
}

/// A short timeout is a request for a quick answer: the session that missed it
/// must not then hold the answer back for the whole teardown deadline.
#[tokio::test]
async fn a_session_that_timed_out_is_closed_within_that_timeout() {
    let remote = Arc::new(Remote {
        stall_cleanup: true,
        ..Remote::default()
    });
    let (sessions, connection_id) = session_for(&remote).await;
    let slot = sessions.slot_for(&connection_id);
    let started = std::time::Instant::now();
    crate::session::teardown_unresponsive(&mut *slot.lock().await, &connection_id, 200).await;
    assert!(started.elapsed() < std::time::Duration::from_secs(2));
    assert!(slot.lock().await.is_none());
}

impl Fixture {
    /// A destination with `staged` already on the server and `source` on disk,
    /// remembered as a paused upload ready to be resumed.
    async fn new(source: &[u8], staged: &[u8], refuse_ranged_read: bool) -> Self {
        let remote = Arc::new(Remote {
            refuse_ranged_read,
            ..Remote::default()
        });
        let staging = "/dir/.ftpeach-staging.part".to_string();
        remote
            .files
            .lock()
            .unwrap()
            .insert(staging.clone(), staged.to_vec());
        let (sessions, connection_id) = session_for(&remote).await;
        let root = std::env::temp_dir().join(format!("ftpeach-resume-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let local = root.join("source.bin");
        tokio::fs::write(&local, source).await.unwrap();
        let key = Key {
            connection_id,
            remote_path: "/dir/target".into(),
        };
        let fixture = Self {
            sessions,
            remote,
            key,
            local,
            root,
            staging,
        };
        fixture.remember_current().await;
        fixture
    }

    async fn remember_current(&self) {
        remember(
            self.key.clone(),
            self.staging.clone(),
            self.local.to_string_lossy().into_owned(),
            pin(&self.local).await.unwrap(),
            0,
        );
    }

    async fn resolve_now(&self) -> Option<(String, u64)> {
        let now = pin(&self.local).await.unwrap();
        resolve(&self.sessions, &self.key, &self.local, now).await
    }

    fn staging_exists(&self) -> bool {
        self.remote
            .files
            .lock()
            .unwrap()
            .contains_key(&self.staging)
    }

    fn logged(&self) -> Vec<String> {
        self.remote.logged.lock().unwrap().clone()
    }

    fn ranges_read(&self) -> Vec<(u64, usize)> {
        self.remote.ranges.lock().unwrap().clone()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[tokio::test]
async fn staged_prefix_of_an_unchanged_source_resumes_at_its_length() {
    let fixture = Fixture::new(b"hello world", b"hello", false).await;

    assert_eq!(
        fixture.resolve_now().await,
        Some((fixture.staging.clone(), 5))
    );
}

#[tokio::test]
async fn disconnect_interrupts_stalled_resume_verification() {
    let fixture = Fixture::new(b"hello world", b"hello", false).await;
    fixture
        .remote
        .stall_read
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let remote = fixture.remote.clone();
    let sessions = fixture.sessions.clone();
    let id = fixture.key.connection_id.clone();
    let resolving = tokio::spawn(async move {
        let result = fixture.resolve_now().await;
        (result, fixture)
    });
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        while remote.ranges.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(1),
        crate::application::session_service::disconnect(
            &sessions,
            &crate::session::ConnectingClients::default(),
            &crate::terminal::Terminals::default(),
            &id,
        ),
    )
    .await
    .unwrap();
    let (result, fixture) = tokio::time::timeout(std::time::Duration::from_secs(1), resolving)
        .await
        .unwrap()
        .unwrap();
    assert!(result.is_none());
    assert!(
        fixture.staging_exists(),
        "an unverified disconnected partial is retained"
    );
    assert!(sessions.all_slots().is_empty());
}

/// Resuming has to cost the same whether five bytes or five gigabytes were
/// already staged. Verification bytes are paced by the bandwidth limit, so a
/// window that tracked progress made each resume slower than the one before it.
#[tokio::test]
async fn verification_reads_back_a_bounded_tail_however_much_was_staged() {
    let window = VERIFY_WINDOW as usize;
    let source: Vec<u8> = (0..window * 3).map(|i| (i % 251) as u8).collect();
    let staged = &source[..window * 2];
    let fixture = Fixture::new(&source, staged, false).await;

    assert_eq!(
        fixture.resolve_now().await,
        Some((fixture.staging.clone(), staged.len() as u64))
    );
    assert_eq!(
        fixture.ranges_read(),
        [(staged.len() as u64 - VERIFY_WINDOW, window)],
        "the tail proves the overlap; re-reading the whole prefix only costs time"
    );
}

/// The window ends at the staging file's length, so a prefix shorter than the
/// window is read whole rather than from a negative offset.
#[tokio::test]
async fn a_prefix_shorter_than_the_window_is_read_from_the_start() {
    let fixture = Fixture::new(b"hello world", b"hello", false).await;

    assert!(fixture.resolve_now().await.is_some());
    assert_eq!(fixture.ranges_read(), [(0, 5)]);
}

#[tokio::test]
async fn a_source_edited_while_paused_restarts_and_drops_its_staging() {
    let fixture = Fixture::new(b"hello world", b"hello", false).await;
    tokio::fs::write(&fixture.local, b"hello there, world")
        .await
        .unwrap();

    assert_eq!(fixture.resolve_now().await, None);
    assert!(!fixture.staging_exists());
}

/// The pin cannot see an edit that preserves size and mtime, so the bytes on
/// the wire have to be the ones that catch it.
#[tokio::test]
async fn staging_that_is_not_a_prefix_restarts_even_when_the_pin_matches() {
    let fixture = Fixture::new(b"hello world", b"hellX", false).await;

    assert_eq!(fixture.resolve_now().await, None);
    assert!(!fixture.staging_exists());
}

#[tokio::test]
async fn staging_longer_than_its_source_restarts() {
    let fixture = Fixture::new(b"tiny", b"much longer than the source", false).await;

    assert_eq!(fixture.resolve_now().await, None);
    assert!(!fixture.staging_exists());
}

#[tokio::test]
async fn empty_staging_has_nothing_to_resume() {
    let fixture = Fixture::new(b"hello world", b"", false).await;

    assert_eq!(fixture.resolve_now().await, None);
    assert!(!fixture.staging_exists());
}

#[tokio::test]
async fn a_protocol_without_ranged_reads_never_resumes() {
    let fixture = Fixture::new(b"hello world", b"hello", true).await;

    assert_eq!(fixture.resolve_now().await, None);
    assert!(!fixture.staging_exists());
}

#[tokio::test]
async fn another_local_file_cannot_adopt_the_staging() {
    let fixture = Fixture::new(b"hello world", b"hello", false).await;
    let impostor = fixture.root.join("impostor.bin");
    tokio::fs::write(&impostor, b"hello world").await.unwrap();

    let now = pin(&impostor).await.unwrap();
    assert_eq!(
        resolve(&fixture.sessions, &fixture.key, &impostor, now).await,
        None
    );
    assert!(!fixture.staging_exists());
}

#[tokio::test]
async fn resolving_twice_cannot_hand_the_same_staging_to_two_attempts() {
    let fixture = Fixture::new(b"hello world", b"hello", false).await;

    assert!(fixture.resolve_now().await.is_some());
    assert_eq!(fixture.resolve_now().await, None);
    // Claimed, not abandoned: the first attempt still owns it.
    assert!(fixture.staging_exists());
}

#[tokio::test]
async fn discarding_a_destination_deletes_the_staging_it_held() {
    let fixture = Fixture::new(b"hello world", b"hello", false).await;

    discard(&fixture.sessions, &fixture.key).await;

    assert!(!fixture.staging_exists());
    assert_eq!(fixture.resolve_now().await, None);
}

#[tokio::test]
async fn tearing_down_a_connection_deletes_every_staging_it_held() {
    let fixture = Fixture::new(b"hello world", b"hello", false).await;
    let mut browse = Backend::over_server(fixture.remote.clone(), &fixture.key.connection_id);

    discard_for_connection(&mut browse, &fixture.key.connection_id).await;

    assert!(!fixture.staging_exists());
}

/// Restarting is invisible from the outside — the upload simply runs again from
/// zero — so this log line is the only thing separating "we checked, and these
/// bytes could not be trusted" from "resuming silently never happened".
#[tokio::test]
async fn every_refused_resume_names_its_reason_in_the_connection_log() {
    let edited = Fixture::new(b"hello world", b"hello", false).await;
    tokio::fs::write(&edited.local, b"hello there, world")
        .await
        .unwrap();
    assert_eq!(edited.resolve_now().await, None);
    assert_eq!(edited.logged(), ["uploadRestartedSourceChanged"]);

    let torn = Fixture::new(b"hello world", b"hellX", false).await;
    assert_eq!(torn.resolve_now().await, None);
    assert_eq!(torn.logged(), ["uploadRestartedMismatch"]);

    let unreadable = Fixture::new(b"hello world", b"hello", true).await;
    assert_eq!(unreadable.resolve_now().await, None);
    assert_eq!(unreadable.logged(), ["uploadRestartedUnverified"]);
}

#[tokio::test]
async fn a_resumed_upload_says_so_rather_than_appending_silently() {
    let fixture = Fixture::new(b"hello world", b"hello", false).await;

    assert!(fixture.resolve_now().await.is_some());
    assert_eq!(fixture.logged(), ["uploadResumed"]);
}

#[tokio::test]
async fn a_pause_mark_is_consumed_by_the_attempt_it_aborts() {
    let transfer_id = uuid::Uuid::new_v4().to_string();

    mark_paused(&transfer_id);

    assert!(take_pause_mark(&transfer_id));
    assert!(!take_pause_mark(&transfer_id));
}

#[test]
fn unconsumed_pause_marks_cannot_grow_without_bound() {
    let ids: Vec<String> = (0..MARK_CAP + 8)
        .map(|_| uuid::Uuid::new_v4().to_string())
        .collect();
    for id in &ids {
        mark_paused(id);
    }

    assert!(!take_pause_mark(&ids[0]));
    assert!(take_pause_mark(ids.last().unwrap()));
}

#[tokio::test]
async fn resume_verification_falls_back_to_transfer_pool_when_browse_is_dead() {
    use crate::application::memory_backend::sessions_with_pair;
    for mid_read_drop in [false, true] {
        let browse_remote = Arc::new(Remote::default());
        let transfer_remote = Arc::new(Remote::default());
        let staging = format!("/dir/.ftpeach-{}.part", uuid::Uuid::new_v4());
        transfer_remote
            .files
            .lock()
            .unwrap()
            .insert(staging.clone(), b"hello".to_vec());
        if mid_read_drop {
            browse_remote
                .files
                .lock()
                .unwrap()
                .insert(staging.clone(), b"hello".to_vec());
            browse_remote
                .fail_read_connection_lost
                .store(true, std::sync::atomic::Ordering::SeqCst);
        } else {
            browse_remote
                .disconnected
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
        let (sessions, connection_id) = sessions_with_pair(&browse_remote, &transfer_remote).await;
        let root = std::env::temp_dir().join(format!("ftpeach-resume-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let local = root.join("source.bin");
        tokio::fs::write(&local, b"hello world").await.unwrap();
        let key = Key {
            connection_id,
            remote_path: "/dir/target".into(),
        };
        let source_pin = pin(&local).await.unwrap();
        remember(
            key.clone(),
            staging.clone(),
            local.to_string_lossy().into_owned(),
            source_pin,
            5,
        );

        let resolved = resolve(&sessions, &key, &local, source_pin).await;
        assert_eq!(resolved, Some((staging.clone(), 5)));
        assert!(transfer_remote.files.lock().unwrap().contains_key(&staging));
        let _ = std::fs::remove_dir_all(&root);
    }
}
