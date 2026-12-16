//! One-shot startup prefetcher that reads `tabs.json`, `sites.json`, and the
//! initial local pane directory listing in parallel while WebView2 initializes.
//!
//! Every slot is consume-once, expires after [`PREFETCH_TTL`], is cleared when
//! the main window is revealed, and is invalidated on any write/FS mutation so
//! stale data can never leak past startup. Directory prefetching enforces the
//! same `ApprovedLocalPaths::preflight` and `validate_read_source` checks as
//! `fs_list`, so unapproved UNC/SMB paths and symlinks/reparse points are never
//! touched in the background.

use crate::local_fs::filesystem_safety::validate_read_source;
use crate::local_fs::fs_listing::{self, FsEntry};
use crate::local_fs::local_open::ApprovedLocalPaths;
use crate::local_fs::roots;
use crate::store::{JsonMap, Store};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

const PREFETCH_TTL: Duration = Duration::from_secs(5);

struct PrefetchedListing {
    target: PathBuf,
    entries: Vec<FsEntry>,
    remaining_uses: u8,
}

enum SlotState<T> {
    Empty,
    Pending {
        notify: Arc<Notify>,
        cancel: CancellationToken,
    },
    Ready {
        value: T,
        fetched_at: Instant,
    },
}

struct SlotInner<T> {
    state: SlotState<T>,
    invalidated: bool,
}

impl<T> Default for SlotInner<T> {
    fn default() -> Self {
        Self {
            state: SlotState::Empty,
            invalidated: false,
        }
    }
}

struct Slot<T> {
    inner: Mutex<SlotInner<T>>,
    ttl: Duration,
}

impl<T> Default for Slot<T> {
    fn default() -> Self {
        Self::with_ttl(PREFETCH_TTL)
    }
}

impl<T> Slot<T> {
    fn with_ttl(ttl: Duration) -> Self {
        Self {
            inner: Mutex::new(SlotInner::default()),
            ttl,
        }
    }

    fn begin(&self) -> Option<CancellationToken> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.invalidated {
            return None;
        }
        let cancel = CancellationToken::new();
        inner.state = SlotState::Pending {
            notify: Arc::new(Notify::new()),
            cancel: cancel.clone(),
        };
        Some(cancel)
    }

    fn finish(&self, value: Option<T>) {
        let notify = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let prev = std::mem::replace(&mut inner.state, SlotState::Empty);
            match prev {
                SlotState::Pending { notify, cancel } => {
                    if !inner.invalidated
                        && !cancel.is_cancelled()
                        && let Some(value) = value
                    {
                        inner.state = SlotState::Ready {
                            value,
                            fetched_at: Instant::now(),
                        };
                    }
                    Some(notify)
                }
                other => {
                    inner.state = other;
                    None
                }
            }
        };
        if let Some(notify) = notify {
            notify.notify_waiters();
        }
    }

    fn invalidate(&self) {
        let pending = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.invalidated = true;
            match std::mem::replace(&mut inner.state, SlotState::Empty) {
                SlotState::Pending { notify, cancel } => Some((notify, cancel)),
                _ => None,
            }
        };
        if let Some((notify, cancel)) = pending {
            cancel.cancel();
            notify.notify_waiters();
        }
    }

    async fn take(&self) -> Option<T> {
        self.take_with(None, |value| (Some(value), None)).await
    }

    async fn take_with<R, F>(&self, cancel: Option<&CancellationToken>, mut extract: F) -> Option<R>
    where
        F: FnMut(T) -> (Option<R>, Option<T>),
    {
        loop {
            let notify = {
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                match std::mem::replace(&mut inner.state, SlotState::Empty) {
                    SlotState::Empty => return None,
                    SlotState::Ready { value, fetched_at } => {
                        if fetched_at.elapsed() > self.ttl {
                            return None;
                        }
                        let (result, remaining) = extract(value);
                        if let Some(remaining) = remaining {
                            inner.state = SlotState::Ready {
                                value: remaining,
                                fetched_at,
                            };
                        }
                        return result;
                    }
                    SlotState::Pending {
                        notify,
                        cancel: slot_cancel,
                    } => {
                        let waiter = Arc::clone(&notify);
                        inner.state = SlotState::Pending {
                            notify,
                            cancel: slot_cancel,
                        };
                        waiter
                    }
                }
            };
            let notified = notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            // Re-check after enabling so a `finish()` that raced between
            // releasing the lock and `enable()` is never missed.
            {
                let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if !matches!(inner.state, SlotState::Pending { .. }) {
                    continue;
                }
            }
            if let Some(token) = cancel {
                tokio::select! {
                    biased;
                    _ = token.cancelled() => return None,
                    _ = notified => {}
                }
            } else {
                notified.await;
            }
        }
    }
}

