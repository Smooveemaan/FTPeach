use crate::protocol::{ProtocolBackend, SshSessionHandle};
use crate::transfer::transfer_pool::TransferPool;
use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;

pub struct Session {
    pub browse_client: Box<dyn ProtocolBackend + Send>,
    /// The server this session is connected to, as
    /// [`crate::protocol::config::ConnectionConfig::server`] names it.
    pub server: String,
    /// The same server as an address without the account, which is what a
    /// downloaded file's Mark of the Web may record.
    pub origin_base: String,
    pub transfer_pool: TransferPool,
    pub browse_timeout_ms: u64,
    /// Configuration kept so `browse_client` can silently reconnect on the next
    /// browse action if the server dropped the idle control connection.
    pub browse_config: Option<crate::protocol::config::ConnectionConfig>,
}

impl Session {
    /// Reconnects `browse_client` when it was dropped (for example by keepalive
    /// NOOP or a broken control socket) while the session itself is still alive.
    /// Returns `Ok(true)` if a reconnect was performed.
    pub async fn ensure_browse_connected(&mut self) -> crate::protocol::BackendResult<bool> {
        if self.browse_client.is_connected() {
            return Ok(false);
        }
        self.reconnect_browse().await
    }

    /// Reconnects `browse_client` unconditionally using the stored config.
    pub async fn reconnect_browse(&mut self) -> crate::protocol::BackendResult<bool> {
        let Some(config) = self.browse_config.as_ref() else {
            return Ok(false);
        };
        self.browse_client.log_event(
            "browseReconnecting",
            serde_json::json!({}),
            crate::protocol::LogKind::Status,
        );
        self.browse_client.connect(config).await?;
        self.browse_client.log_event(
            "browseReconnected",
            serde_json::json!({}),
            crate::protocol::LogKind::Status,
        );
        crate::transfer::upload_staging::put_back_stranded(
            self.browse_client.as_mut(),
            &self.server,
        )
        .await;
        Ok(true)
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.transfer_pool.cancel_all();
    }
}

pub type SessionSlot = Arc<AsyncMutex<Option<Session>>>;

/// A lookup releases a formerly occupied/connecting slot on every exit path.
pub struct SessionLookup {
    slot: SessionSlot,
    sessions: Sessions,
    id: String,
}
impl std::ops::Deref for SessionLookup {
    type Target = SessionSlot;
    fn deref(&self) -> &Self::Target {
        &self.slot
    }
}
impl Drop for SessionLookup {
    fn drop(&mut self) {
        self.sessions.remove_if_empty(&self.id, &self.slot);
    }
}

static NEXT_SESSIONS_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[derive(Clone, Debug)]
pub struct SessionMeta {
    pub server: String,
    pub origin_base: String,
    pub browse_timeout_ms: u64,
}

#[derive(Clone)]
pub struct Sessions {
    id: u64,
    inner: Arc<StdMutex<HashMap<String, SessionSlot>>>,
    pools: Arc<StdMutex<HashMap<String, TransferPool>>>,
    metadata: Arc<StdMutex<HashMap<String, SessionMeta>>>,
    ssh_handles: Arc<StdMutex<HashMap<String, Arc<dyn SshSessionHandle>>>>,
    recursive_slots: Arc<tokio::sync::Semaphore>,
    shutdown_token: CancellationToken,
}

impl Default for Sessions {
    fn default() -> Self {
        Self {
            id: NEXT_SESSIONS_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            inner: Default::default(),
            pools: Default::default(),
            metadata: Default::default(),
            ssh_handles: Default::default(),
            recursive_slots: Arc::new(tokio::sync::Semaphore::new(2)),
            shutdown_token: CancellationToken::new(),
        }
    }
}

impl Sessions {
    pub fn remove(&self, connection_id: &str) -> Option<SessionSlot> {
        let mut map = self.inner.lock().unwrap();
        let slot = map.remove(connection_id);
        let pool = self.pools.lock().unwrap().remove(connection_id);
        self.metadata.lock().unwrap().remove(connection_id);
        self.ssh_handles.lock().unwrap().remove(connection_id);
        drop(map);
        if let Some(pool) = pool {
            pool.cancel_all();
        }
        slot
    }

    /// Keep cancellation reachable even while a browse operation holds the slot.
    /// Signals application shutdown synchronously before any teardown awaits
    /// `slot.lock()`: wakes shutdown-aware browse/scan waits and cancels every
    /// registered transfer pool.
    pub fn begin_shutdown(&self) {
        self.shutdown_token.cancel();
        let pools: Vec<TransferPool> = self.pools.lock().unwrap().values().cloned().collect();
        for pool in pools {
            pool.cancel_all();
        }
    }

