//! Local navigation roots: drive letters on Windows, filesystem root and mount folders on Unix.

use serde::Serialize;
use std::path::PathBuf;

/// A local navigation destination and its menu label.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Drive {
    path: String,
    label: String,
}

/// The operating system's home directory, if it is an absolute path.
pub(crate) fn home() -> Option<PathBuf> {
    std::env::home_dir().filter(|path| path.is_absolute())
}

#[cfg(any(windows, test))]
fn drive_letters_from_mask(mask: u32) -> Vec<char> {
    (0..26u8)
        .filter(|&bit| (mask & (1u32 << bit)) != 0)
        .map(|bit| (b'A' + bit) as char)
        .collect()
}

#[cfg(any(windows, test))]
use std::collections::HashMap;
#[cfg(any(windows, test))]
use std::sync::Mutex;
#[cfg(any(windows, test))]
use std::time::Duration;

#[cfg(windows)]
const NETWORK_DRIVE_PROBE_TIMEOUT: Duration = Duration::from_millis(500);

#[cfg(any(windows, test))]
type InFlightProbes = Mutex<HashMap<char, tokio::sync::watch::Receiver<Option<bool>>>>;

/// Runs a blocking drive availability probe with single-flight deduplication
/// per drive letter and a short timeout. If an SMB drive is wedged inside the
/// OS, repeated calls attach to the existing in-flight probe instead of
/// spawning new blocking threads, and return `false` once `timeout` elapses.
#[cfg(any(windows, test))]
async fn probe_single_flight<F>(
    in_flight: &'static InFlightProbes,
    letter: char,
    timeout: Duration,
    probe: F,
) -> bool
where
    F: FnOnce() -> bool + Send + 'static,
{
    let mut rx = {
        let mut map = in_flight.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = map.get(&letter) {
            existing.clone()
        } else {
            let (tx, rx) = tokio::sync::watch::channel(None);
            map.insert(letter, rx.clone());
            tokio::task::spawn_blocking(move || {
                struct SlotGuard(&'static InFlightProbes, char);
                impl Drop for SlotGuard {
                    fn drop(&mut self) {
                        self.0
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&self.1);
                    }
                }
                let _guard = SlotGuard(in_flight, letter);
                let ok = probe();
                let _ = tx.send(Some(ok));
            });
            rx
        }
    };
    if let Some(result) = *rx.borrow() {
        return result;
    }
    match tokio::time::timeout(timeout, rx.wait_for(|v| v.is_some())).await {
        Ok(Ok(val)) => val.unwrap_or(false),
        _ => false,
    }
}

#[cfg(windows)]
fn drive_type(path: &str) -> u32 {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Storage::FileSystem::GetDriveTypeW;
    use windows::core::PCWSTR;
    let wide: Vec<u16> = std::ffi::OsStr::new(path)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: `wide` is a NUL-terminated UTF-16 string alive for the call.
    unsafe { GetDriveTypeW(PCWSTR(wide.as_ptr())) }
}

#[cfg(windows)]
/// Existing Windows drives, with drive-letter labels.
pub(crate) async fn drives() -> Vec<Drive> {
    // Win32 GetDriveTypeW constants.
    const DRIVE_NO_ROOT_DIR: u32 = 1;
    const DRIVE_REMOVABLE: u32 = 2;
    const DRIVE_FIXED: u32 = 3;
    const DRIVE_CDROM: u32 = 5;
    const DRIVE_RAMDISK: u32 = 6;

    static NETWORK_IN_FLIGHT: std::sync::LazyLock<InFlightProbes> =
        std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

    // SAFETY: `GetLogicalDrives` takes no arguments and returns a bitmask
    // of currently assigned drive letters (0 on failure).
    let mask = unsafe { windows::Win32::Storage::FileSystem::GetLogicalDrives() };
    let letters = if mask == 0 {
        (b'A'..=b'Z').map(|letter| letter as char).collect()
    } else {
        drive_letters_from_mask(mask)
    };
    let mut probes = tokio::task::JoinSet::new();
    for letter in letters {
        probes.spawn(async move {
            let path = format!("{letter}:\\");
            let kind = drive_type(&path);
            if kind == DRIVE_NO_ROOT_DIR {
                return None;
            }
            let available = match kind {
                DRIVE_FIXED | DRIVE_REMOVABLE | DRIVE_CDROM | DRIVE_RAMDISK => {
                    tokio::fs::metadata(&path).await.is_ok()
                }
                // DRIVE_REMOTE (4), DRIVE_UNKNOWN (0), or any other type may block on SMB.
                _ => {
                    let probe_path = path.clone();
                    probe_single_flight(
                        &NETWORK_IN_FLIGHT,
                        letter,
                        NETWORK_DRIVE_PROBE_TIMEOUT,
                        move || std::fs::metadata(&probe_path).is_ok(),
                    )
                    .await
                }
            };
            if available {
                Some(Drive {
                    path,
                    label: format!("{letter}:"),
                })
            } else {
                None
            }
        });
    }
    let mut drives = Vec::new();
    while let Some(result) = probes.join_next().await {
        if let Ok(Some(drive)) = result {
            drives.push(drive);
        }
    }
    drives.sort_by(|a, b| a.label.cmp(&b.label));
    drives
}

