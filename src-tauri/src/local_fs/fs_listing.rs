//! Local directory listing — the one FTPeach filesystem operation with no
//! destructive-safety invariants to enforce, just untrusted-name filtering
//! (see is_safe_path_segment) and per-platform hidden-file detection.

use serde::Serialize;
use std::path::Path;
use std::time::SystemTime;
use tokio_util::sync::CancellationToken;

const MAX_ENTRIES: usize = 100_000;
const MAX_BYTES: usize = 32 * 1024 * 1024;
static LIST_SLOTS: std::sync::LazyLock<std::sync::Arc<tokio::sync::Semaphore>> =
    std::sync::LazyLock::new(|| std::sync::Arc::new(tokio::sync::Semaphore::new(4)));
type Requests = std::collections::HashMap<String, (u64, CancellationToken)>;
static REQUESTS: std::sync::LazyLock<std::sync::Mutex<Requests>> =
    std::sync::LazyLock::new(Default::default);
static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub(crate) struct ListingRequest {
    key: Option<String>,
    generation: u64,
    pub token: CancellationToken,
}

impl ListingRequest {
    pub(crate) fn cancel(key: &str) {
        if let Some((_, token)) = REQUESTS.lock().unwrap().get(key) {
            token.cancel();
        }
    }
    pub(crate) fn start(key: Option<String>) -> std::io::Result<Self> {
        let token = CancellationToken::new();
        let generation = GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if let Some(key) = &key {
            let mut requests = REQUESTS.lock().unwrap();
            if key.len() > 256 || (requests.len() >= 128 && !requests.contains_key(key)) {
                return Err(std::io::Error::other(
                    "Local listing request budget exceeded",
                ));
            }
            if let Some((_, previous)) = requests.insert(key.clone(), (generation, token.clone())) {
                previous.cancel();
            }
        }
        Ok(Self {
            key,
            generation,
            token,
        })
    }
}

impl Drop for ListingRequest {
    fn drop(&mut self) {
        self.token.cancel();
        if let Some(key) = &self.key {
            let mut requests = REQUESTS.lock().unwrap();
            if requests
                .get(key)
                .is_some_and(|(generation, _)| *generation == self.generation)
            {
                requests.remove(key);
            }
        }
    }
}

// Not `security::connection_guard`'s copy: examples/benchmark_listing.rs
// compiles this file on its own, without the rest of the crate.
/// Checks one local path segment without rejecting valid Unix filename characters.
pub(crate) fn is_safe_path_segment(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains(['/', '\0'])
        && (!cfg!(windows) || !name.contains('\\'))
}

fn iso(t: std::io::Result<SystemTime>) -> Option<String> {
    let t = t.ok()?;
    Some(jiff::Timestamp::try_from(t).ok()?.to_string())
}

#[cfg(any(target_os = "macos", test))]
mod added_time_abi {
    pub const ATTR_BIT_MAP_COUNT: u16 = 5;
    pub const ATTR_CMN_ADDEDTIME: u32 = 0x1000_0000;
    pub const ATTR_CMN_RETURNED_ATTRS: u32 = 0x8000_0000;