    pub fn is_shutting_down(&self) -> bool {
        self.shutdown_token.is_cancelled()
    }

    pub fn shutdown_token(&self) -> CancellationToken {
        self.shutdown_token.clone()
    }

    pub fn register_pool(
        &self,
        connection_id: &str,
        slot: &SessionSlot,
        pool: TransferPool,
    ) -> bool {
        let map = self.inner.lock().unwrap();
        if self.is_shutting_down()
            || !map
                .get(connection_id)
                .is_some_and(|current| Arc::ptr_eq(current, slot))
        {
            return false;
        }
        self.pools
            .lock()
            .unwrap()
            .insert(connection_id.to_owned(), pool);
        true
    }

    /// Keep immutable session metadata reachable without waiting on a busy
    /// browse operation holding the slot lock.
    pub fn register_metadata(
        &self,
        connection_id: &str,
        slot: &SessionSlot,
        meta: SessionMeta,
    ) -> bool {
        let map = self.inner.lock().unwrap();
        if self.is_shutting_down()
            || !map
                .get(connection_id)
                .is_some_and(|current| Arc::ptr_eq(current, slot))
        {
            return false;
        }
        self.metadata
            .lock()
            .unwrap()
            .insert(connection_id.to_owned(), meta);
        true
    }

    /// Keep the SSH session handle reachable for opening terminal channels
    /// without waiting on a busy browse operation holding the slot lock.
    pub fn register_ssh_handle(
        &self,
        connection_id: &str,
        slot: &SessionSlot,
        handle: Arc<dyn SshSessionHandle>,
    ) -> bool {
        let map = self.inner.lock().unwrap();
        if !map
            .get(connection_id)
            .is_some_and(|current| Arc::ptr_eq(current, slot))
        {
            return false;
        }
        self.ssh_handles
            .lock()
            .unwrap()
            .insert(connection_id.to_owned(), handle);
        true
    }

    pub fn ssh_handle_for(&self, connection_id: &str) -> Option<Arc<dyn SshSessionHandle>> {
        self.ssh_handles.lock().unwrap().get(connection_id).cloned()
    }

    pub(crate) fn id(&self) -> u64 {
        self.id
    }

    /// Limits how many recursive folder transfers scan and walk at once.
    pub(crate) fn recursive_slots(&self) -> &tokio::sync::Semaphore {
        &self.recursive_slots
    }
    pub fn get_existing(&self, connection_id: &str) -> Option<SessionSlot> {
        self.inner.lock().unwrap().get(connection_id).cloned()
    }

    /// Missing reads use a detached empty slot; they never register a session.
    pub fn lookup_slot(&self, connection_id: &str) -> SessionLookup {
        SessionLookup {
            slot: self.get_existing(connection_id).unwrap_or_default(),
            sessions: self.clone(),
            id: connection_id.to_owned(),
        }
    }

    /// How many connection slots exist, live or merely reserved.
    ///
    /// The renderer mints connection ids, so nothing but this stops it from
    /// asking for a slot per id until the map is the size of its imagination.
    pub fn slot_count(&self) -> usize {
        self.inner.lock().unwrap().len()
    }

    /// Whether `connection_id` already has a slot. A reconnect on an id the
    /// map knows costs nothing new, so it is admitted even at the cap.
    pub fn has_slot(&self, connection_id: &str) -> bool {
        self.inner.lock().unwrap().contains_key(connection_id)
    }

    pub fn slot_for(&self, connection_id: &str) -> SessionSlot {
        let mut map = self.inner.lock().unwrap();
        map.entry(connection_id.to_string())
            .or_insert_with(|| Arc::new(AsyncMutex::new(None)))
            .clone()
    }

    pub fn get_or_create(&self, connection_id: &str) -> SessionLookup {
        SessionLookup {
            slot: self.slot_for(connection_id),
            sessions: self.clone(),
            id: connection_id.to_owned(),
        }
    }

    /// The transfer pool of a live session, or `None` if there is none.
    /// A lookup on the slot map, so it lives with the map rather than inside
    /// whichever Tauri command needed it first.
    pub async fn pool_for(&self, connection_id: &str) -> Option<TransferPool> {
        if let Some(pool) = self.pools.lock().unwrap().get(connection_id).cloned() {
            return Some(pool);
        }
        let slot = self.lookup_slot(connection_id);
        let guard = slot.lock().await;
        guard.as_ref().map(|session| session.transfer_pool.clone())
    }

