//! Deleting the staging file an upload or a copy between servers abandoned.

use crate::ipc::{CommandError, ErrorCode};
use crate::runtime::app_log;
use crate::session::Sessions;
use crate::transfer::upload_staging::{
    REMOVE_ATTEMPTS as STAGING_REMOVE_ATTEMPTS, REMOVE_PAUSE as STAGING_REMOVE_PAUSE,
    log_staging_left,
};
use std::time::Duration;

/// How long a transfer waits for its staging file to go before it settles. A
/// server that stopped answering gets the rest of the cleanup in the
/// background, so a Stop does not sit in "Cancelling" for its timeouts.
const SETTLE_BUDGET: Duration = Duration::from_secs(10);

#[derive(Clone, Copy)]
struct CleanupTiming {
    settle_budget: Duration,
    browse_lock: Duration,
    browse_remove: Duration,
    remove_pause: Duration,
    fallback_remove: Duration,
    fallback_outer: Duration,
}

const DEFAULT_TIMING: CleanupTiming = CleanupTiming {
    settle_budget: SETTLE_BUDGET,
    browse_lock: Duration::from_secs(5),
    browse_remove: Duration::from_secs(10),
    remove_pause: STAGING_REMOVE_PAUSE,
    fallback_remove: Duration::from_secs(20),
    fallback_outer: Duration::from_secs(30),
};

/// How a staging cleanup ended, as far as the caller has to know.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Cleanup {
    /// Nothing to tell: the file is gone, a removal is still at it in the
    /// background, or it was kept on purpose and reported otherwise.
    Done,
    /// The server would not let the file go; it stays, and the log says so.
    Left,
    /// No session to try with: the connection's teardown deletes the file.
    NoSession,
}

/// Only an attempt's randomly named staging file is eligible for cleanup.
/// A disconnected server may retain that artifact; never fall back to deleting
/// the final destination. Retries use a fresh staging file and restart upload.
///
/// Without a session the file is left to the connection's teardown, which is
/// what took the session away, and any set-aside replacement is stranded for
/// the next connection to `server`. A cleanup that outlasts [`SETTLE_BUDGET`]
/// goes on behind the caller and logs how it ended.
pub(crate) async fn cleanup_remote_partial(
    sessions: &Sessions,
    connection_id: &str,
    server: &str,
    partial: &str,
) -> Cleanup {
    cleanup_remote_partial_with(sessions, connection_id, server, partial, DEFAULT_TIMING).await
}

async fn cleanup_remote_partial_with(
    sessions: &Sessions,
    connection_id: &str,
    server: &str,
    partial: &str,
    timing: CleanupTiming,
) -> Cleanup {
    let (sessions, connection_id, server, owned) = (
        sessions.clone(),
        connection_id.to_owned(),
        server.to_owned(),
        partial.to_owned(),
    );
    let cleanup = tokio::spawn(async move {
        clean_staging_with(&sessions, &connection_id, &server, &owned, timing).await
    });
    match tokio::time::timeout(timing.settle_budget, cleanup).await {
        Ok(ended) => ended.unwrap_or(Cleanup::NoSession),
        Err(_) => {
            log::warn!(
                "Still cleaning transfer staging file {partial}; the transfer settles meanwhile"
            );
            app_log::record_event(
                "transfer",
                "remote .part cleanup: backgrounded after budget",
            );
            Cleanup::Done
        }
    }
}