    #[repr(C)]
    #[allow(dead_code)] // Fields are read by XNU's `getattrlist(2)` across FFI.
    pub struct AttrList {
        pub bitmapcount: u16,
        pub reserved: u16,
        pub commonattr: u32,
        pub volattr: u32,
        pub dirattr: u32,
        pub fileattr: u32,
        pub forkattr: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct AttributeSet {
        pub commonattr: u32,
        pub _other: [u32; 4],
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct Timespec {
        pub tv_sec: i64,
        pub tv_nsec: i64,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct AddedTimeBuf {
        pub length: u32,
        pub returned: AttributeSet,
        pub added: Timespec,
    }

    const _: () = {
        assert!(std::mem::size_of::<AttrList>() == 24);
        assert!(std::mem::size_of::<AttributeSet>() == 20);
        assert!(std::mem::offset_of!(AddedTimeBuf, returned) == 4);
        assert!(std::mem::offset_of!(AddedTimeBuf, added) == 24);
        assert!(std::mem::size_of::<AddedTimeBuf>() == 40);
    };
}

#[cfg(any(target_os = "macos", test))]
fn format_timespec_iso(tv_sec: i64, tv_nsec: i64) -> Option<String> {
    if tv_sec == 0 && tv_nsec == 0 {
        return None;
    }
    let nanos = i32::try_from(tv_nsec).ok()?;
    if !(0..1_000_000_000).contains(&nanos) {
        return None;
    }
    Some(jiff::Timestamp::new(tv_sec, nanos).ok()?.to_string())
}

#[cfg(any(target_os = "macos", test))]
fn extract_added_time(buf: &added_time_abi::AddedTimeBuf) -> Option<String> {
    if (buf.returned.commonattr & added_time_abi::ATTR_CMN_ADDEDTIME) == 0
        || (buf.length as usize) < std::mem::size_of::<added_time_abi::AddedTimeBuf>()
    {
        return None;
    }
    format_timespec_iso(buf.added.tv_sec, buf.added.tv_nsec)
}

#[cfg(target_os = "macos")]
fn read_added_time(path: &Path) -> Option<String> {
    use added_time_abi::{
        ATTR_BIT_MAP_COUNT, ATTR_CMN_ADDEDTIME, ATTR_CMN_RETURNED_ATTRS, AddedTimeBuf, AttrList,
        Timespec,
    };
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    const FSOPT_NOFOLLOW: libc::c_uint = 0x0000_0001;
    const _: () = {
        assert!(std::mem::size_of::<Timespec>() == std::mem::size_of::<libc::timespec>());
        assert!(std::mem::align_of::<Timespec>() == std::mem::align_of::<libc::timespec>());
    };

    unsafe extern "C" {
        fn getattrlist(
            path: *const libc::c_char,
            attr_list: *mut libc::c_void,
            attr_buf: *mut libc::c_void,
            attr_buf_size: libc::size_t,
            options: libc::c_uint,
        ) -> libc::c_int;
    }

    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut attr_list = AttrList {
        bitmapcount: ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_ADDEDTIME,
        volattr: 0,
        dirattr: 0,
        fileattr: 0,
        forkattr: 0,
    };
    let mut buf = AddedTimeBuf::default();
    // SAFETY: `c_path` is NUL-terminated, `attr_list` matches Darwin `<sys/attr.h>`,
    // and `buf` is a 40-byte output buffer whose exact size is passed to the kernel.
    let rc = unsafe {
        getattrlist(
            c_path.as_ptr(),
            (&raw mut attr_list).cast::<libc::c_void>(),
            (&raw mut buf).cast::<libc::c_void>(),
            std::mem::size_of::<AddedTimeBuf>(),
            FSOPT_NOFOLLOW,
        )
    };
    if rc != 0 {
        return None;
    }
    extract_added_time(&buf)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FsEntry {
    pub(crate) name: String,
    pub(crate) is_directory: bool,
    pub(crate) is_hidden: bool,
    pub(crate) size: u64,
    pub(crate) modified_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) modified_at_precision: Option<&'static str>,
    pub(crate) created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) added_at: Option<String>,
    /// Populated on Unix only for mount-point directories whose `st_dev`
    /// differs from their parent directory.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) volume_id: Option<String>,
    /// A link, a junction or another reparse point: approving it to be
    /// opened needs its target resolved.
    #[serde(skip)]
    pub(crate) is_reparse_point: bool,
}

#[cfg(any(windows, test))]
fn windows_volume_id(path: &Path) -> Option<String> {
    let raw = path.to_string_lossy();
    let stripped = raw
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .or_else(|| raw.strip_prefix(r"\\?\").map(str::to_owned))
        .unwrap_or_else(|| raw.into_owned());
    let normalized = stripped.replace('\\', "/");
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Some(format!("{}:", (bytes[0] as char).to_ascii_lowercase()));
    }
    if let Some(rest) = normalized.strip_prefix("//") {
        let mut parts = rest.split('/');
        let server = parts.next().filter(|s| !s.is_empty())?;
        let share = parts.next().filter(|s| !s.is_empty())?;
        return Some(format!(
            "//{}/{}",
            server.to_ascii_lowercase(),
            share.to_ascii_lowercase()
        ));
    }
    None
}

/// Identifies the volume holding `target` and, on Unix, any ancestor breadcrumb
/// paths that reside on a different device (`st_dev`) than `target`.
#[allow(dead_code)] // Standalone examples compile fs_listing.rs without commands/fs.rs.
pub(crate) fn directory_volumes(
    target: &Path,
) -> (
    Option<String>,
    Option<std::collections::HashMap<String, String>>,
) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let Ok(meta) = std::fs::metadata(target) else {
            return (None, None);
        };
        let target_dev = meta.dev();
        let mut ancestors = std::collections::HashMap::new();
        for ancestor in target.ancestors().skip(1) {
            if let Ok(anc_meta) = std::fs::metadata(ancestor)
                && anc_meta.dev() != target_dev
            {
                ancestors.insert(
                    ancestor.to_string_lossy().into_owned(),
                    format!("dev:{}", anc_meta.dev()),
                );
            }
        }
        (
            Some(format!("dev:{target_dev}")),
            (!ancestors.is_empty()).then_some(ancestors),
        )
    }
    #[cfg(windows)]
    {
        (windows_volume_id(target), None)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = target;
        (None, None)
    }
}

pub(crate) async fn list_directory(
    target: &Path,
    token: &CancellationToken,
) -> std::io::Result<Vec<FsEntry>> {
    tokio::select! {
        biased;
        _ = token.cancelled() => Err(std::io::Error::new(std::io::ErrorKind::Interrupted, "Local listing cancelled")),
        result = tokio::time::timeout(std::time::Duration::from_secs(30), async {
            let permit = LIST_SLOTS.clone().acquire_owned().await.map_err(std::io::Error::other)?;
            let target = target.to_owned();
            let token = token.clone();
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                list_bounded(&target, MAX_ENTRIES, MAX_BYTES, &token)
            }).await.map_err(std::io::Error::other)?
        }) => result.unwrap_or_else(|_| Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "Local listing deadline exceeded"))),
    }
}