    /// The address a live session downloads from, without its account.
    /// Empty when there is no session, which marks nothing rather than
    /// guessing an origin.
    pub async fn origin_base_for(&self, connection_id: &str) -> String {
        if let Some(meta) = self.metadata.lock().unwrap().get(connection_id) {
            return meta.origin_base.clone();
        }
        let slot = self.lookup_slot(connection_id);
        let guard = slot.lock().await;
        guard
            .as_ref()
            .map(|session| session.origin_base.clone())
            .unwrap_or_default()
    }

    /// The server a live session is connected to. With no session there is
    /// nothing to tell its server by, so the connection stands in for it.
    pub async fn server_for(&self, connection_id: &str) -> String {
        if let Some(meta) = self.metadata.lock().unwrap().get(connection_id) {
            return meta.server.clone();
        }
        let slot = self.lookup_slot(connection_id);
        let guard = slot.lock().await;
        guard.as_ref().map_or_else(
            || connection_id.to_owned(),
            |session| session.server.clone(),
        )
    }

    /// Browse/listing timeout for a live session, without locking `browse_client`
    /// when metadata is registered.
    pub async fn browse_timeout_ms_for(&self, connection_id: &str) -> u64 {
        if let Some(meta) = self.metadata.lock().unwrap().get(connection_id) {
            return meta.browse_timeout_ms;
        }
        let slot = self.lookup_slot(connection_id);
        let guard = slot.lock().await;
        guard
            .as_ref()
            .map(|session| session.browse_timeout_ms)
            .unwrap_or(0)
    }

    /// Snapshot of every slot currently known, with the connection it belongs
    /// to — used only for cross-session sweeps (e.g. app shutdown), never for a
    /// single connectionId's operation (that always goes through `slot_for` +
    /// lock).
    pub fn all_slots(&self) -> Vec<(String, SessionSlot)> {
        self.inner
            .lock()
            .unwrap()
            .iter()
            .map(|(id, slot)| (id.clone(), slot.clone()))
            .collect()
    }

    /// Removes an empty slot once the operation that owned it has released
    /// the async lock. Pointer identity and the strong count prevent an old
    /// teardown from deleting a replacement slot or one still used elsewhere.
    pub fn remove_if_empty(&self, connection_id: &str, slot: &SessionSlot) -> bool {
        let mut map = self.inner.lock().unwrap();
        let can_remove = map.get(connection_id).is_some_and(|current| {
            Arc::ptr_eq(current, slot)
                && Arc::strong_count(current) == 2
                && current.try_lock().is_ok_and(|guard| guard.is_none())
        });
        if can_remove {
            map.remove(connection_id);
            self.pools.lock().unwrap().remove(connection_id);
            self.metadata.lock().unwrap().remove(connection_id);
            self.ssh_handles.lock().unwrap().remove(connection_id);
        }
        can_remove
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn missing_lookups_do_not_allocate_slots() {
        let sessions = Sessions::default();
        for index in 0..10_000 {
            let id = index.to_string();
            assert!(sessions.pool_for(&id).await.is_none());
            assert_eq!(sessions.server_for(&id).await, id);
        }
        assert!(sessions.all_slots().is_empty());
    }

    #[tokio::test]
    async fn failed_creation_and_concurrent_empty_reads_release_registry() {
        let sessions = Sessions::default();
        for index in 0..10_000 {
            let id = index.to_string();
            let creating = sessions.get_or_create(&id);
            let reading = sessions.lookup_slot(&id);
            drop(creating);
            assert!(reading.lock().await.is_none());
            drop(reading);
        }
        assert!(sessions.all_slots().is_empty());
    }

    #[test]
    fn empty_slots_are_removed_only_after_other_users_release_them() {
        let sessions = Sessions::default();
        let slot = sessions.slot_for("connection");
        let concurrent_user = slot.clone();

        assert!(!sessions.remove_if_empty("connection", &slot));
        drop(concurrent_user);
        assert!(sessions.remove_if_empty("connection", &slot));
        assert!(sessions.all_slots().is_empty());
    }

    #[tokio::test]
    async fn disconnect_cancels_pool_without_waiting_for_browse_lock() {
        let sessions = Sessions::default();
        let slot = sessions.get_or_create("busy");
        let pool = TransferPool::new(
            Arc::new(|| Box::pin(async { Err(anyhow::anyhow!("factory must not run")) })),
            crate::transfer::transfer_pool::PoolSize::Fixed(1),
        );
        assert!(sessions.register_pool("busy", &slot, pool.clone()));
        let guard = slot.lock().await;
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_millis(100),
                sessions.pool_for("busy")
            )
            .await
            .unwrap()
            .is_some()
        );
        sessions.remove("busy");
        assert!(sessions.all_slots().is_empty());
        assert!(sessions.pools.lock().unwrap().is_empty());
        let error = tokio::time::timeout(
            std::time::Duration::from_millis(100),
            pool.run("late".into(), Box::new(|_| Box::pin(async { Ok(()) }))),
        )
        .await
        .unwrap()
        .unwrap_err();
        assert!(error.to_string().contains("closed"));
        assert!(!sessions.register_pool("busy", &slot, pool));
        drop(guard);
    }

    #[tokio::test]
    async fn occupied_slots_are_not_removed() {
        let sessions = Sessions::default();
        let slot = sessions.slot_for("connection");
        let guard = slot.lock().await;

        assert!(!sessions.remove_if_empty("connection", &slot));
        drop(guard);
        assert!(sessions.remove_if_empty("connection", &slot));
    }

    #[tokio::test]
    async fn registered_metadata_reads_without_waiting_for_browse_lock() {
        let sessions = Sessions::default();
        let slot = sessions.get_or_create("meta");
        assert!(sessions.register_metadata(
            "meta",
            &slot,
            SessionMeta {
                server: "sftp://alice@example.test:22".into(),
                origin_base: "sftp://example.test:22".into(),
                browse_timeout_ms: 12_345,
            },
        ));
        let _guard = slot.lock().await;
        let timeout = std::time::Duration::from_millis(100);
        assert_eq!(
            tokio::time::timeout(timeout, sessions.server_for("meta"))
                .await
                .unwrap(),
            "sftp://alice@example.test:22"
        );
        assert_eq!(
            tokio::time::timeout(timeout, sessions.origin_base_for("meta"))
                .await
                .unwrap(),
            "sftp://example.test:22"
        );
        assert_eq!(
            tokio::time::timeout(timeout, sessions.browse_timeout_ms_for("meta"))
                .await
                .unwrap(),
            12_345
        );
    }
}