#[cfg(unix)]
/// The filesystem root and folders under the platform's mount locations.
pub(crate) async fn drives() -> Vec<Drive> {
    #[cfg(target_os = "macos")]
    let parents = vec![PathBuf::from("/Volumes")];
    #[cfg(not(target_os = "macos"))]
    let parents = {
        let mut parents = vec![PathBuf::from("/mnt")];
        if let Some(user) = std::env::var_os("USER").filter(|user| {
            let mut parts = std::path::Path::new(user).components();
            matches!(parts.next(), Some(std::path::Component::Normal(_))) && parts.next().is_none()
        }) {
            parents.push(PathBuf::from("/media").join(&user));
            parents.push(PathBuf::from("/run/media").join(user));
        }
        parents
    };
    unix_roots(&parents).await
}

#[cfg(unix)]
async fn unix_roots(parents: &[PathBuf]) -> Vec<Drive> {
    #[cfg(target_os = "macos")]
    let mut root_label = "Macintosh HD".to_string();
    #[cfg(not(target_os = "macos"))]
    let mut root_label = "/".to_string();

    let mut mounts: Vec<(PathBuf, String)> = Vec::new();
    for parent in parents {
        let Ok(mut entries) = tokio::fs::read_dir(parent).await else {
            continue;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            // On macOS, the system root volume is typically symlinked in /Volumes (e.g. Macintosh HD -> /).
            if tokio::fs::read_link(&path)
                .await
                .is_ok_and(|target| target == std::path::Path::new("/"))
            {
                if let Some(name) = entry.file_name().to_str() {
                    root_label = name.to_string();
                }
                // Skip adding this symlink as a separate mount since / is already the root.
                continue;
            }

            // Mounted folders may be symlinks (for example external volumes).
            if tokio::fs::metadata(&path)
                .await
                .is_ok_and(|meta| meta.is_dir())
            {
                let label = entry.file_name().to_string_lossy().into_owned();
                mounts.push((path, label));
            }
        }
    }
    mounts.sort_by(|a, b| a.0.cmp(&b.0));

    let mut drives = Vec::new();
    let mut seen = std::collections::HashSet::new();

    seen.insert(PathBuf::from("/"));
    drives.push(Drive {
        path: "/".to_string(),
        label: root_label,
    });

    for (path, label) in mounts {
        if seen.insert(path.clone()) {
            drives.push(Drive {
                path: path.to_string_lossy().into_owned(),
                label,
            });
        }
    }

    drives
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_mask_decodes_assigned_letters_in_order() {
        assert_eq!(drive_letters_from_mask(0), Vec::<char>::new());
        // Bits 0 (A), 2 (C), 3 (D), 25 (Z); upper unused bits are ignored.
        let mask = (1u32 << 0) | (1u32 << 2) | (1u32 << 3) | (1u32 << 25) | (1u32 << 31);
        assert_eq!(drive_letters_from_mask(mask), vec!['A', 'C', 'D', 'Z']);
    }

    #[tokio::test]
    async fn single_flight_drive_probe_times_out_promptly_without_accumulating_tasks() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};
        static TEST_IN_FLIGHT: std::sync::LazyLock<InFlightProbes> =
            std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

        let invocations = Arc::new(AtomicUsize::new(0));
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));

        let started = std::time::Instant::now();
        for _ in 0..4 {
            let inv = invocations.clone();
            let rx = release_rx.clone();
            let ok =
                probe_single_flight(&TEST_IN_FLIGHT, 'Z', Duration::from_millis(40), move || {
                    inv.fetch_add(1, Ordering::SeqCst);
                    let _ = rx.lock().unwrap().recv();
                    true
                })
                .await;
            assert!(!ok, "hung probe must time out as unavailable");
        }
        assert_eq!(
            invocations.load(Ordering::SeqCst),
            1,
            "repeated clicks must share the single in-flight probe"
        );
        assert!(started.elapsed() < Duration::from_secs(2));

        // Unblock the hung probe and verify subsequent probes run normally.
        let _ = release_tx.send(());
        tokio::time::sleep(Duration::from_millis(20)).await;
        let ok =
            probe_single_flight(&TEST_IN_FLIGHT, 'Z', Duration::from_millis(200), || true).await;
        assert!(ok);
    }

    #[tokio::test]
    async fn navigation_roots_include_the_current_filesystem() {
        let roots = drives().await;
        let current = std::env::current_dir().unwrap();
        assert!(roots.iter().any(|drive| current.starts_with(&drive.path)));
        #[cfg(unix)]
        {
            assert_eq!(roots[0].path, "/");
            #[cfg(target_os = "macos")]
            assert_eq!(roots[0].label, "Macintosh HD");
            #[cfg(not(target_os = "macos"))]
            assert_eq!(roots[0].label, "/");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn roots_include_sorted_mount_folders_once() {
        let root = std::env::temp_dir().join(format!("ftpeach-roots-{}", uuid::Uuid::new_v4()));
        let parents: Vec<_> = ["Volumes", "media/user", "run/media/user", "mnt"]
            .iter()
            .map(|name| root.join(name))
            .collect();
        for parent in &parents {
            std::fs::create_dir_all(parent.join("disk")).unwrap();
            std::fs::write(parent.join("file"), b"not a folder").unwrap();
        }
        std::os::unix::fs::symlink(parents[0].join("disk"), parents[0].join("link")).unwrap();
        std::os::unix::fs::symlink(root.join("absent"), parents[0].join("broken")).unwrap();
        let mut inputs = parents.clone();
        inputs.extend([
            parents[0].clone(),
            root.join("absent"),
            parents[0].join("file"),
        ]);
        let mut expected = vec![PathBuf::from("/")];
        let mut mounts: Vec<_> = parents.iter().map(|parent| parent.join("disk")).collect();
        mounts.push(parents[0].join("link"));
        mounts.sort();
        expected.extend(mounts);
        let roots = unix_roots(&inputs).await;
        assert_eq!(
            roots
                .iter()
                .map(|drive| PathBuf::from(&drive.path))
                .collect::<Vec<_>>(),
            expected
        );
        assert_eq!(roots[0].path, "/");
        #[cfg(target_os = "macos")]
        assert_eq!(roots[0].label, "Macintosh HD");
        #[cfg(not(target_os = "macos"))]
        assert_eq!(roots[0].label, "/");

        for drive in &roots[1..] {
            let file_name = std::path::Path::new(&drive.path)
                .file_name()
                .unwrap()
                .to_str()
                .unwrap();
            assert_eq!(drive.label, file_name);
        }
        assert_eq!(unix_roots(&[]).await[0].path, "/");
        assert_eq!(unix_roots(&[]).await.len(), 1);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn roots_detect_symlink_to_root_as_system_volume() {
        let root = std::env::temp_dir().join(format!("ftpeach-roots-{}", uuid::Uuid::new_v4()));
        let volumes = root.join("Volumes");
        std::fs::create_dir_all(&volumes).unwrap();
        std::os::unix::fs::symlink("/", volumes.join("Macintosh HD")).unwrap();
        std::fs::create_dir_all(volumes.join("External")).unwrap();

        let roots = unix_roots(&[volumes]).await;
        assert_eq!(roots[0].path, "/");
        assert_eq!(roots[0].label, "Macintosh HD");
        assert_eq!(roots.len(), 2);
        assert_eq!(roots[1].label, "External");
        assert_eq!(
            roots[1].path,
            root.join("Volumes/External").to_string_lossy()
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
