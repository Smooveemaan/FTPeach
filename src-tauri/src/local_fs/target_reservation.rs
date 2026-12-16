//! Process-wide leases on the places operations read and write. A recursive
//! operation owns its root leases and lends them to its own child file tasks
//! through a task-local owner token.
//!
//! A place is a path on the local disk or on one server: the same remote path
//! on two servers is two places. Writing a place keeps every other owner out
//! of it; reading one only keeps writers out, so any number of transfers can
//! send the same source at once.
use crate::ipc::{CommandError, ErrorCode};
use crate::session::Sessions;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

tokio::task_local! { pub static OWNER: String; }

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    Read,
    Write,
}

struct Lease {
    id: u64,
    /// `None` for the local disk, otherwise the server the path is on.
    server: Option<String>,
    key: String,
    owner: String,
    access: Access,
}

fn leases() -> &'static Mutex<Vec<Lease>> {
    static LEASES: OnceLock<Mutex<Vec<Lease>>> = OnceLock::new();
    LEASES.get_or_init(Default::default)
}

/// Resolves existing Unix path components left-to-right so symlinks are
/// expanded before any following `..` component (matching POSIX resolution)
/// while keeping a missing leaf suffix intact.
#[cfg(unix)]
fn resolve_unix_ancestors(path: &std::path::Path) -> std::path::PathBuf {
    use std::path::{Component, PathBuf};

    let mut resolved = PathBuf::new();
    for component in path.components() {
        match component {
            Component::RootDir => resolved.push(component.as_os_str()),
            Component::Prefix(_) | Component::CurDir => {}
            Component::ParentDir => {
                resolved.pop();
                if let Ok(canonical) = std::fs::canonicalize(&resolved) {
                    resolved = canonical;
                }
            }
            Component::Normal(part) => {
                resolved.push(part);
                if let Ok(canonical) = std::fs::canonicalize(&resolved) {
                    resolved = canonical;
                }
            }
        }
    }
    resolved
}

pub(crate) fn key(server: Option<&str>, path: &str) -> String {
    let local = std::path::Path::new(path);
    // Only a path on this machine can be resolved against its filesystem.
    let resolved = if server.is_none()
        && local.is_absolute()
        && (cfg!(unix) || path.contains(':') || path.starts_with("\\\\"))
    {
        #[cfg(unix)]
        let canonical = Some(resolve_unix_ancestors(local));
        #[cfg(not(unix))]
        let canonical = crate::local_fs::filesystem_safety::resolved_path(local).ok();
        canonical.map(|p| p.to_string_lossy().into_owned())
    } else {
        None
    };
    let unix_local = cfg!(unix) && server.is_none();
    let case_sensitive = cfg!(all(unix, not(target_os = "macos"))) && server.is_none();
    normalize_key(
        resolved.as_deref().unwrap_or(path),
        unix_local,
        case_sensitive,
    )
}

fn normalize_key(path: &str, unix_local: bool, case_sensitive: bool) -> String {
    let mut parts = Vec::new();
    for part in path.split(|c| c == '/' || (!unix_local && c == '\\')) {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            _ => parts.push(if case_sensitive {
                part.to_owned()
            } else {
                part.to_lowercase()
            }),
        }
    }
    parts.join("/")
}

fn overlaps(a: &str, b: &str) -> bool {
    a.is_empty()
        || b.is_empty()
        || a == b
        || a.starts_with(&format!("{b}/"))
        || b.starts_with(&format!("{a}/"))
}

#[derive(Debug)]
pub struct Reservation {
    id: u64,
    key: String,
}
impl Reservation {
    pub(crate) fn key_str(&self) -> &str {
        &self.key
    }

    /// Leases a local path for writing.
    pub fn acquire(path: &str) -> anyhow::Result<Self> {
        Self::lease(None, path, Access::Write)
    }

    pub(crate) fn acquire_with_owner(path: &str, owner: Option<String>) -> anyhow::Result<Self> {
        Self::lease_with_owner(None, path, Access::Write, owner)
    }

    pub fn acquire_local(path: &str, access: Access) -> anyhow::Result<Self> {
        Self::lease(None, path, access)
    }

    /// Leases a path on the server `connection_id` is connected to.
    pub async fn acquire_remote(
        sessions: &Sessions,
        connection_id: &str,
        path: &str,
        access: Access,
    ) -> anyhow::Result<Self> {
        let server = sessions.server_for(connection_id).await;
        Self::lease(Some(server), path, access)
    }