struct StagingRelease<'a>(&'a str);
impl Drop for StagingRelease<'_> {
    fn drop(&mut self) {
        crate::transfer::upload_staging::retain_for_connection(self.0);
    }
}

/// How long closing a session may take while the application keeps running.
pub const TEARDOWN_DEADLINE: std::time::Duration = std::time::Duration::from_secs(5);

/// Cancels the transfers, waits for their tasks to settle, then closes the
/// browsing connection. With a `deadline` the wait is cut short at that point
/// and whatever staging remains is retained. Shutdown passes `None`: its
/// coordinator owns the hard timeout, so an uncooperative backend still
/// cannot block exit.
pub async fn teardown_session(
    slot: &mut Option<Session>,
    connection_id: &str,
    deadline: Option<std::time::Duration>,
) {
    if let Some(mut session) = slot.take() {
        let _staging = StagingRelease(connection_id);
        let closing = async {
            session.transfer_pool.destroy().await;
            session.transfer_pool.wait_until_idle().await;
            discard_paused_staging(&mut session, connection_id).await;
            let _ = session.browse_client.disconnect().await;
        };
        match deadline {
            None => closing.await,
            Some(deadline) => {
                if tokio::time::timeout(deadline, closing).await.is_err() {
                    log::warn!(
                        "Session {connection_id} teardown deadline exceeded; remaining staging retained"
                    );
                }
            }
        }
    }
}

const SHUTDOWN_POOL_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(300);
const SHUTDOWN_DISCONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(400);

/// Shutdown counterpart to [`teardown_session`]: cancels the pool without
/// waiting 5 s on hung workers, gives any active `SET_ASIDE` replacement its
/// priority budget (with fallback to `stranded-replacements.json`), and caps
/// plain staging removals and `browse_client.disconnect()` to short timeouts.
pub async fn teardown_session_for_shutdown(slot: &mut Option<Session>, connection_id: &str) {
    if let Some(mut session) = slot.take() {
        let _staging = StagingRelease(connection_id);
        session.transfer_pool.cancel_all();
        let _ = tokio::time::timeout(
            SHUTDOWN_POOL_IDLE_TIMEOUT,
            session.transfer_pool.wait_until_idle(),
        )
        .await;
        crate::transfer::upload_staging::discard_for_connection_for_shutdown(
            session.browse_client.as_mut(),
            connection_id,
        )
        .await;
        let _ = tokio::time::timeout(
            SHUTDOWN_DISCONNECT_TIMEOUT,
            session.browse_client.disconnect(),
        )
        .await;
    }
}