fn list_bounded(
    target: &Path,
    max_entries: usize,
    max_bytes: usize,
    token: &CancellationToken,
) -> std::io::Result<Vec<FsEntry>> {
    list_with_metadata(
        target,
        max_entries,
        max_bytes,
        token,
        std::fs::DirEntry::metadata,
    )
}

fn list_with_metadata(
    target: &Path,
    max_entries: usize,
    max_bytes: usize,
    token: &CancellationToken,
    mut metadata: impl FnMut(&std::fs::DirEntry) -> std::io::Result<std::fs::Metadata>,
) -> std::io::Result<Vec<FsEntry>> {
    if token.is_cancelled() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            "Local listing cancelled",
        ));
    }
    let read_dir = std::fs::read_dir(target)?;
    #[cfg(unix)]
    let dir_dev = {
        use std::os::unix::fs::MetadataExt;
        std::fs::metadata(target).ok().map(|meta| meta.dev())
    };
    let mut entries = Vec::new();
    let mut bytes = 0usize;
    for next in read_dir {
        if token.is_cancelled() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "Local listing cancelled",
            ));
        }
        let next = next?;
        let name = next.file_name().to_string_lossy().into_owned();
        if !is_safe_path_segment(&name) {
            continue;
        }
        bytes = bytes.saturating_add(name.len() + std::mem::size_of::<FsEntry>() + 128);
        if entries.len() >= max_entries || bytes > max_bytes {
            return Err(std::io::Error::other(
                "Local directory exceeds listing entry/memory budget",
            ));
        }
        // Never turn an inaccessible directory into a zero-byte ordinary file.
        let meta = metadata(&next).map_err(|error| {
            std::io::Error::new(
                error.kind(),
                format!("Metadata unavailable for {name}: {error}"),
            )
        })?;
        // The metadata is the entry's own, not a link's target: a junction or
        // a directory symlink is no directory to it, yet it is one to the
        // user, who enters it like a folder and is told links aren't
        // followed, rather than "opening" it into its target.
        #[cfg(windows)]
        let is_directory = {
            use std::os::windows::fs::MetadataExt;
            meta.is_dir() || meta.file_attributes() & 0x10 != 0
        };
        #[cfg(not(windows))]
        let is_directory = meta.is_dir();
        let size = meta.len();
        let modified_at = iso(meta.modified());
        let modified_at_precision = modified_at.as_ref().map(|_| "exact");
        let created_at = iso(meta.created());
        #[cfg(target_os = "macos")]
        let added_at = read_added_time(&next.path());
        #[cfg(not(target_os = "macos"))]
        let added_at = None;
        #[cfg(windows)]
        let is_hidden = {
            use std::os::windows::fs::MetadataExt;
            meta.file_attributes() & 0x2 != 0 || name.starts_with('.')
        };
        #[cfg(target_os = "macos")]
        let is_hidden = {
            use std::os::macos::fs::MetadataExt;
            name.starts_with('.') || meta.st_flags() & libc::UF_HIDDEN != 0
        };
        #[cfg(not(any(windows, target_os = "macos")))]
        let is_hidden = name.starts_with('.');
        #[cfg(windows)]
        let is_reparse_point = {
            use std::os::windows::fs::MetadataExt;
            // FILE_ATTRIBUTE_REPARSE_POINT
            meta.file_attributes() & 0x400 != 0
        };
        #[cfg(not(windows))]
        let is_reparse_point = meta.file_type().is_symlink();
        #[cfg(unix)]
        let volume_id = {
            use std::os::unix::fs::MetadataExt;
            let dev = meta.dev();
            (is_directory && !is_reparse_point && dir_dev.is_some_and(|parent| parent != dev))
                .then(|| format!("dev:{dev}"))
        };
        #[cfg(not(unix))]
        let volume_id = None;
        entries.push(FsEntry {
            name,
            is_directory,
            is_hidden,
            size,
            modified_at,
            modified_at_precision,
            created_at,
            added_at,
            volume_id,
            is_reparse_point,
        });
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_segments_reject_traversal_without_rewriting_unix_names() {
        for name in ["", ".", "..", "a/b", "a\0b"] {
            assert!(!is_safe_path_segment(name), "{name:?}");
        }
        assert_eq!(is_safe_path_segment("a\\b"), cfg!(unix));
        for name in ["a\rb", "a\nb", "normal"] {
            assert!(is_safe_path_segment(name), "{name:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_listing_keeps_backslash_cr_and_lf_names() {
        let root = std::env::temp_dir().join(format!("ftpeach-unix-list-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let names = ["back\\slash", "carriage\rreturn", "line\nfeed"];
        for name in names {
            std::fs::write(root.join(name), b"contents").unwrap();
        }
        let entries =
            list_bounded(&root, MAX_ENTRIES, MAX_BYTES, &CancellationToken::new()).unwrap();
        assert_eq!(entries.len(), names.len());
        for name in names {
            assert!(entries.iter().any(|entry| entry.name == name));
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn hidden_entries_include_dot_names_and_platform_attributes() {
        let root = std::env::temp_dir().join(format!("ftpeach-hidden-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join(".folder")).unwrap();
        for name in [".file", "visible", "flagged"] {
            std::fs::write(root.join(name), b"fixture").unwrap();
        }
        #[cfg(target_os = "macos")]
        assert!(
            std::process::Command::new("chflags")
                .arg("hidden")
                .arg(root.join("flagged"))
                .status()
                .unwrap()
                .success()
        );
        #[cfg(windows)]
        assert!(
            std::process::Command::new("attrib")
                .arg("+H")
                .arg(root.join("flagged"))
                .status()
                .unwrap()
                .success()
        );
        let entries =
            list_bounded(&root, MAX_ENTRIES, MAX_BYTES, &CancellationToken::new()).unwrap();
        assert_eq!(entries.len(), 4);
        for entry in entries {
            assert_eq!(
                entry.is_hidden,
                entry.name.starts_with('.')
                    || (cfg!(any(windows, target_os = "macos")) && entry.name == "flagged"),
                "{}",
                entry.name
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn metadata_failure_and_mid_listing_cancellation_never_publish_partial_rows() {
        let root = std::env::temp_dir().join(format!("ftpeach-metadata-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("directory")).unwrap();
        std::fs::write(root.join("file"), b"fixture").unwrap();
        let token = CancellationToken::new();
        for kind in [
            std::io::ErrorKind::PermissionDenied,
            std::io::ErrorKind::NotFound,
        ] {
            let result = list_with_metadata(&root, MAX_ENTRIES, MAX_BYTES, &token, |_| {
                Err(std::io::Error::new(kind, "injected metadata failure"))
            });
            let error = result.err().unwrap();
            assert_eq!(error.kind(), kind);
            assert!(error.to_string().contains("Metadata unavailable"));
        }
        let mut calls = 0;
        let result = list_with_metadata(&root, MAX_ENTRIES, MAX_BYTES, &token, |entry| {
            calls += 1;
            token.cancel();
            entry.metadata()
        });
        assert_eq!(
            result.err().unwrap().kind(),
            std::io::ErrorKind::Interrupted
        );
        assert_eq!(calls, 1);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn cancellation_precedes_filesystem_access() {
        let token = CancellationToken::new();
        token.cancel();
        assert_eq!(
            list_directory(Path::new("nonexistent"), &token)
                .await
                .err()
                .unwrap()
                .kind(),
            std::io::ErrorKind::Interrupted
        );
    }

    #[test]
    fn superseding_request_cancels_only_its_own_slot() {
        let key = uuid::Uuid::new_v4().to_string();
        let first = ListingRequest::start(Some(key.clone())).unwrap();
        let other = ListingRequest::start(Some(uuid::Uuid::new_v4().to_string())).unwrap();
        let second = ListingRequest::start(Some(key.clone())).unwrap();
        assert!(first.token.is_cancelled());
        assert!(!other.token.is_cancelled());
        drop(first);
        let third = ListingRequest::start(Some(key)).unwrap();
        assert!(second.token.is_cancelled());
        assert!(!third.token.is_cancelled());
    }

    #[cfg(windows)]
    #[test]
    fn a_junction_is_listed_as_a_folder() {
        let root = std::env::temp_dir().join(format!("ftpeach-list-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("target")).unwrap();
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(root.join("link"))
            .arg(root.join("target"))
            .output()
            .unwrap();
        assert!(made.status.success(), "mklink /J failed: {made:?}");
        let token = CancellationToken::new();
        let entries = list_bounded(&root, MAX_ENTRIES, MAX_BYTES, &token).unwrap();
        let link = entries.iter().find(|entry| entry.name == "link").unwrap();
        assert!(link.is_directory);
        std::fs::remove_dir(root.join("link")).unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn listing_rejects_entry_and_byte_budget_overflow() {
        let root = std::env::temp_dir().join(format!("ftpeach-list-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("file"), b"data").unwrap();
        let token = CancellationToken::new();
        assert!(list_bounded(&root, 0, MAX_BYTES, &token).is_err());
        assert!(list_bounded(&root, MAX_ENTRIES, 1, &token).is_err());
        let entries = list_bounded(&root, 1, MAX_BYTES, &token).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].size, 4);
        #[cfg(target_os = "macos")]
        assert!(entries[0].added_at.is_some());
        #[cfg(not(target_os = "macos"))]
        assert!(entries[0].added_at.is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn windows_volume_id_normalizes_drive_unc_and_verbatim_paths() {
        assert_eq!(
            windows_volume_id(Path::new(r"C:\Work\files")),
            Some("c:".into())
        );
        assert_eq!(
            windows_volume_id(Path::new(r"\\?\D:\Data")),
            Some("d:".into())
        );
        assert_eq!(
            windows_volume_id(Path::new(r"\\NAS\Share\sub")),
            Some("//nas/share".into())
        );
        assert_eq!(
            windows_volume_id(Path::new(r"\\?\UNC\NAS\Share\sub")),
            Some("//nas/share".into())
        );
        assert_eq!(windows_volume_id(Path::new("relative/path")), None);
    }

    #[test]
    fn directory_volumes_reports_a_volume_id_for_an_existing_directory() {
        let root = std::env::temp_dir().join(format!("ftpeach-vol-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let (volume_id, _) = directory_volumes(&root);
        let volume_id = volume_id.expect("existing directory must report a volume id");
        if cfg!(unix) {
            assert!(volume_id.starts_with("dev:"), "{volume_id}");
        } else if cfg!(windows) {
            assert!(
                volume_id.ends_with(':') || volume_id.starts_with("//"),
                "{volume_id}"
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn timespec_formatter_handles_valid_zero_and_invalid_added_times() {
        use added_time_abi::{
            ATTR_BIT_MAP_COUNT, ATTR_CMN_ADDEDTIME, ATTR_CMN_RETURNED_ATTRS, AddedTimeBuf,
            AttrList, AttributeSet, Timespec,
        };

        // Construct AttrList in tests so the ABI request struct is exercised on every OS.
        let request = AttrList {
            bitmapcount: ATTR_BIT_MAP_COUNT,
            reserved: 0,
            commonattr: ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_ADDEDTIME,
            volattr: 0,
            dirattr: 0,
            fileattr: 0,
            forkattr: 0,
        };
        assert_eq!(request.bitmapcount, 5);

        assert_eq!(
            format_timespec_iso(1_760_623_440, 0).as_deref(),
            Some("2025-10-16T14:04:00Z")
        );
        assert_eq!(
            format_timespec_iso(1_760_623_440, 500_000_000).as_deref(),
            Some("2025-10-16T14:04:00.5Z")
        );
        assert_eq!(format_timespec_iso(0, 0), None);
        assert_eq!(format_timespec_iso(1_760_623_440, -1), None);
        assert_eq!(format_timespec_iso(1_760_623_440, 1_000_000_000), None);
        assert_eq!(format_timespec_iso(i64::MAX, 0), None);

        let valid = AddedTimeBuf {
            length: std::mem::size_of::<AddedTimeBuf>() as u32,
            returned: AttributeSet {
                commonattr: ATTR_CMN_ADDEDTIME,
                _other: [0; 4],
            },
            added: Timespec {
                tv_sec: 1_760_623_440,
                tv_nsec: 0,
            },
        };
        assert_eq!(
            extract_added_time(&valid).as_deref(),
            Some("2025-10-16T14:04:00Z")
        );
        // Volume does not support ATTR_CMN_ADDEDTIME -> omitted without fabricating a timestamp.
        let unsupported = AddedTimeBuf {
            returned: AttributeSet::default(),
            ..valid
        };
        assert_eq!(extract_added_time(&unsupported), None);
        // Truncated kernel reply buffer -> omitted safely.
        let truncated = AddedTimeBuf {
            length: 24,
            returned: AttributeSet {
                commonattr: ATTR_CMN_ADDEDTIME,
                _other: [0; 4],
            },
            added: Timespec {
                tv_sec: 1_760_623_440,
                tv_nsec: 0,
            },
        };
        assert_eq!(extract_added_time(&truncated), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn broken_symlink_does_not_fail_or_follow_when_reading_added_time() {
        let root = std::env::temp_dir().join(format!("ftpeach-added-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let link = root.join("dangling");
        std::os::unix::fs::symlink(root.join("missing-target"), &link).unwrap();
        let entries =
            list_bounded(&root, MAX_ENTRIES, MAX_BYTES, &CancellationToken::new()).unwrap();
        assert_eq!(entries.len(), 1);
        assert!(entries[0].added_at.is_some());
        std::fs::remove_dir_all(root).unwrap();
    }
}