/// Coordinates one-shot startup prefetching across `tabs_get`, `sites_list`,
/// and the initial `fs_list` call(s).
#[derive(Clone, Default)]
pub struct StartupPrefetch {
    tabs: Arc<Slot<Value>>,
    sites: Arc<Slot<Vec<JsonMap>>>,
    listings: Arc<Slot<Vec<PrefetchedListing>>>,
}

impl StartupPrefetch {
    #[cfg(test)]
    fn with_ttl(ttl: Duration) -> Self {
        Self {
            tabs: Arc::new(Slot::with_ttl(ttl)),
            sites: Arc::new(Slot::with_ttl(ttl)),
            listings: Arc::new(Slot::with_ttl(ttl)),
        }
    }

    /// Spawns background reads for `tabs.json`, `sites.json`, and the initial
    /// visible local pane path(s) so they complete while WebView2 starts up.
    pub(crate) fn start(
        &self,
        store: Store,
        approved_paths: ApprovedLocalPaths,
        loaded_settings: JsonMap,
    ) {
        let Some(sites_cancel) = self.sites.begin() else {
            return;
        };
        let sites_slot = Arc::clone(&self.sites);
        let sites_store = store.clone();
        tauri::async_runtime::spawn(async move {
            if sites_cancel.is_cancelled() {
                sites_slot.finish(None);
                return;
            }
            let result = sites_store.list_sites().await.ok();
            sites_slot.finish(result);
        });

        let tabs_cancel = self.tabs.begin();
        let listings_cancel = self.listings.begin();
        let tabs_slot = Arc::clone(&self.tabs);
        let listings_slot = Arc::clone(&self.listings);
        tauri::async_runtime::spawn(async move {
            let tabs = if let Some(cancel) = tabs_cancel {
                if cancel.is_cancelled() {
                    tabs_slot.finish(None);
                    None
                } else {
                    let value = store.get_tabs().await;
                    tabs_slot.finish(Some(value.clone()));
                    Some(value)
                }
            } else {
                None
            };

            let Some(listing_cancel) = listings_cancel else {
                return;
            };
            if listing_cancel.is_cancelled() {
                listings_slot.finish(None);
                return;
            }
            let targets =
                resolve_initial_local_paths(&loaded_settings, tabs.as_ref(), roots::home());
            if targets.is_empty() {
                listings_slot.finish(None);
                return;
            }
            // Deduplicate identical pane paths so two panes viewing the same
            // folder only hit the filesystem once.
            let mut counted: Vec<(PathBuf, u8)> = Vec::with_capacity(targets.len());
            for target in targets {
                if let Some((_, uses)) = counted.iter_mut().find(|(path, _)| *path == target) {
                    *uses = uses.saturating_add(1);
                } else {
                    counted.push((target, 1));
                }
            }
            let mut items = Vec::with_capacity(counted.len());
            for (target, remaining_uses) in counted {
                if listing_cancel.is_cancelled() {
                    listings_slot.finish(None);
                    return;
                }
                if approved_paths.preflight(&target).is_err() {
                    continue;
                }
                if validate_read_source(&target).await.is_err() {
                    continue;
                }
                if let Ok(entries) = fs_listing::list_directory(&target, &listing_cancel).await {
                    items.push(PrefetchedListing {
                        target,
                        entries,
                        remaining_uses,
                    });
                }
            }
            listings_slot.finish((!items.is_empty()).then_some(items));
        });
    }

    pub(crate) async fn take_tabs(&self) -> Option<Value> {
        self.tabs.take().await
    }

    pub(crate) async fn take_sites(&self) -> Option<Vec<JsonMap>> {
        self.sites.take().await
    }

    pub(crate) async fn take_listing(
        &self,
        target: &Path,
        cancel: &CancellationToken,
    ) -> Option<Vec<FsEntry>> {
        self.listings
            .take_with(Some(cancel), |mut items| {
                if let Some(pos) = items.iter().position(|item| item.target == target) {
                    let entries = if items[pos].remaining_uses > 1 {
                        items[pos].remaining_uses -= 1;
                        items[pos].entries.clone()
                    } else {
                        items.remove(pos).entries
                    };
                    let remaining = (!items.is_empty()).then_some(items);
                    (Some(entries), remaining)
                } else {
                    (None, Some(items))
                }
            })
            .await
    }

    pub(crate) fn invalidate_tabs(&self) {
        self.tabs.invalidate();
    }