/// Closes a session that has just left a request unanswered for `timeout_ms`.
/// It gets no longer to close than it was given to answer, so a short timeout
/// is not followed by the whole teardown deadline before the user hears of it.
#[cfg(test)]
pub async fn teardown_unresponsive(
    slot: &mut Option<Session>,
    connection_id: &str,
    timeout_ms: u64,
) {
    let deadline = TEARDOWN_DEADLINE.min(std::time::Duration::from_millis(timeout_ms));
    teardown_session(slot, connection_id, Some(deadline)).await;
}

/// A paused upload leaves a staging file on the server for its next attempt.
/// Once the session goes, that attempt can never come, so the file has to go
/// with it — and only while the connection can still reach it.
async fn discard_paused_staging(session: &mut Session, connection_id: &str) {
    crate::transfer::upload_staging::discard_for_connection(
        session.browse_client.as_mut(),
        connection_id,
    )
    .await;
}

#[derive(Default)]
struct ConnectingState {
    tokens: HashMap<String, CancellationToken>,
    closed: bool,
}

#[derive(Clone, Default)]
pub struct ConnectingClients {
    inner: Arc<StdMutex<ConnectingState>>,
}

impl ConnectingClients {
    pub fn count(&self) -> usize {
        self.inner.lock().unwrap().tokens.len()
    }

    pub fn start(&self, connection_id: &str) -> CancellationToken {
        let token = CancellationToken::new();
        let mut state = self.inner.lock().unwrap();
        if state.closed {
            token.cancel();
            return token;
        }
        state
            .tokens
            .insert(connection_id.to_string(), token.clone());
        token
    }

    pub fn finish(&self, connection_id: &str) {
        self.inner.lock().unwrap().tokens.remove(connection_id);
    }

    pub fn cancel(&self, connection_id: &str) -> bool {
        match self.inner.lock().unwrap().tokens.remove(connection_id) {
            Some(token) => {
                token.cancel();
                true
            }
            None => false,
        }
    }

    pub fn cancel_all(&self) {
        let tokens: Vec<CancellationToken> = {
            let mut state = self.inner.lock().unwrap();
            state.closed = true;
            state.tokens.drain().map(|(_, t)| t).collect()
        };
        for token in tokens {
            token.cancel();
        }
    }
}

#[cfg(test)]
mod budget_tests {
    use super::*;

    /// Connection ids come from the renderer, so the map's size is its
    /// choice unless something counts them.
    #[test]
    fn slots_are_counted_and_a_known_id_is_recognized() {
        let sessions = Sessions::default();
        assert_eq!(sessions.slot_count(), 0);
        assert!(!sessions.has_slot("a"));
        let _slot = sessions.slot_for("a");
        assert_eq!(sessions.slot_count(), 1);
        assert!(sessions.has_slot("a"));
        // A reconnect on the same id costs no new slot.
        let _again = sessions.slot_for("a");
        assert_eq!(sessions.slot_count(), 1);
        let _other = sessions.slot_for("b");
        assert_eq!(sessions.slot_count(), 2);
    }

    #[tokio::test]
    async fn reconnect_browse_emits_reconnecting_and_reconnected_log_events() {
        use crate::application::memory_backend::{MemoryBackend, Remote};
        use crate::transfer::transfer_pool::{PoolSize, TransferPool};
        use std::sync::atomic::Ordering::SeqCst;

        let remote = Arc::new(Remote::default());
        remote.disconnected.store(true, SeqCst);
        let map = serde_json::json!({
            "protocol": "ftp",
            "host": "127.0.0.1",
            "port": 21,
            "user": "u",
            "password": "p",
        })
        .as_object()
        .unwrap()
        .clone();
        let config = crate::protocol::config::ConnectionConfig::for_test(&map).unwrap();
        let pool = TransferPool::new(
            Arc::new(|| Box::pin(async { Err(anyhow::anyhow!("unused")) })),
            PoolSize::Fixed(1),
        );
        let mut session = Session {
            browse_client: Box::new(MemoryBackend::over_server(
                remote.clone(),
                "ftp://u@127.0.0.1:21",
            )),
            server: "ftp://u@127.0.0.1:21".into(),
            origin_base: "ftp://127.0.0.1:21".into(),
            transfer_pool: pool,
            browse_timeout_ms: 5_000,
            browse_config: Some(config),
        };
        assert!(session.ensure_browse_connected().await.unwrap());
        assert_eq!(
            *remote.logged.lock().unwrap(),
            vec![
                "browseReconnecting".to_string(),
                "browseReconnected".to_string(),
            ]
        );
    }
}