    /// Leases two paths on one server for one operation, such as a rename.
    /// Both leases share an owner, so names that differ only in case, which
    /// map to the same key, do not keep each other out.
    pub async fn acquire_remote_pair(
        sessions: &Sessions,
        connection_id: &str,
        first: &str,
        second: &str,
        access: Access,
    ) -> anyhow::Result<(Self, Self)> {
        let server = sessions.server_for(connection_id).await;
        OWNER.sync_scope(uuid::Uuid::new_v4().to_string(), || {
            let first = Self::lease(Some(server.clone()), first, access)?;
            Ok((first, Self::lease(Some(server), second, access)?))
        })
    }

    fn lease(server: Option<String>, path: &str, access: Access) -> anyhow::Result<Self> {
        Self::lease_with_owner(server, path, access, None)
    }

    fn lease_with_owner(
        server: Option<String>,
        path: &str,
        access: Access,
        explicit_owner: Option<String>,
    ) -> anyhow::Result<Self> {
        let key = key(server.as_deref(), path);
        let owner = explicit_owner.unwrap_or_else(|| {
            OWNER
                .try_with(Clone::clone)
                .unwrap_or_else(|_| uuid::Uuid::new_v4().to_string())
        });
        let mut active = leases().lock().unwrap();
        let taken = active.iter().any(|other| {
            other.owner != owner
                && other.server == server
                && (access == Access::Write || other.access == Access::Write)
                && overlaps(&other.key, &key)
        });
        if taken {
            return Err(CommandError::new(
                ErrorCode::Busy,
                format!("Another operation is already using {path}"),
            )
            .into());
        }
        static NEXT_ID: AtomicU64 = AtomicU64::new(0);
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        active.push(Lease {
            id,
            server,
            key: key.clone(),
            owner,
            access,
        });
        Ok(Self { id, key })
    }
}
impl Drop for Reservation {
    fn drop(&mut self) {
        leases().lock().unwrap().retain(|lease| lease.id != self.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique(name: &str) -> String {
        format!("/reservation-test-{}/{name}", uuid::Uuid::new_v4())
    }

    #[test]
    fn tabs_cannot_reserve_aliases_of_the_same_target() {
        let first = Reservation::acquire("/reservation-test/Report.txt").unwrap();
        assert!(Reservation::acquire("/reservation-test/./Report.txt").is_err());
        assert_eq!(
            Reservation::acquire("/reservation-test/report.txt").is_err(),
            cfg!(any(windows, target_os = "macos"))
        );
        drop(first);
        assert!(Reservation::acquire("/reservation-test/report.txt").is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn unix_local_targets_preserve_case_and_literal_backslashes() {
        let path = unique("Case");
        let _first = Reservation::acquire(&path).unwrap();
        assert_eq!(
            Reservation::acquire(&path.replace("Case", "case")).is_ok(),
            !cfg!(target_os = "macos")
        );
        let path = unique("back\\slash");
        let _first = Reservation::acquire(&path).unwrap();
        assert!(Reservation::acquire(&path.replace('\\', "/")).is_ok());
        assert!(Reservation::acquire(&path).is_err());
    }

    #[test]
    fn the_same_remote_path_on_two_servers_is_two_places() {
        let path = unique("report.txt");
        let _first = Reservation::lease(Some("server-a".into()), &path, Access::Write).unwrap();
        assert!(Reservation::lease(Some("server-b".into()), &path, Access::Write).is_ok());
        assert!(Reservation::lease(None, &path, Access::Write).is_ok());
        assert!(Reservation::lease(Some("server-a".into()), &path, Access::Write).is_err());
    }

    #[test]
    fn readers_share_a_place_that_a_writer_needs_to_itself() {
        let folder = unique("folder");
        let first = Reservation::acquire_local(&folder, Access::Read).unwrap();
        let second = Reservation::acquire_local(&folder, Access::Read).unwrap();
        let Err(error) = Reservation::acquire(&format!("{folder}/inside")) else {
            panic!("a writer got into a folder being read");
        };
        assert_eq!(CommandError::from(error).code, ErrorCode::Busy);
        drop((first, second));
        let writer = Reservation::acquire_local(&folder, Access::Write).unwrap();
        assert!(Reservation::acquire_local(&folder, Access::Read).is_err());
        drop(writer);
    }

    #[tokio::test]
    async fn a_child_lease_ending_leaves_its_owners_root_lease_in_place() {
        let folder = unique("folder");
        let owner = format!("walk-{}", uuid::Uuid::new_v4());
        let root = OWNER
            .scope(owner, async {
                let root = Reservation::acquire_local(&folder, Access::Write).unwrap();
                drop(Reservation::acquire(&format!("{folder}/file")).unwrap());
                root
            })
            .await;
        assert!(Reservation::acquire_local(&folder, Access::Read).is_err());
        drop(root);
        assert!(Reservation::acquire_local(&folder, Access::Read).is_ok());
    }

    #[tokio::test]
    async fn a_rename_that_only_changes_case_holds_both_names() {
        let sessions = Sessions::default();
        let folder = unique("");
        let (old, new) = (format!("{folder}a.txt"), format!("{folder}A.txt"));
        let pair =
            Reservation::acquire_remote_pair(&sessions, "connection", &old, &new, Access::Write)
                .await
                .unwrap();
        assert!(
            Reservation::acquire_remote(&sessions, "connection", &new, Access::Write)
                .await
                .is_err()
        );
        drop(pair);
        assert!(
            Reservation::acquire_remote(&sessions, "connection", &old, Access::Write)
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn without_a_session_each_connection_stands_for_its_own_server() {
        let sessions = Sessions::default();
        let path = unique("report.txt");
        let _first = Reservation::acquire_remote(&sessions, "connection-a", &path, Access::Write)
            .await
            .unwrap();
        assert!(
            Reservation::acquire_remote(&sessions, "connection-b", &path, Access::Write)
                .await
                .is_ok()
        );
        assert!(
            Reservation::acquire_remote(&sessions, "connection-a", &path, Access::Write)
                .await
                .is_err()
        );
    }

    #[test]
    fn normalize_key_respects_platform_separator_and_case_rules() {
        // Windows local: backslashes are separators and case folds.
        assert_eq!(
            normalize_key(r"C:\Users\Alice\Report.txt", false, false),
            normalize_key("c:/users/bob/../alice/./report.txt", false, false)
        );
        // macOS local: case folds for default APFS, while literal backslashes stay distinct.
        assert_eq!(
            normalize_key("/Users/Alice/Report.txt", true, false),
            normalize_key("/users/alice/report.txt", true, false)
        );
        assert_ne!(
            normalize_key(r"/tmp/back\slash", true, false),
            normalize_key("/tmp/back/slash", true, false)
        );
        // Linux local: both case and literal backslashes stay distinct.
        assert_ne!(
            normalize_key("/tmp/Report.txt", true, true),
            normalize_key("/tmp/report.txt", true, true)
        );
        assert_ne!(
            normalize_key(r"/tmp/back\slash", true, true),
            normalize_key("/tmp/back/slash", true, true)
        );
        // Remote paths: case-folded and slash-normalized.
        assert_eq!(
            normalize_key("/Pub/Report.txt", false, false),
            normalize_key("/pub/./report.txt", false, false)
        );
    }

    #[cfg(unix)]
    #[test]
    fn unix_symlinked_parent_collides_with_real_path() {
        let root = std::env::temp_dir().join(format!(
            "ftpeach-reservation-symlink-{}",
            uuid::Uuid::new_v4()
        ));
        let real_dir = root.join("real");
        let real_sub = real_dir.join("sub");
        let link_dir = root.join("other").join("link");
        std::fs::create_dir_all(&real_sub).unwrap();
        std::fs::create_dir_all(link_dir.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&real_sub, &link_dir).unwrap();

        let real_target = real_sub.join("future.txt");
        let link_target = link_dir.join("future.txt");
        let _lease = Reservation::acquire(real_target.to_str().unwrap()).unwrap();
        let error = Reservation::acquire(link_target.to_str().unwrap()).unwrap_err();
        assert_eq!(CommandError::from(error).code, ErrorCode::Busy);

        // POSIX resolves `link/..` through the symlink target (`real/sub/..` -> `real`).
        let parent_target = real_dir.join("sibling.txt");
        let traversed_target = link_dir.join("..").join("sibling.txt");
        let _parent_lease = Reservation::acquire(parent_target.to_str().unwrap()).unwrap();
        let error = Reservation::acquire(traversed_target.to_str().unwrap()).unwrap_err();
        assert_eq!(CommandError::from(error).code, ErrorCode::Busy);

        let _ = std::fs::remove_dir_all(&root);
    }
}