    pub(crate) fn invalidate_sites(&self) {
        self.sites.invalidate();
    }

    pub(crate) fn invalidate_listings(&self) {
        self.listings.invalidate();
    }

    pub(crate) fn invalidate_all(&self) {
        self.tabs.invalidate();
        self.sites.invalidate();
        self.listings.invalidate();
    }
}

/// Resolves the local directory path(s) the active startup tab will list first,
/// mirroring `usePaneSessionPersistence.ts`.
fn resolve_initial_local_paths(
    settings: &JsonMap,
    persisted_tabs: Option<&Value>,
    home: Option<PathBuf>,
) -> Vec<PathBuf> {
    let show_a = settings
        .get("showLocalPane")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let show_b = settings
        .get("showRemotePane")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let save_session = settings
        .get("saveSessionOnExit")
        .and_then(Value::as_bool)
        .unwrap_or(true);

    let default_local = settings
        .get("defaultLocalPath")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .or_else(|| home.clone());

    let default_paths = || {
        if show_a {
            default_local.clone().into_iter().collect()
        } else {
            Vec::new()
        }
    };

    if !save_session {
        return default_paths();
    }

    let Some(tabs_array) = persisted_tabs
        .and_then(|v| v.get("tabs"))
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
    else {
        return default_paths();
    };

    let active_id = persisted_tabs
        .and_then(|v| v.get("activeTabId"))
        .and_then(Value::as_str);
    let active_tab = active_id
        .and_then(|id| {
            tabs_array
                .iter()
                .find(|tab| tab.get("id").and_then(Value::as_str) == Some(id))
        })
        .unwrap_or(&tabs_array[0]);

    let Some(panes) = active_tab.get("panes").and_then(Value::as_object) else {
        return default_paths();
    };

    let mut targets = Vec::new();
    for (pane_id, visible) in [("a", show_a), ("b", show_b)] {
        if !visible {
            continue;
        }
        let Some(pane) = panes.get(pane_id).and_then(Value::as_object) else {
            continue;
        };
        if pane.get("kind").and_then(Value::as_str) != Some("local") {
            continue;
        }
        let path = pane
            .get("path")
            .and_then(Value::as_str)
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
            .or_else(|| default_local.clone());
        if let Some(target) = path {
            targets.push(target);
        }
    }
    targets
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("ftpeach-prefetch-{label}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolve_initial_local_paths_follows_active_tab_and_visibility() {
        let home = Some(PathBuf::from("C:\\Users\\demo"));
        let tabs = serde_json::json!({
            "activeTabId": "t2",
            "tabs": [
                {
                    "id": "t1",
                    "panes": {
                        "a": { "kind": "local", "path": "C:\\First" },
                        "b": { "kind": "remote", "path": "/" }
                    }
                },
                {
                    "id": "t2",
                    "panes": {
                        "a": { "kind": "local", "path": "C:\\SecondA" },
                        "b": { "kind": "local", "path": "C:\\SecondB" }
                    }
                }
            ]
        });

        let both = resolve_initial_local_paths(&JsonMap::new(), Some(&tabs), home.clone());
        assert_eq!(
            both,
            vec![PathBuf::from("C:\\SecondA"), PathBuf::from("C:\\SecondB")]
        );

        let only_b = resolve_initial_local_paths(
            &JsonMap::from_iter([("showLocalPane".into(), Value::Bool(false))]),
            Some(&tabs),
            home.clone(),
        );
        assert_eq!(only_b, vec![PathBuf::from("C:\\SecondB")]);

        let no_session = resolve_initial_local_paths(
            &JsonMap::from_iter([("saveSessionOnExit".into(), Value::Bool(false))]),
            Some(&tabs),
            home.clone(),
        );
        assert_eq!(no_session, vec![PathBuf::from("C:\\Users\\demo")]);

        let custom_default = resolve_initial_local_paths(
            &JsonMap::from_iter([
                ("saveSessionOnExit".into(), Value::Bool(false)),
                (
                    "defaultLocalPath".into(),
                    Value::String("D:\\Projects".into()),
                ),
            ]),
            Some(&tabs),
            home.clone(),
        );
        assert_eq!(custom_default, vec![PathBuf::from("D:\\Projects")]);

        let empty_restored_path = serde_json::json!({
            "activeTabId": "t1",
            "tabs": [{
                "id": "t1",
                "panes": {
                    "a": { "kind": "local", "path": "" },
                    "b": { "kind": "remote", "path": "/" }
                }
            }]
        });
        let restored_default = resolve_initial_local_paths(
            &JsonMap::from_iter([(
                "defaultLocalPath".into(),
                Value::String("D:\\Projects".into()),
            )]),
            Some(&empty_restored_path),
            home,
        );
        assert_eq!(restored_default, vec![PathBuf::from("D:\\Projects")]);
    }

    #[tokio::test]
    async fn consume_once_and_path_mismatch_keep_other_slot_intact() {
        let dir_a = temp_dir("consume-a");
        let dir_b = temp_dir("consume-b");
        std::fs::write(dir_a.join("alpha.txt"), b"a").unwrap();
        std::fs::write(dir_b.join("beta.txt"), b"b").unwrap();

        let store_dir = temp_dir("store");
        let store = Store::new_at(store_dir.clone());
        store
            .set_tabs(serde_json::json!({
                "activeTabId": "t1",
                "tabs": [{
                    "id": "t1",
                    "panes": {
                        "a": { "kind": "local", "path": dir_a.to_string_lossy() },
                        "b": { "kind": "local", "path": dir_b.to_string_lossy() }
                    }
                }]
            }))
            .await
            .unwrap();

        let prefetch = StartupPrefetch::default();
        prefetch.start(store, ApprovedLocalPaths::default(), JsonMap::new());

        let token = CancellationToken::new();
        // Mismatched path returns None without dropping the prefetched panes.
        assert!(
            prefetch
                .take_listing(Path::new("C:\\nonexistent-unrelated"), &token)
                .await
                .is_none()
        );

        let first_tabs = prefetch.take_tabs().await;
        assert!(first_tabs.is_some());
        assert!(
            prefetch.take_tabs().await.is_none(),
            "tabs slot must be consume-once"
        );

        let first_sites = prefetch.take_sites().await;
        assert!(first_sites.is_some());
        assert!(
            prefetch.take_sites().await.is_none(),
            "sites slot must be consume-once"
        );

        let entries_a = prefetch.take_listing(&dir_a, &token).await.unwrap();
        assert_eq!(entries_a.len(), 1);
        assert_eq!(entries_a[0].name, "alpha.txt");
        assert!(
            prefetch.take_listing(&dir_a, &token).await.is_none(),
            "listing slot for dir_a must be consume-once"
        );

        let entries_b = prefetch.take_listing(&dir_b, &token).await.unwrap();
        assert_eq!(entries_b.len(), 1);
        assert_eq!(entries_b[0].name, "beta.txt");

        let _ = std::fs::remove_dir_all(dir_a);
        let _ = std::fs::remove_dir_all(dir_b);
        let _ = std::fs::remove_dir_all(store_dir);
    }

    #[tokio::test]
    async fn invalidation_and_ttl_expiry_drop_prefetched_values() {
        let prefetch = StartupPrefetch::with_ttl(Duration::from_secs(5));
        {
            let mut inner = prefetch.tabs.inner.lock().unwrap();
            inner.state = SlotState::Ready {
                value: serde_json::json!({ "tabs": [] }),
                fetched_at: Instant::now() - Duration::from_secs(10),
            };
        }
        assert!(
            prefetch.take_tabs().await.is_none(),
            "expired slot must return None"
        );

        let prefetch = StartupPrefetch::default();
        let _ = prefetch.listings.begin();
        prefetch.listings.finish(Some(vec![PrefetchedListing {
            target: PathBuf::from("C:\\Demo"),
            entries: Vec::new(),
            remaining_uses: 1,
        }]));
        prefetch.invalidate_listings();
        let token = CancellationToken::new();
        assert!(
            prefetch
                .take_listing(Path::new("C:\\Demo"), &token)
                .await
                .is_none(),
            "invalidated listing must return None"
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn unc_path_is_skipped_by_background_prefetch() {
        let store_dir = temp_dir("unc-store");
        let store = Store::new_at(store_dir.clone());
        let unc = r"\\unapproved-server.invalid\share";
        store
            .set_tabs(serde_json::json!({
                "activeTabId": "t1",
                "tabs": [{
                    "id": "t1",
                    "panes": {
                        "a": { "kind": "local", "path": unc },
                        "b": { "kind": "remote", "path": "/" }
                    }
                }]
            }))
            .await
            .unwrap();

        let prefetch = StartupPrefetch::default();
        prefetch.start(store, ApprovedLocalPaths::default(), JsonMap::new());
        let token = CancellationToken::new();
        assert!(
            prefetch
                .take_listing(Path::new(unc), &token)
                .await
                .is_none(),
            "unapproved UNC path must never be prefetched"
        );

        let _ = std::fs::remove_dir_all(store_dir);
    }
}