async fn clean_staging_with(
    sessions: &Sessions,
    connection_id: &str,
    server: &str,
    partial: &str,
    timing: CleanupTiming,
) -> Cleanup {
    let shutdown = sessions.shutdown_token();
    if shutdown.is_cancelled() {
        crate::protocol::strand_set_aside(partial, server);
        return Cleanup::NoSession;
    }
    // Only the wait for the browsing connection is kept short. A removal cut
    // off mid-reply would cost FTP that connection, and the pane its listing
    // with it, so once started it gets as long as a server that still answers
    // could need. Err: the browsing connection is busy or not answering.
    let cleaned: Result<Cleanup, ()> = async {
        for attempt in 1..=STAGING_REMOVE_ATTEMPTS {
            {
                let slot = sessions.lookup_slot(connection_id);
                let mut guard = tokio::select! {
                    biased;
                    _ = shutdown.cancelled() => {
                        crate::protocol::strand_set_aside(partial, server);
                        return Ok(Cleanup::NoSession);
                    }
                    locked = tokio::time::timeout(timing.browse_lock, slot.lock()) => {
                        let Ok(guard) = locked else {
                            return Err(());
                        };
                        guard
                    }
                };
                let Some(session) = guard.as_mut() else {
                    log::warn!("No session to clean transfer staging file {partial}");
                    crate::protocol::strand_set_aside(partial, server);
                    return Ok(Cleanup::NoSession);
                };
                if attempt == 1 {
                    let put_back = tokio::select! {
                        biased;
                        _ = shutdown.cancelled() => {
                            crate::protocol::strand_set_aside(partial, server);
                            return Ok(Cleanup::NoSession);
                        }
                        ok = crate::protocol::put_back_set_aside(
                            session.browse_client.as_mut(),
                            partial,
                        ) => ok,
                    };
                    if !put_back {
                        return Ok(Cleanup::Done);
                    }
                }
                let remove_outcome = tokio::select! {
                    biased;
                    _ = shutdown.cancelled() => {
                        crate::protocol::strand_set_aside(partial, server);
                        return Ok(Cleanup::NoSession);
                    }
                    outcome = tokio::time::timeout(
                        timing.browse_remove,
                        session.browse_client.remove(partial, false),
                    ) => outcome,
                };
                let refused = match remove_outcome {
                    Ok(Ok(())) => {
                        log::debug!("staging_cleanup: removed remote .part on attempt {attempt}");
                        return Ok(Cleanup::Done);
                    }
                    Ok(Err(error)) => error,
                    Err(_) => return Err(()),
                };
                let code = CommandError::from_anyhow(&refused).code;
                if code == ErrorCode::NotFound {
                    return Ok(Cleanup::Done);
                }
                log::debug!(
                    "staging_cleanup: attempt {attempt}/{STAGING_REMOVE_ATTEMPTS} failed; code={code:?}"
                );
                if attempt == STAGING_REMOVE_ATTEMPTS {
                    log::warn!("Could not clean transfer staging file {partial}: {refused}");
                    app_log::record_event(
                        "transfer",
                        &format!("remote .part cleanup left: code={code:?}"),
                    );
                    log_staging_left(
                        session.browse_client.as_ref(),
                        partial,
                        &format!("{refused:#}"),
                    );
                    return Ok(Cleanup::Left);
                }
            }
            // A server on Windows refuses to delete a file that the stopped
            // upload's session still holds open, and that session takes a
            // moment to close after the client has gone. The pane may list
            // in between.
            tokio::select! {
                biased;
                _ = shutdown.cancelled() => {
                    crate::protocol::strand_set_aside(partial, server);
                    return Ok(Cleanup::NoSession);
                }
                _ = tokio::time::sleep(timing.remove_pause) => {}
            }
        }
        Ok(Cleanup::Done)
    }
    .await;
    if let Ok(ended) = cleaned {
        return ended;
    }
    if shutdown.is_cancelled() {
        crate::protocol::strand_set_aside(partial, server);
        return Cleanup::NoSession;
    }
    // The browsing connection is busy or no longer answering. A transfer
    // connection is free to try, now that this upload has let go of its own.
    log::warn!(
        "Timed out cleaning transfer staging file {partial}; retrying on a transfer connection"
    );
    app_log::record_event(
        "transfer",
        "remote .part cleanup: retrying on transfer connection",
    );
    let retry = async {
        let pool = sessions.pool_for(connection_id).await?;
        let path = partial.to_owned();
        let fallback_remove = timing.fallback_remove;
        let task: crate::transfer::transfer_pool::TaskFn = Box::new(move |backend| {
            Box::pin(async move {
                if !crate::protocol::put_back_set_aside(backend.as_mut(), &path).await {
                    return Ok(());
                }
                let removed =
                    match tokio::time::timeout(fallback_remove, backend.remove(&path, false)).await
                    {
                        Ok(result) => result,
                        Err(elapsed) => {
                            log_staging_left(backend.as_ref(), &path, "timed out");
                            // Cut off mid-reply, the connection must not serve again.
                            let _ = backend.disconnect().await;
                            return Err(elapsed.into());
                        }
                    };
                if let Err(error) = &removed {
                    log_staging_left(backend.as_ref(), &path, &format!("{error:#}"));
                }
                removed
            })
        });
        Some(pool.run(uuid::Uuid::new_v4().to_string(), task).await)
    };
    let fallback_outcome = tokio::select! {
        biased;
        _ = shutdown.cancelled() => {
            crate::protocol::strand_set_aside(partial, server);
            return Cleanup::NoSession;
        }
        outcome = tokio::time::timeout(timing.fallback_outer, retry) => outcome,
    };
    match fallback_outcome {
        Ok(Some(Err(error))) => {
            crate::protocol::strand_set_aside(partial, server);
            log::warn!("Could not clean transfer staging file {partial}: {error}");
            app_log::record_event(
                "transfer",
                &format!(
                    "remote .part cleanup fallback failed: code={:?}",
                    CommandError::from_anyhow(&error).code
                ),
            );
            Cleanup::Left
        }
        Err(_) => {
            crate::protocol::strand_set_aside(partial, server);
            log::warn!("Timed out cleaning transfer staging file {partial}");
            app_log::record_event("transfer", "remote .part cleanup fallback timed out");
            Cleanup::Left
        }
        Ok(None) => {
            crate::protocol::strand_set_aside(partial, server);
            log::warn!("No session to clean transfer staging file {partial}");
            Cleanup::NoSession
        }
        Ok(Some(Ok(()))) => {
            log::debug!("staging_cleanup: removed remote .part via transfer connection");
            Cleanup::Done
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::memory_backend::{Remote, sessions_with_pair};
    use std::sync::Arc;
    use std::sync::atomic::Ordering::SeqCst;

    const FAST_TIMING: CleanupTiming = CleanupTiming {
        settle_budget: Duration::from_millis(80),
        browse_lock: Duration::from_millis(30),
        browse_remove: Duration::from_millis(40),
        remove_pause: Duration::from_millis(5),
        fallback_remove: Duration::from_millis(60),
        fallback_outer: Duration::from_millis(120),
    };

    #[tokio::test]
    async fn clean_staging_retries_transient_refusal_and_treats_not_found_as_done() {
        let remote = Arc::new(Remote {
            error_on_missing_remove: true,
            ..Remote::default()
        });
        remote.held_removals.store(2, SeqCst);
        remote
            .files
            .lock()
            .unwrap()
            .insert("/dir/.part-1".into(), b"partial".to_vec());
        let (sessions, id) = sessions_with_pair(&remote, &remote).await;

        let outcome = clean_staging_with(&sessions, &id, "srv", "/dir/.part-1", FAST_TIMING).await;
        assert_eq!(outcome, Cleanup::Done);
        assert!(!remote.files.lock().unwrap().contains_key("/dir/.part-1"));
        assert!(remote.logged.lock().unwrap().is_empty());

        // Already deleted on the server -> ErrorCode::NotFound counts as Done without warning.
        let outcome =
            clean_staging_with(&sessions, &id, "srv", "/dir/.already-gone", FAST_TIMING).await;
        assert_eq!(outcome, Cleanup::Done);
        assert!(remote.logged.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn clean_staging_reports_left_and_logs_after_all_remove_attempts() {
        let remote = Arc::new(Remote::default());
        remote
            .held_removals
            .store(STAGING_REMOVE_ATTEMPTS as usize, SeqCst);
        remote
            .files
            .lock()
            .unwrap()
            .insert("/dir/.stuck.part".into(), b"partial".to_vec());
        let (sessions, id) = sessions_with_pair(&remote, &remote).await;

        let outcome =
            clean_staging_with(&sessions, &id, "srv", "/dir/.stuck.part", FAST_TIMING).await;
        assert_eq!(outcome, Cleanup::Left);
        assert!(
            remote
                .files
                .lock()
                .unwrap()
                .contains_key("/dir/.stuck.part")
        );
        assert_eq!(remote.logged.lock().unwrap().as_slice(), ["stagingLeft"]);
    }

    #[tokio::test]
    async fn clean_staging_returns_no_session_without_an_open_session() {
        let sessions = Sessions::default();
        assert_eq!(
            clean_staging_with(
                &sessions,
                "missing",
                "srv",
                "/dir/.orphan.part",
                FAST_TIMING
            )
            .await,
            Cleanup::NoSession
        );
    }

    #[tokio::test]
    async fn clean_staging_falls_back_to_transfer_pool_when_browse_stalls_or_is_busy() {
        // Browse remove hangs -> transfer pool connection removes the file.
        let stalled_browse = Arc::new(Remote {
            stall_cleanup: true,
            ..Remote::default()
        });
        let healthy_transfer = Arc::new(Remote::default());
        healthy_transfer
            .files
            .lock()
            .unwrap()
            .insert("/dir/.stalled.part".into(), b"partial".to_vec());
        let (sessions, id) = sessions_with_pair(&stalled_browse, &healthy_transfer).await;

        let outcome =
            clean_staging_with(&sessions, &id, "srv", "/dir/.stalled.part", FAST_TIMING).await;
        assert_eq!(outcome, Cleanup::Done);
        assert!(
            !healthy_transfer
                .files
                .lock()
                .unwrap()
                .contains_key("/dir/.stalled.part")
        );

        // Browse slot lock held -> transfer pool connection removes the file.
        healthy_transfer
            .files
            .lock()
            .unwrap()
            .insert("/dir/.busy.part".into(), b"partial".to_vec());
        let slot = sessions.lookup_slot(&id);
        let _busy_guard = slot.lock().await;
        let outcome =
            clean_staging_with(&sessions, &id, "srv", "/dir/.busy.part", FAST_TIMING).await;
        drop(_busy_guard);
        assert_eq!(outcome, Cleanup::Done);
        assert!(
            !healthy_transfer
                .files
                .lock()
                .unwrap()
                .contains_key("/dir/.busy.part")
        );

        // Fallback refusal logs stagingLeft and returns Cleanup::Left.
        healthy_transfer.held_removals.store(1, SeqCst);
        healthy_transfer
            .files
            .lock()
            .unwrap()
            .insert("/dir/.fallback-refused.part".into(), b"partial".to_vec());
        let outcome = clean_staging_with(
            &sessions,
            &id,
            "srv",
            "/dir/.fallback-refused.part",
            FAST_TIMING,
        )
        .await;
        assert_eq!(outcome, Cleanup::Left);
        assert_eq!(
            healthy_transfer.logged.lock().unwrap().as_slice(),
            ["stagingLeft"]
        );

        // When the fallback transfer connection also stalls, fallback times out, logs stagingLeft,
        // disconnects the wedged connection, and returns Cleanup::Left.
        let both_stalled = Arc::new(Remote {
            stall_cleanup: true,
            ..Remote::default()
        });
        let (stalled_sessions, stalled_id) = sessions_with_pair(&both_stalled, &both_stalled).await;
        let outcome = clean_staging_with(
            &stalled_sessions,
            &stalled_id,
            "srv",
            "/dir/.fallback-hang.part",
            FAST_TIMING,
        )
        .await;
        assert_eq!(outcome, Cleanup::Left);
        assert_eq!(
            both_stalled.logged.lock().unwrap().as_slice(),
            ["stagingLeft"]
        );
    }

    #[tokio::test]
    async fn cleanup_remote_partial_settles_at_budget_when_server_hangs() {
        assert_eq!(DEFAULT_TIMING.settle_budget, SETTLE_BUDGET);
        let stalled = Arc::new(Remote {
            stall_cleanup: true,
            ..Remote::default()
        });
        let (sessions, id) = sessions_with_pair(&stalled, &stalled).await;
        let start = std::time::Instant::now();
        let outcome =
            cleanup_remote_partial_with(&sessions, &id, "srv", "/dir/.hang.part", FAST_TIMING)
                .await;
        let elapsed = start.elapsed();
        assert_eq!(outcome, Cleanup::Done);
        assert!(
            elapsed >= FAST_TIMING.settle_budget,
            "settled before budget: {elapsed:?}"
        );
        assert!(
            elapsed < FAST_TIMING.fallback_outer + Duration::from_secs(2),
            "waited past settle budget: {elapsed:?}"
        );
    }
}
