use super::*;

#[cfg(unix)]
fn is_case_sensitive(dir: &Path) -> bool {
    let lower = dir.join(".case-probe");
    let upper = dir.join(".CASE-PROBE");
    std::fs::write(&lower, b"").unwrap();
    let sensitive = std::fs::File::options()
        .write(true)
        .create_new(true)
        .open(&upper)
        .is_ok();
    let _ = std::fs::remove_file(lower);
    let _ = std::fs::remove_file(upper);
    sensitive
}

#[cfg(unix)]
#[tokio::test]
async fn unix_skip_existing_keeps_case_distinct_files_separate() {
    let (root, mut intent) = fixture();
    intent.moving = false;
    intent.skip_existing = true;
    std::fs::write(root.join("source/case"), b"new").unwrap();
    std::fs::create_dir(root.join("target")).unwrap();
    std::fs::write(root.join("target/Case"), b"existing").unwrap();
    let report = run(&Sessions::default(), None, intent).await;
    assert!(report.ok, "{:?}", report.errors);
    if is_case_sensitive(&root) {
        assert_eq!(report.skipped, 0);
        assert_eq!(std::fs::read(root.join("target/case")).unwrap(), b"new");
        assert_eq!(
            std::fs::read(root.join("target/Case")).unwrap(),
            b"existing"
        );
    } else {
        // Case-insensitive volumes (default APFS on macOS) treat Case and case as one file.
        assert_eq!(report.skipped, 1);
        assert_eq!(
            std::fs::read(root.join("target/Case")).unwrap(),
            b"existing"
        );
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn unix_upload_still_rejects_unsafe_remote_segments_before_copying() {
    for name in ["back\\slash", "carriage\rreturn", "line\nfeed"] {
        let (root, mut intent) = fixture();
        std::fs::write(root.join("source").join(name), b"original").unwrap();
        let server = Arc::new(Server::default());
        let (sessions, download) = download_of_src(&server, &root).await;
        intent.moving = false;
        intent.target = download.source;
        let report = run(&sessions, None, intent).await;
        assert!(!report.ok);
        assert!(report.errors.iter().any(|error| {
            error
                .details
                .as_deref()
                .is_some_and(|details| details.contains("Unsafe remote entry name"))
        }));
        assert_eq!(
            std::fs::read(root.join("source").join(name)).unwrap(),
            b"original"
        );
        assert!(server.written.lock().unwrap().is_empty());
        assert!(server.made.lock().unwrap().is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(unix)]
#[tokio::test]
async fn unix_copy_and_move_preserve_backslash_cr_lf_and_case_distinct_names() {
    for moving in [false, true] {
        let (root, mut intent) = fixture();
        intent.moving = moving;
        let mut names = vec!["back\\slash", "carriage\rreturn", "line\nfeed", "Case"];
        if is_case_sensitive(&root) {
            names.push("case");
        }
        for name in &names {
            std::fs::create_dir(root.join("source").join(name)).unwrap();
            std::fs::write(root.join("source").join(name).join(name), name.as_bytes()).unwrap();
        }
        let report = run(&Sessions::default(), None, intent).await;
        assert!(report.ok, "{:?}", report.errors);
        for name in &names {
            assert_eq!(
                std::fs::read(root.join("target").join(name).join(name)).unwrap(),
                name.as_bytes()
            );
        }
        assert_eq!(root.join("source").exists(), !moving);
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(unix)]
#[tokio::test]
async fn unix_copy_preserves_names_that_windows_rejects() {
    let (root, mut intent) = fixture();
    intent.moving = false;
    for name in ["CON.txt", "name:stream", "name.", "name "] {
        std::fs::write(root.join("source").join(name), b"contents").unwrap();
    }
    let report = run(&Sessions::default(), None, intent).await;
    assert!(report.ok, "{:?}", report.errors);
    for name in ["CON.txt", "name:stream", "name.", "name "] {
        assert_eq!(
            std::fs::read(root.join("target").join(name)).unwrap(),
            b"contents"
        );
    }
    std::fs::remove_dir_all(root).unwrap();
}

type DeleteHook = Box<dyn FnOnce() + Send>;
static BEFORE_DELETE: LazyLock<Mutex<HashMap<String, DeleteHook>>> =
    LazyLock::new(Default::default);
pub(super) fn before_delete(id: &str) {
    if let Some(hook) = BEFORE_DELETE.lock().unwrap().remove(id) {
        hook();
    }
}

#[tokio::test]
async fn move_preserves_source_changes_after_final_scan() {
    for replace in [false, true] {
        let (root, intent) = fixture();
        let source = root.join("source/a");
        std::fs::write(&source, b"original").unwrap();
        let changed = source.clone();
        BEFORE_DELETE.lock().unwrap().insert(
            intent.id.clone(),
            Box::new(move || {
                let modified = std::fs::metadata(&changed).unwrap().modified().unwrap();
                if replace {
                    std::fs::remove_file(&changed).unwrap();
                }
                std::fs::write(&changed, b"external").unwrap();
                std::fs::File::options()
                    .write(true)
                    .open(&changed)
                    .unwrap()
                    .set_modified(modified)
                    .unwrap();
            }),
        );
        let report = run(&Sessions::default(), None, intent).await;
        assert!(!report.ok);
        assert_eq!(std::fs::read(source).unwrap(), b"external");
        assert_eq!(std::fs::read(root.join("target/a")).unwrap(), b"original");
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn move_rechecks_destination_immediately_before_source_deletion() {
    let (root, intent) = fixture();
    std::fs::write(root.join("source/a"), b"original").unwrap();
    let target = root.join("target/a");
    BEFORE_DELETE.lock().unwrap().insert(
        intent.id.clone(),
        Box::new(move || {
            std::fs::write(target, b"external").unwrap();
        }),
    );
    let report = run(&Sessions::default(), None, intent).await;
    assert!(!report.ok);
    assert_eq!(std::fs::read(root.join("source/a")).unwrap(), b"original");
    assert_eq!(std::fs::read(root.join("target/a")).unwrap(), b"external");
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_path_never_decides_what_kind_of_failure_it_was() {
    for path in [
        "/photos/2401/a.jpg",
        "/certificates/a",
        "/cancellations.csv",
    ] {
        let error =
            CommandError::from_anyhow(&CommandError::at_path(anyhow::anyhow!("boom"), path));
        assert_eq!(error.code, ErrorCode::Internal, "{path}");
        assert_eq!(
            error.details.as_deref(),
            Some(format!("{path}: boom").as_str())
        );
    }
    let typed = CommandError::at_path(CommandError::new(ErrorCode::NotFound, "gone").into(), "/a");
    assert_eq!(CommandError::from_anyhow(&typed).code, ErrorCode::NotFound);
}

#[cfg(windows)]
#[test]
fn protected_file_rejects_writes_and_replacement_until_handle_deletion() {
    let (root, _) = fixture();
    let path = root.join("source/a");
    std::fs::write(&path, b"original").unwrap();
    let expected = identity::capture(&path).unwrap();
    let protected = identity::protect(&path, &expected, true).unwrap();
    assert!(std::fs::write(&path, b"external").is_err());
    assert!(std::fs::remove_file(&path).is_err());
    identity::delete(&protected, &path, &expected).unwrap();
    drop(protected);
    assert!(!path.exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn rollback_preserves_a_replacement_directory_and_new_children() {
    for replacement in [false, true] {
        let (root, intent) = fixture();
        let path = root.join("target");
        std::fs::create_dir(&path).unwrap();
        let expected = identity::capture(&path).unwrap();
        if replacement {
            std::fs::remove_dir(&path).unwrap();
            std::fs::create_dir(&path).unwrap();
        }
        std::fs::write(path.join("external"), b"keep").unwrap();
        assert!(
            io::remove_created(&Sessions::default(), &intent.target, "", Some(&expected))
                .await
                .is_err()
        );
        assert_eq!(std::fs::read(path.join("external")).unwrap(), b"keep");
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn resume_rejects_a_changed_or_missing_destination() {
    for moving in [false, true] {
        for missing in [false, true] {
            let (root, mut intent) = fixture();
            intent.moving = moving;
            std::fs::write(root.join("source/a"), b"original").unwrap();
            std::fs::write(root.join("source/b"), b"second").unwrap();
            let sessions = Sessions::default();
            interrupt_after_first_file(&intent, CancelIntent::Pause);
            assert!(run(&sessions, None, intent.clone()).await.paused);
            let delivered = files_under(&root.join("target"));
            let target = root.join("target").join(&delivered[0]);
            if missing {
                std::fs::remove_file(&target).unwrap();
            } else {
                let modified = std::fs::metadata(&target).unwrap().modified().unwrap();
                std::fs::write(&target, b"external").unwrap();
                std::fs::File::options()
                    .write(true)
                    .open(&target)
                    .unwrap()
                    .set_modified(modified)
                    .unwrap();
            }
            let report = run(&sessions, None, resumed(&intent)).await;
            assert!(
                !report.ok,
                "a changed destination must require conflict resolution"
            );
            assert!(root.join("source/a").is_file());
            assert!(root.join("source/b").is_file());
            if !missing {
                assert_eq!(std::fs::read(target).unwrap(), b"external");
            }
            std::fs::remove_dir_all(root).unwrap();
        }
    }
}

#[tokio::test]
async fn stop_preserves_an_external_replacement_with_restored_timestamp() {
    let (root, mut intent) = fixture();
    intent.moving = false;
    std::fs::write(root.join("source/a"), b"original").unwrap();
    std::fs::write(root.join("source/b"), b"second").unwrap();
    let sessions = Sessions::default();
    interrupt_after_first_file(&intent, CancelIntent::Pause);
    assert!(run(&sessions, None, intent.clone()).await.paused);
    let target = root
        .join("target")
        .join(&files_under(&root.join("target"))[0]);
    let modified = std::fs::metadata(&target).unwrap().modified().unwrap();
    std::fs::remove_file(&target).unwrap();
    std::fs::write(&target, b"external").unwrap();
    std::fs::File::options()
        .write(true)
        .open(&target)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    assert!(discard(&sessions, &intent.id).await.is_err());
    assert_eq!(std::fs::read(&target).unwrap(), b"external");
    std::fs::remove_dir_all(root).unwrap();
}
fn fixture() -> (std::path::PathBuf, Intent) {
    let root = std::env::temp_dir().join(format!("ftpeach-recursive-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("source")).unwrap();
    let intent = Intent {
        id: uuid::Uuid::new_v4().to_string(),
        source: Endpoint::Local {
            path: root.join("source").to_string_lossy().into_owned(),
        },
        target: Endpoint::Local {
            path: root.join("target").to_string_lossy().into_owned(),
        },
        moving: true,
        overwrite: false,
        skip_existing: false,
        conflict_policy: None,
        resume_from: None,
    };
    (root, intent)
}

/// Walks a test wants cut short right after their next delivered file, and how.
static AFTER_FILE: LazyLock<Mutex<HashMap<String, CancelIntent>>> = LazyLock::new(Default::default);

pub(super) fn after_file(id: &str) {
    let how = AFTER_FILE.lock().unwrap().remove(id);
    if let Some(how) = how {
        cancel(id, how);
    }
}

fn interrupt_after_first_file(intent: &Intent, how: CancelIntent) {
    AFTER_FILE.lock().unwrap().insert(intent.id.clone(), how);
}

/// The next attempt of a paused walk.
fn resumed(previous: &Intent) -> Intent {
    Intent {
        id: uuid::Uuid::new_v4().to_string(),
        resume_from: Some(previous.id.clone()),
        ..previous.clone()
    }
}

/// Every file under `root`, relative with '/' separators, sorted.
/// A copy of two files, `a` and `b`, paused once the first has landed.
async fn copy_paused_after_first_file() -> (std::path::PathBuf, Intent, Sessions) {
    let (root, mut intent) = fixture();
    intent.moving = false;
    for name in ["a", "b"] {
        std::fs::write(root.join("source").join(name), b"original").unwrap();
    }
    let sessions = Sessions::default();
    interrupt_after_first_file(&intent, CancelIntent::Pause);
    assert!(run(&sessions, None, intent.clone()).await.paused);
    (root, intent, sessions)
}

/// Resumes `intent`, answering with the report and the first byte count the
/// resumed walk's row showed.
async fn resume_noting_first_bytes(sessions: &Sessions, intent: &Intent) -> (Report, Option<u64>) {
    let second = resumed(intent);
    let walk_id = second.id.clone();
    let first_shown = Arc::new(Mutex::new(None::<u64>));
    let seen = first_shown.clone();
    let progress = ProgressEmitter::for_tests(move |payload| {
        if payload.id == walk_id
            && payload.status == "progress"
            && let Some(bytes) = payload.bytes
        {
            seen.lock().unwrap().get_or_insert(bytes);
        }
    });
    let report = run(sessions, Some(&progress), second).await;
    let shown = *first_shown.lock().unwrap();
    (report, shown)
}

fn files_under(root: &Path) -> Vec<String> {
    let mut found = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries {
            let path = entry.unwrap().path();
            if path.is_dir() {
                pending.push(path);
            } else {
                found.push(
                    path.strip_prefix(root)
                        .unwrap()
                        .to_string_lossy()
                        .replace('\\', "/"),
                );
            }
        }
    }
    found.sort();
    found
}

#[tokio::test]
async fn skip_merges_missing_files_and_retains_move_source() {
    for moving in [false, true] {
        let (root, mut intent) = fixture();
        intent.moving = moving;
        intent.skip_existing = true;
        std::fs::create_dir_all(root.join("target/nested")).unwrap();
        std::fs::create_dir_all(root.join("source/nested")).unwrap();
        std::fs::write(root.join("source/nested/old"), b"source").unwrap();
        std::fs::write(root.join("source/nested/new"), b"new").unwrap();
        std::fs::write(root.join("target/nested/old"), b"old").unwrap();
        let report = run(&Sessions::default(), None, intent).await;
        assert_eq!(report.ok, !moving);
        assert_eq!(report.skipped, 1);
        assert_eq!(report.completed, 1);
        assert_eq!(
            std::fs::read(root.join("target/nested/old")).unwrap(),
            b"old"
        );
        assert_eq!(
            std::fs::read(root.join("target/nested/new")).unwrap(),
            b"new"
        );
        assert!(root.join("source/nested/old").is_file());
        assert!(root.join("source/nested/new").is_file());
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn skip_says_whether_anything_landed() {
    // An empty folder: made where it was missing, nothing done where it stood.
    for exists in [false, true] {
        let (root, mut intent) = fixture();
        intent.moving = false;
        intent.skip_existing = true;
        if exists {
            std::fs::create_dir_all(root.join("target")).unwrap();
        }
        let report = run(&Sessions::default(), None, intent).await;
        assert!(report.ok);
        assert_eq!(report.landed, usize::from(!exists));
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn walks_share_a_source_that_only_a_move_needs_to_itself() {
    for moving in [false, true] {
        let (root, mut intent) = fixture();
        intent.moving = moving;
        std::fs::write(root.join("source/a"), b"a").unwrap();
        // Another walk sending the same folder somewhere else.
        let other = Reservation::acquire_local(&intent.source.path(""), Access::Read).unwrap();
        let report = run(&Sessions::default(), None, intent).await;
        drop(other);
        if moving {
            assert!(!report.ok);
            assert_eq!(report.errors[0].code, ErrorCode::Busy);
            assert!(root.join("source/a").is_file());
        } else {
            assert!(report.ok, "{:?}", report.errors);
            assert_eq!(std::fs::read(root.join("target/a")).unwrap(), b"a");
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn empty_directories_move_only_after_creation() {
    let (root, intent) = fixture();
    std::fs::create_dir(root.join("source/empty")).unwrap();
    let report = run(&Sessions::default(), None, intent).await;
    assert!(report.ok, "{:?}", report.errors);
    assert_eq!(report.outcome, "complete");
    assert!(root.join("target/empty").is_dir());
    assert!(!root.join("source").exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn partial_copy_and_mkdir_failure_never_delete_source() {
    for directory_failure in [false, true] {
        let (root, intent) = fixture();
        std::fs::write(root.join("source/a"), b"source").unwrap();
        std::fs::write(root.join("source/b"), b"new").unwrap();
        if directory_failure {
            std::fs::write(root.join("target"), b"old").unwrap();
        } else {
            std::fs::create_dir(root.join("target")).unwrap();
            std::fs::write(root.join("target/a"), b"old").unwrap();
        }
        let report = run(&Sessions::default(), None, intent).await;
        assert!(!report.ok);
        assert_eq!(
            report.outcome,
            if directory_failure {
                "failed"
            } else {
                "partial"
            }
        );
        assert_eq!(std::fs::read(root.join("source/a")).unwrap(), b"source");
        assert_eq!(
            std::fs::read(if directory_failure {
                root.join("target")
            } else {
                root.join("target/a")
            })
            .unwrap(),
            b"old"
        );
        assert!(root.join("source/b").is_file());
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn child_destination_is_rejected_before_writes() {
    let (root, mut intent) = fixture();
    intent.target = Endpoint::Local {
        path: root.join("source/child").to_string_lossy().into_owned(),
    };
    let report = run(&Sessions::default(), None, intent).await;
    assert!(!report.ok);
    assert!(!root.join("source/child").exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn cancellation_interrupts_directory_scan() {
    let (root, intent) = fixture();
    for i in 0..1000 {
        std::fs::write(root.join("source").join(i.to_string()), []).unwrap();
    }
    let token = CancellationToken::new();
    let cancel = token.clone();
    let sessions = Sessions::default();
    let scanning = scan(&sessions, &intent.source, true, &token);
    let cancelling = async {
        tokio::task::yield_now().await;
        cancel.cancel();
    };
    let (result, _) = tokio::join!(scanning, cancelling);
    assert_eq!(
        CommandError::from_anyhow(&result.err().unwrap()).code,
        ErrorCode::Cancelled
    );
    assert!(!root.join("target").exists());
    std::fs::remove_dir_all(root).unwrap();
}
#[tokio::test]
async fn cancelled_scan_never_reads_the_source() {
    let token = CancellationToken::new();
    token.cancel();
    let error = scan(
        &Sessions::default(),
        &Endpoint::Local {
            path: "missing".into(),
        },
        true,
        &token,
    )
    .await
    .err()
    .unwrap();
    assert_eq!(CommandError::from_anyhow(&error).code, ErrorCode::Cancelled);
}

#[tokio::test]
async fn cancellation_before_ipc_start_and_depth_limit_preserve_source() {
    let (root, intent) = fixture();
    cancel(&intent.id, CancelIntent::Stop);
    let report = run(&Sessions::default(), None, intent).await;
    assert_eq!(report.errors[0].code, ErrorCode::Cancelled);
    assert!(root.join("source").exists());
    assert!(!root.join("target").exists());
    std::fs::remove_dir_all(root).unwrap();
    let (root, intent) = fixture();
    let mut directory = root.join("source");
    for _ in 0..41 {
        directory.push("d");
        std::fs::create_dir(&directory).unwrap();
    }
    let report = run(&Sessions::default(), None, intent).await;
    assert!(!report.ok);
    assert!(directory.exists());
    assert!(!root.join("target").exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn a_paused_walk_resumes_past_what_it_already_delivered() {
    for moving in [false, true] {
        let (root, mut intent) = fixture();
        intent.moving = moving;
        intent.overwrite = true;
        std::fs::create_dir_all(root.join("source/sub/deep")).unwrap();
        for (name, contents) in [("a", "one"), ("sub/b", "two"), ("sub/deep/c", "three")] {
            std::fs::write(root.join("source").join(name), contents).unwrap();
        }
        let sessions = Sessions::default();
        interrupt_after_first_file(&intent, CancelIntent::Pause);
        let report = run(&sessions, None, intent.clone()).await;
        assert!(report.paused, "{:?}", report.errors);
        let delivered = files_under(&root.join("target"));
        assert_eq!(delivered.len(), 1, "{delivered:?}");
        // The delivered file's source changes while the walk is paused; the
        // resume must bring the new contents over the copy it made itself.
        std::fs::write(
            root.join("source").join(&delivered[0]),
            "changed while paused",
        )
        .unwrap();
        let report = run(&sessions, None, resumed(&intent)).await;
        assert!(report.ok, "{:?}", report.errors);
        assert_eq!(report.completed, 3);
        assert_eq!(
            files_under(&root.join("target")),
            ["a", "sub/b", "sub/deep/c"]
        );
        assert_eq!(
            std::fs::read_to_string(root.join("target").join(&delivered[0])).unwrap(),
            "changed while paused"
        );
        assert_eq!(root.join("source").exists(), !moving);
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn resume_does_not_implicitly_authorize_overwriting_a_delivered_file() {
    let (root, intent, sessions) = copy_paused_after_first_file().await;
    let relative = files_under(&root.join("target"))[0].clone();
    std::fs::write(root.join("source").join(&relative), b"changed source").unwrap();
    let report = run(&sessions, None, resumed(&intent)).await;
    assert!(!report.ok);
    assert_eq!(
        std::fs::read(root.join("target").join(&relative)).unwrap(),
        b"original"
    );
    assert_eq!(
        std::fs::read(root.join("source").join(relative)).unwrap(),
        b"changed source"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn stop_takes_back_only_what_the_walk_created() {
    for pause_first in [false, true] {
        let (root, mut intent) = fixture();
        intent.moving = false;
        intent.overwrite = true;
        std::fs::create_dir_all(root.join("source/old/deep")).unwrap();
        std::fs::create_dir_all(root.join("source/new/deep")).unwrap();
        // "a" is the only top-level file, so the walk delivers it first.
        let sources = ["a", "new/deep/d", "old/deep/c"];
        for name in sources {
            std::fs::write(root.join("source").join(name), format!("new {name}")).unwrap();
        }
        // What the user already had there: a file the walk overwrites, one it
        // never touches, and a folder it merges into.
        std::fs::create_dir_all(root.join("target/old")).unwrap();
        for name in ["a", "keep", "old/keep"] {
            std::fs::write(root.join("target").join(name), "user").unwrap();
        }
        let sessions = Sessions::default();
        interrupt_after_first_file(
            &intent,
            if pause_first {
                CancelIntent::Pause
            } else {
                CancelIntent::Stop
            },
        );
        let report = run(&sessions, None, intent.clone()).await;
        assert_eq!(report.paused, pause_first);
        if pause_first {
            // Nothing is taken back while the walk may still be resumed.
            assert!(root.join("target/new/deep").is_dir());
            discard(&sessions, &intent.id).await.unwrap();
        }
        // Overwritten or not, "a" was the user's before the walk began.
        assert_eq!(files_under(&root.join("target")), ["a", "keep", "old/keep"]);
        assert_eq!(
            std::fs::read_to_string(root.join("target/a")).unwrap(),
            "new a"
        );
        for name in ["keep", "old/keep"] {
            assert_eq!(
                std::fs::read_to_string(root.join("target").join(name)).unwrap(),
                "user"
            );
        }
        assert!(!root.join("target/new").exists());
        assert!(!root.join("target/old/deep").exists());
        assert_eq!(files_under(&root.join("source")), sources);
        for name in sources {
            assert_eq!(
                std::fs::read_to_string(root.join("source").join(name)).unwrap(),
                format!("new {name}")
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn a_resume_cancelled_before_it_starts_still_settles_the_paused_walk() {
    let (root, mut intent) = fixture();
    intent.moving = false;
    for name in ["a", "b"] {
        std::fs::write(root.join("source").join(name), name).unwrap();
    }
    let sessions = Sessions::default();
    interrupt_after_first_file(&intent, CancelIntent::Pause);
    assert!(run(&sessions, None, intent.clone()).await.paused);
    // Paused again before it scanned: the journal passes on to this attempt.
    let second = resumed(&intent);
    cancel(&second.id, CancelIntent::Pause);
    assert!(run(&sessions, None, second.clone()).await.paused);
    assert_eq!(files_under(&root.join("target")).len(), 1);
    // Stopped before it scanned: what the first attempt wrote is taken back.
    let third = resumed(&second);
    cancel(&third.id, CancelIntent::Stop);
    let report = run(&sessions, None, third).await;
    assert!(!report.paused);
    assert_eq!(report.errors[0].code, ErrorCode::Cancelled);
    assert!(!root.join("target").exists());
    std::fs::remove_dir_all(root).unwrap();
}

/// An in-memory server a test can have pause a walk partway into a transfer.
#[derive(Default)]
struct Server {
    omit_modified: AtomicBool,
    dirs: Vec<String>,
    files: HashMap<String, Vec<u8>>,
    /// The folders and files walks have written to it.
    made: Mutex<Vec<String>>,
    written: Mutex<HashMap<String, Vec<u8>>>,
    /// The walk to pause once a transfer has moved this many bytes.
    pause_at: Mutex<Option<(String, u64)>>,
    /// Folders the server refuses to list, as one that is gone.
    refused: Vec<String>,
    /// Stops the walk at `pause_at` instead of pausing it.
    stop_instead: AtomicBool,
    /// Cuts the walk off at `pause_at` just after a file is put in place.
    cut_after_landing: AtomicBool,
    /// Holds an upload at its pause point until the test lets it through.
    pause_gate: Option<Arc<tokio::sync::Notify>>,
    /// Every transfer attempt: the file, and the offset it started from.
    starts: Mutex<Vec<(String, u64)>>,
    /// Holds every listing until the test lets it through.
    list_gate: Option<Arc<ListGate>>,
    disconnects: std::sync::atomic::AtomicUsize,
    lists: std::sync::atomic::AtomicUsize,
    /// Tracks active and peak concurrent downloads for parallel-walk tests.
    active_downloads: std::sync::atomic::AtomicUsize,
    max_active_downloads: std::sync::atomic::AtomicUsize,
    /// Remote paths that fail with a connection error during download.
    fail_files: HashSet<String>,
    /// Optional barrier waited on once each download has written its first chunk.
    download_barrier: Option<Arc<tokio::sync::Barrier>>,
    /// Optional gate holding downloads after writing their first chunk.
    download_hold: Option<Arc<tokio::sync::Notify>>,
    /// Tracks lowercased basenames currently downloading to detect case collisions.
    active_lower_names: Mutex<HashSet<String>>,
    case_collision_seen: AtomicBool,
}

#[derive(Default)]
struct ListGate {
    entered: tokio::sync::Notify,
    open: tokio::sync::Notify,
    /// A listing was dropped before it finished.
    abandoned: AtomicBool,
}

struct Unfinished<'a>(Option<&'a AtomicBool>);

impl Drop for Unfinished<'_> {
    fn drop(&mut self) {
        if let Some(abandoned) = self.0 {
            abandoned.store(true, Ordering::SeqCst);
        }
    }
}

impl Server {
    /// Pauses the walk the test named, once a transfer has come this far.
    fn reached(&self, offset: u64) {
        let pause = self
            .pause_at
            .lock()
            .unwrap()
            .take_if(|(_, at)| offset >= *at);
        if let Some((walk, _)) = pause {
            let how = if self.stop_instead.load(Ordering::SeqCst) {
                CancelIntent::Stop
            } else {
                CancelIntent::Pause
            };
            cancel(&walk, how);
        }
    }

    /// Where a real backend has a step left after putting the file in place,
    /// and a cancel can still cut it off.
    async fn landed(&self) {
        if self.cut_after_landing.load(Ordering::SeqCst) {
            self.reached(u64::MAX);
            std::future::pending::<()>().await;
        }
    }

    fn move_file(&self, from: &str, to: &str) -> crate::protocol::BackendResult<()> {
        let mut written = self.written.lock().unwrap();
        let bytes = written
            .remove(from)
            .ok_or_else(|| anyhow::anyhow!("{from} is gone"))?;
        written.insert(to.to_owned(), bytes);
        Ok(())
    }
}

struct FakeBackend(Arc<Server>);

fn listed(name: &str, is_directory: bool, size: u64) -> crate::protocol::EntryInfo {
    crate::protocol::EntryInfo {
        name: name.into(),
        is_directory,
        size,
        modified_at: Some("2024-01-01T00:00:00+00:00".into()),
        modified_at_precision: Some(crate::protocol::TimestampPrecision::Exact),
        permissions: None,
        owner: None,
        group: None,
    }
}

#[async_trait::async_trait]
impl crate::protocol::ProtocolBackend for FakeBackend {
    async fn connect(
        &mut self,
        _: &crate::protocol::config::ConnectionConfig,
    ) -> crate::protocol::BackendResult<()> {
        Ok(())
    }
    async fn disconnect(&mut self) -> crate::protocol::BackendResult<()> {
        self.0.disconnects.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn is_connected(&self) -> bool {
        true
    }
    fn set_log_sink(
        &mut self,
        _: Option<Arc<dyn Fn(crate::protocol::LogText, crate::protocol::LogKind) + Send + Sync>>,
    ) {
    }
    async fn list(
        &mut self,
        path: &str,
    ) -> crate::protocol::BackendResult<Vec<crate::protocol::EntryInfo>> {
        self.0.lists.fetch_add(1, Ordering::SeqCst);
        anyhow::ensure!(
            !self.0.refused.iter().any(|gone| gone == path),
            "550 {path}: no such folder"
        );
        if let Some(gate) = &self.0.list_gate {
            let mut unfinished = Unfinished(Some(&gate.abandoned));
            gate.entered.notify_one();
            gate.open.notified().await;
            unfinished.0 = None;
        }
        let name_in = |full: &str| {
            full.rsplit_once('/')
                .filter(|(parent, _)| *parent == path)
                .map(|(_, name)| name.to_owned())
        };
        let made = self.0.made.lock().unwrap().clone();
        let written = self.0.written.lock().unwrap().clone();
        let mut entries = Vec::new();
        for directory in self.0.dirs.iter().chain(&made) {
            if let Some(name) = name_in(directory) {
                entries.push(listed(&name, true, 0));
            }
        }
        for (file, bytes) in self.0.files.iter().chain(&written) {
            if let Some(name) = name_in(file) {
                entries.push(listed(&name, false, bytes.len() as u64));
            }
        }
        if self.0.omit_modified.load(Ordering::SeqCst) {
            for entry in &mut entries {
                entry.modified_at = None;
            }
        }
        Ok(entries)
    }
    async fn mkdir(&mut self, path: &str) -> crate::protocol::BackendResult<()> {
        self.0.made.lock().unwrap().push(path.to_owned());
        Ok(())
    }
    async fn create_file(&mut self, _: &str) -> crate::protocol::BackendResult<()> {
        unreachable!()
    }
    async fn remove(&mut self, path: &str, is_dir: bool) -> crate::protocol::BackendResult<()> {
        if is_dir {
            self.0.made.lock().unwrap().retain(|made| made != path);
        } else {
            self.0.written.lock().unwrap().remove(path);
        }
        Ok(())
    }
    async fn rename(&mut self, from: &str, to: &str) -> crate::protocol::BackendResult<()> {
        self.0.move_file(from, to)?;
        self.0.landed().await;
        Ok(())
    }
    async fn rename_no_replace(
        &mut self,
        from: &str,
        to: &str,
    ) -> crate::protocol::BackendResult<()> {
        anyhow::ensure!(
            !self.0.written.lock().unwrap().contains_key(to),
            "{to} exists"
        );
        self.0.move_file(from, to)?;
        self.0.landed().await;
        Ok(())
    }
    async fn known_size(&mut self, path: &str) -> Option<u64> {
        let written = self.0.written.lock().unwrap();
        Some(
            self.0
                .files
                .get(path)
                .or_else(|| written.get(path))
                .map_or(0, |bytes| bytes.len() as u64),
        )
    }
    async fn read_range(
        &mut self,
        path: &str,
        at: u64,
        len: usize,
    ) -> crate::protocol::BackendResult<Vec<u8>> {
        let written = self.0.written.lock().unwrap();
        let bytes = written.get(path).map(Vec::as_slice).unwrap_or_default();
        let at = (at as usize).min(bytes.len());
        Ok(bytes[at..(at + len).min(bytes.len())].to_vec())
    }
    /// Appends to what the server already holds on a resume, as SFTP and FTP do.
    async fn upload(
        &mut self,
        local: &Path,
        remote: &str,
        resume: bool,
        progress: crate::protocol::ProgressSink,
    ) -> crate::protocol::BackendResult<()> {
        let bytes = tokio::fs::read(local).await?;
        let size = bytes.len() as u64;
        let start = if resume {
            let written = self.0.written.lock().unwrap();
            written.get(remote).map_or(0, |held| held.len() as u64)
        } else {
            0
        };
        self.0
            .starts
            .lock()
            .unwrap()
            .push((remote.to_owned(), start));
        self.0
            .written
            .lock()
            .unwrap()
            .entry(remote.to_owned())
            .or_default()
            .truncate(start as usize);
        if start > 0 {
            // Waits on a worker reconnecting after the pause, as a resumed
            // download does.
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        let mut offset = start;
        for chunk in bytes[start as usize..].chunks(1024) {
            self.0
                .written
                .lock()
                .unwrap()
                .entry(remote.to_owned())
                .or_default()
                .extend_from_slice(chunk);
            offset += chunk.len() as u64;
            progress(crate::protocol::ProgressInfo::Progress {
                bytes: offset,
                total: size,
            });
            let pauses_here = self
                .0
                .pause_at
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|(_, at)| offset >= *at);
            if pauses_here && let Some(gate) = &self.0.pause_gate {
                // Bounded, so a walk that never reports fails the test's own
                // assertion instead of hanging it.
                let _ = tokio::time::timeout(Duration::from_secs(5), gate.notified()).await;
            }
            self.0.reached(offset);
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        Ok(())
    }
    /// Keeps a resumable partial the way every real protocol does.
    async fn download(
        &mut self,
        remote: &str,
        local: &Path,
        resume: bool,
        progress: crate::protocol::ProgressSink,
    ) -> crate::protocol::BackendResult<()> {
        use crate::protocol::transfer_file;
        use tokio::io::{AsyncSeekExt, AsyncWriteExt};
        if self.0.fail_files.contains(remote) {
            return Err(crate::protocol::fail(
                ErrorCode::ConnectionLost,
                "simulated worker disconnect",
            ));
        }
        struct ActiveDownloadGuard {
            server: Arc<Server>,
            lower_name: String,
        }
        impl Drop for ActiveDownloadGuard {
            fn drop(&mut self) {
                self.server.active_downloads.fetch_sub(1, Ordering::SeqCst);
                self.server
                    .active_lower_names
                    .lock()
                    .unwrap()
                    .remove(&self.lower_name);
            }
        }
        let lower_name = remote
            .rsplit('/')
            .next()
            .unwrap_or(remote)
            .to_ascii_lowercase();
        if !self
            .0
            .active_lower_names
            .lock()
            .unwrap()
            .insert(lower_name.clone())
        {
            self.0.case_collision_seen.store(true, Ordering::SeqCst);
        }
        let active = self.0.active_downloads.fetch_add(1, Ordering::SeqCst) + 1;
        self.0
            .max_active_downloads
            .fetch_max(active, Ordering::SeqCst);
        let _active_guard = ActiveDownloadGuard {
            server: self.0.clone(),
            lower_name,
        };
        let bytes = self.0.files[remote].clone();
        let size = bytes.len() as u64;
        let source = transfer_file::SourceIdentity {
            endpoint: "fake".into(),
            remote_path: remote.into(),
            size: Some(size),
            version: Some("v1".into()),
        };
        let (partial, start) = transfer_file::prepare(
            local,
            resume,
            source,
            crate::local_fs::provenance::Origin::for_url("sftp://files.example.com", remote),
        )
        .await?;
        self.0
            .starts
            .lock()
            .unwrap()
            .push((remote.to_owned(), start));
        if start > 0 {
            // A real resume first waits on a worker reconnecting after the
            // pause, which is all the while the walk's row has to show.
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        let mut file = tokio::fs::File::from_std(transfer_file::open_artifact(&partial, false)?);
        file.seek(std::io::SeekFrom::Start(start)).await?;
        let mut offset = start;
        for chunk in bytes[start as usize..].chunks(1024) {
            file.write_all(chunk).await?;
            file.flush().await?;
            offset += chunk.len() as u64;
            progress(crate::protocol::ProgressInfo::Progress {
                bytes: offset,
                total: size,
            });
            self.0.reached(offset);
            if offset == start + chunk.len() as u64 {
                if let Some(barrier) = &self.0.download_barrier {
                    barrier.wait().await;
                }
                if let Some(hold) = &self.0.download_hold {
                    hold.notified().await;
                }
            }
            // Where a real transfer waits on the network, and a cancel lands.
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        drop(file);
        transfer_file::commit(&partial, local, None).await?;
        self.0.landed().await;
        Ok(())
    }
    async fn download_to_writer(
        &mut self,
        path: &str,
        writer: &mut (dyn tokio::io::AsyncWrite + Unpin + Send),
    ) -> crate::protocol::BackendResult<()> {
        use tokio::io::AsyncWriteExt;
        let bytes = self
            .0
            .files
            .get(path)
            .cloned()
            .or_else(|| self.0.written.lock().unwrap().get(path).cloned())
            .unwrap();
        writer.write_all(&bytes).await?;
        Ok(())
    }
    async fn upload_from_reader(
        &mut self,
        reader: &mut (dyn tokio::io::AsyncRead + Unpin + Send),
        path: &str,
    ) -> crate::protocol::BackendResult<()> {
        use tokio::io::AsyncReadExt;
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        self.0.written.lock().unwrap().insert(path.into(), bytes);
        Ok(())
    }
}

/// A live session over `server`, reached through `Sessions` as a real one is.
async fn serve(server: &Arc<Server>) -> (Sessions, String) {
    serve_limited(server, Arc::default()).await
}

/// As [`serve`], with transfers counted against `limiter`.
async fn serve_limited(
    server: &Arc<Server>,
    limiter: Arc<crate::transfer::concurrency_limiter::ConcurrencyLimiter>,
) -> (Sessions, String) {
    serve_pool(server, 1, limiter).await
}

async fn install_pool(
    sessions: &Sessions,
    connection_id: &str,
    server: &Arc<Server>,
    workers: usize,
    limiter: Arc<crate::transfer::concurrency_limiter::ConcurrencyLimiter>,
) {
    use crate::transfer::transfer_pool::{BoxBackend, PoolSize, TransferPool};
    let factory_server = server.clone();
    let pool = TransferPool::new(
        Arc::new(move || {
            let server = factory_server.clone();
            Box::pin(async move { Ok(Box::new(FakeBackend(server)) as BoxBackend) })
        }),
        PoolSize::Fixed(workers),
    )
    .with_limiter(limiter);
    let slot = sessions.slot_for(connection_id);
    sessions.register_pool(connection_id, &slot, pool.clone());
    sessions.register_metadata(
        connection_id,
        &slot,
        crate::session::SessionMeta {
            server: connection_id.to_owned(),
            origin_base: String::new(),
            browse_timeout_ms: 1_000,
        },
    );
    *slot.lock().await = Some(crate::session::Session {
        browse_client: Box::new(FakeBackend(server.clone())),
        server: connection_id.to_owned(),
        origin_base: String::new(),
        transfer_pool: pool,
        browse_timeout_ms: 1_000,
        browse_config: None,
    });
}

async fn serve_pool(
    server: &Arc<Server>,
    workers: usize,
    limiter: Arc<crate::transfer::concurrency_limiter::ConcurrencyLimiter>,
) -> (Sessions, String) {
    let sessions = Sessions::default();
    let connection_id = uuid::Uuid::new_v4().to_string();
    install_pool(&sessions, &connection_id, server, workers, limiter).await;
    (sessions, connection_id)
}

#[tokio::test]
async fn stopping_a_remote_scan_keeps_the_browse_connection() {
    let gate = Arc::new(ListGate::default());
    let server = Arc::new(Server {
        dirs: vec!["/src/sub".into()],
        list_gate: Some(gate.clone()),
        ..Server::default()
    });
    let (sessions, connection_id) = serve(&server).await;
    let endpoint = Endpoint::Remote {
        path: "/src".into(),
        connection_id: connection_id.clone(),
    };
    let token = tokio_util::sync::CancellationToken::new();
    let browse_free_during_scan = Arc::new(AtomicBool::new(false));
    let browse_free = browse_free_during_scan.clone();
    let (result, ()) = tokio::join!(
        super::io::listing(&sessions, &endpoint, "", &token),
        async {
            gate.entered.notified().await;
            // Remote scans run on the transfer pool, so the pane's browse
            // connection stays unlocked and usable throughout the scan.
            let slot = sessions.lookup_slot(&connection_id);
            if let Ok(guard) = slot.try_lock()
                && let Some(session) = guard.as_ref()
            {
                browse_free.store(session.browse_client.is_connected(), Ordering::SeqCst);
            }
            token.cancel();
        }
    );
    let Err(error) = result else {
        panic!("a stopped scan must not hand back its listing");
    };
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&error).code,
        ErrorCode::Cancelled
    );
    assert!(
        browse_free_during_scan.load(Ordering::SeqCst),
        "browse_client must stay unlocked and connected while a remote scan runs"
    );
    let slot = sessions.lookup_slot(&connection_id);
    let guard = slot.lock().await;
    assert!(
        guard.as_ref().unwrap().browse_client.is_connected(),
        "stopping a remote scan must not disconnect browse_client"
    );
}

/// A folder the server refuses to list costs the listing, not the pane's
/// connection.
#[tokio::test]
async fn a_refused_listing_keeps_the_browse_connection() {
    let server = Arc::new(Server {
        refused: vec!["/gone".into()],
        ..Server::default()
    });
    let (sessions, connection_id) = serve(&server).await;
    let endpoint = Endpoint::Remote {
        path: "/gone".into(),
        connection_id,
    };
    let token = tokio_util::sync::CancellationToken::new();
    assert!(
        super::io::listing(&sessions, &endpoint, "", &token)
            .await
            .is_err()
    );
    assert_eq!(server.disconnects.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn remote_directions_reject_changed_missing_or_directory_destinations_on_resume() {
    for (remote_source, remote_target) in [(false, true), (true, false), (true, true)] {
        for change in ["removed", "modified", "directory"] {
            let (root, mut intent) = fixture();
            intent.moving = false;
            for name in ["a", "b"] {
                std::fs::write(root.join("source").join(name), b"original").unwrap();
            }
            let server = Arc::new(Server {
                dirs: vec!["/src".into()],
                files: HashMap::from([
                    ("/src/a".into(), b"original".to_vec()),
                    ("/src/b".into(), b"original".to_vec()),
                ]),
                ..Server::default()
            });
            let (sessions, connection_id) = serve(&server).await;
            if remote_source {
                intent.source = Endpoint::Remote {
                    path: "/src".into(),
                    connection_id: connection_id.clone(),
                };
            }
            if remote_target {
                let (other, other_id) = serve(&server).await;
                *sessions.slot_for(&other_id).lock().await =
                    other.slot_for(&other_id).lock().await.take();
                intent.target = Endpoint::Remote {
                    path: "/dst".into(),
                    connection_id: other_id,
                };
            }
            let progress = ProgressEmitter::for_tests(|_| {});
            interrupt_after_first_file(&intent, CancelIntent::Pause);
            let report = run(&sessions, Some(&progress), intent.clone()).await;
            assert!(
                report.paused,
                "{remote_source}/{remote_target}: {:?}",
                report.errors
            );
            if remote_target {
                let mut files = server.written.lock().unwrap();
                let path = files
                    .keys()
                    .find(|path| path.starts_with("/dst/"))
                    .unwrap()
                    .clone();
                files.remove(&path);
                if change == "modified" {
                    files.insert(path, b"external replacement".to_vec());
                } else if change == "directory" {
                    server.made.lock().unwrap().push(path);
                }
            } else {
                let path = root
                    .join("target")
                    .join(&files_under(&root.join("target"))[0]);
                std::fs::remove_file(&path).unwrap();
                if change == "modified" {
                    std::fs::write(path, b"external replacement").unwrap();
                } else if change == "directory" {
                    std::fs::create_dir(path).unwrap();
                }
            }
            let report = run(&sessions, Some(&progress), resumed(&intent)).await;
            assert!(!report.ok, "{remote_source}/{remote_target}/{change}");
            assert_eq!(report.errors[0].code, ErrorCode::IntegrityMismatch);
            std::fs::remove_dir_all(root).unwrap();
        }
    }
}

#[tokio::test]
async fn copy_delete_moves_with_remote_endpoints_are_rejected_before_writes() {
    for remote_source in [false, true] {
        let (root, mut intent) = fixture();
        let server = Arc::new(Server::default());
        let (sessions, connection_id) = serve(&server).await;
        let remote = Endpoint::Remote {
            connection_id,
            path: "/remote".into(),
        };
        if remote_source {
            intent.source = remote;
        } else {
            intent.target = remote;
        }
        let report = run(&sessions, None, intent).await;
        assert!(!report.ok);
        assert_eq!(report.errors[0].code, ErrorCode::IntegrityMismatch);
        assert!(server.made.lock().unwrap().is_empty());
        assert!(server.written.lock().unwrap().is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }
}

/// A copy of the server's `/src` into `root/target`.
async fn download_of_src(server: &Arc<Server>, root: &Path) -> (Sessions, Intent) {
    let (sessions, connection_id) = serve(server).await;
    let intent = Intent {
        id: uuid::Uuid::new_v4().to_string(),
        source: Endpoint::Remote {
            path: "/src".into(),
            connection_id,
        },
        target: Endpoint::Local {
            path: root.join("target").to_string_lossy().into_owned(),
        },
        moving: false,
        overwrite: false,
        skip_existing: false,
        conflict_policy: None,
        resume_from: None,
    };
    (sessions, intent)
}

#[tokio::test]
async fn observed_download_publishes_only_committed_files_before_stop_rolls_back_work() {
    let root = std::env::temp_dir().join(format!("ftpeach-observed-{}", uuid::Uuid::new_v4()));
    let server = Arc::new(Server {
        dirs: vec!["/src".into()],
        files: HashMap::from([
            ("/src/a".into(), b"complete a".to_vec()),
            ("/src/b".into(), b"complete b".to_vec()),
        ]),
        ..Server::default()
    });
    let (sessions, intent) = download_of_src(&server, &root).await;
    std::fs::create_dir_all(root.join("published")).unwrap();
    let listed = Arc::new(Mutex::new(Vec::new()));
    let delivered = Arc::new(Mutex::new(Vec::new()));
    let observer = {
        let root = root.clone();
        let id = intent.id.clone();
        let listed = listed.clone();
        let delivered = delivered.clone();
        Arc::new(move |event: Delivery<'_>| -> Result<()> {
            match event {
                Delivery::Listed(entries) => *listed.lock().unwrap() = entries.to_vec(),
                Delivery::File(relative) => {
                    std::fs::hard_link(
                        root.join("target").join(relative),
                        root.join("published").join(relative),
                    )?;
                    delivered.lock().unwrap().push(relative.to_owned());
                    cancel(&id, CancelIntent::Stop);
                }
            }
            Ok(())
        })
    };
    let progress = ProgressEmitter::for_tests(|_| {});
    let report = run_observed(&sessions, Some(&progress), intent, Some(observer)).await;
    assert!(!report.ok);
    assert_eq!(report.completed, 1, "{:?}", report.errors);
    assert!(
        listed
            .lock()
            .unwrap()
            .iter()
            .any(|entry| entry.relative == "b")
    );
    let delivered = delivered.lock().unwrap();
    assert_eq!(delivered.len(), 1);
    let name = &delivered[0];
    assert_eq!(
        std::fs::read(root.join("published").join(name)).unwrap(),
        server.files[&format!("/src/{name}")]
    );
    assert!(
        !root.join("target").exists(),
        "Stop must still clean up private work"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn publication_failure_aborts_before_copying_or_deleting_the_source() {
    let (root, intent) = fixture();
    std::fs::write(root.join("source/a"), b"original").unwrap();
    let report = run_observed(
        &Sessions::default(),
        None,
        intent,
        Some(Arc::new(|_| anyhow::bail!("Publication refused"))),
    )
    .await;
    assert!(!report.ok);
    assert!(report.errors.iter().any(|error| {
        error
            .details
            .as_deref()
            .is_some_and(|text| text.contains("Publication refused"))
    }));
    assert_eq!(std::fs::read(root.join("source/a")).unwrap(), b"original");
    assert!(!root.join("target").exists());
    std::fs::remove_dir_all(root).unwrap();
}

/// A walk whose next file waits for a transfer slot reads Queued, not as if
/// it were already at work.
/// A server whose one transfer slot is taken until the permit returned drops.
async fn serve_busy(
    server: &Arc<Server>,
) -> (
    Sessions,
    String,
    Arc<crate::transfer::concurrency_limiter::Permit>,
) {
    let limiter = Arc::new(crate::transfer::concurrency_limiter::ConcurrencyLimiter::default());
    limiter.set_limit(1);
    let busy = limiter.try_acquire().unwrap();
    let (sessions, connection_id) = serve_limited(server, limiter).await;
    (sessions, connection_id, busy)
}

/// What a walk's row was told: its status and the file it named.
type Told = Arc<Mutex<Vec<(&'static str, Option<FolderFile>)>>>;

/// Runs a walk, keeping what its row is told.
fn watch(sessions: Sessions, intent: Intent) -> (tokio::task::JoinHandle<Report>, Told) {
    let told = Told::default();
    let (log, walk_id) = (told.clone(), intent.id.clone());
    let progress = ProgressEmitter::for_tests(move |payload| {
        if payload.id == walk_id {
            log.lock().unwrap().push((payload.status, payload.file));
        }
    });
    let walk = tokio::spawn(async move { run(&sessions, Some(&progress), intent).await });
    (walk, told)
}

async fn wait_until(told: &Told, done: impl Fn(&[(&'static str, Option<FolderFile>)]) -> bool) {
    let waited = async {
        loop {
            let finished = done(&told.lock().unwrap());
            if finished {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(5), waited)
        .await
        .expect("the row is told in time");
}

/// The last file the row named.
fn named(told: &Told) -> Option<FolderFile> {
    told.lock()
        .unwrap()
        .iter()
        .rev()
        .find_map(|(_, file)| file.clone())
}

fn only_file_a() -> Option<FolderFile> {
    Some(FolderFile {
        number: 1,
        count: 1,
        path: "a".into(),
    })
}

#[tokio::test]
async fn a_walk_waiting_for_a_slot_reads_queued() {
    let root = std::env::temp_dir().join(format!("ftpeach-recursive-{}", uuid::Uuid::new_v4()));
    let server = Arc::new(Server {
        dirs: vec!["/src".into()],
        files: HashMap::from([("/src/a".to_owned(), b"small".to_vec())]),
        ..Server::default()
    });
    let (sessions, connection_id, busy) = serve_busy(&server).await;
    let (_, mut intent) = download_of_src(&server, &root).await;
    intent.source = Endpoint::Remote {
        path: "/src".into(),
        connection_id,
    };
    let (walk, told) = watch(sessions, intent);
    // A wait that follows the walk's start is shown once it has lasted a while.
    wait_until(&told, |told| {
        told.last().is_some_and(|(status, _)| *status == "queued")
    })
    .await;
    // The row names the file that waits, and how far through the folder it is.
    assert_eq!(named(&told), only_file_a());
    drop(busy);
    assert!(walk.await.unwrap().ok);
    assert_eq!(
        told.lock().unwrap().last().map(|(status, _)| *status),
        Some("done")
    );
    std::fs::remove_dir_all(root).unwrap();
}

/// An upload waits for its turn while it makes its folders on the server,
/// before any file: the row already names the file it will start with.
#[tokio::test]
async fn an_upload_waiting_to_make_its_folders_names_its_first_file() {
    let (root, mut intent) = fixture();
    intent.moving = false;
    std::fs::write(root.join("source/a"), b"small").unwrap();
    let server = Arc::new(Server {
        dirs: vec!["/dst".into()],
        ..Server::default()
    });
    let (sessions, connection_id, busy) = serve_busy(&server).await;
    intent.target = Endpoint::Remote {
        path: "/dst/up".into(),
        connection_id,
    };
    let (walk, told) = watch(sessions, intent);
    wait_until(&told, |told| told.iter().any(|(_, file)| file.is_some())).await;
    assert!(!walk.is_finished(), "named while it waits");
    assert_eq!(named(&told), only_file_a());
    drop(busy);
    let report = walk.await.unwrap();
    assert!(report.ok, "{:?}", report.errors);
    std::fs::remove_dir_all(root).unwrap();
}

/// Folders deeper than Windows' classic 260-character path limit download
/// like any other.
#[tokio::test]
async fn a_download_past_the_classic_path_limit_lands() {
    let root = std::env::temp_dir().join(format!("ftpeach-recursive-{}", uuid::Uuid::new_v4()));
    let mut dirs = vec!["/src".to_owned()];
    for level in 1..=40 {
        dirs.push(format!("{}/level-{level:02}", dirs.last().unwrap()));
    }
    let deepest = format!("{}/file.txt", dirs.last().unwrap());
    let server = Arc::new(Server {
        dirs,
        files: HashMap::from([(deepest.clone(), b"deep".to_vec())]),
        ..Server::default()
    });
    let (sessions, intent) = download_of_src(&server, &root).await;
    let landed = Path::new(&intent.target.path(deepest.trim_start_matches("/src/"))).to_owned();
    assert!(landed.as_os_str().len() > 260);
    let progress = ProgressEmitter::for_tests(|_| {});
    let report = run(&sessions, Some(&progress), intent).await;
    assert!(report.ok, "{:?}", report.errors);
    assert_eq!(std::fs::read(&landed).unwrap(), b"deep");
    std::fs::remove_dir_all(root).unwrap();
}

/// A single file stopped partway leaves nothing behind; paused, it keeps its
/// partial until a stop comes after all.
#[tokio::test]
async fn a_stopped_single_download_leaves_nothing_behind() {
    use crate::application::transfer_service::{transfer_cancel, transfer_download};
    for pause_first in [false, true] {
        let root = std::env::temp_dir().join(format!("ftpeach-recursive-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let server = Arc::new(Server {
            files: HashMap::from([("/big".to_owned(), vec![7; 256 * 1024])]),
            ..Server::default()
        });
        let (sessions, connection_id) = serve(&server).await;
        let started = Arc::new(tokio::sync::Notify::new());
        let progress = ProgressEmitter::for_tests({
            let started = started.clone();
            move |payload| {
                if payload.status == "progress" && payload.bytes.is_some_and(|bytes| bytes > 0) {
                    started.notify_one();
                }
            }
        });
        let id = uuid::Uuid::new_v4().to_string();
        let download = transfer_download(
            &sessions,
            &progress,
            connection_id.clone(),
            id.clone(),
            "/big".into(),
            root.join("big").to_string_lossy().into_owned(),
            true,
            None,
        );
        let cancelling = async {
            started.notified().await;
            let how = if pause_first {
                CancelIntent::Pause
            } else {
                CancelIntent::Stop
            };
            transfer_cancel(&sessions, connection_id.clone(), id.clone(), how)
                .await
                .unwrap();
        };
        let (result, ()) = tokio::join!(download, cancelling);
        assert!(result.is_err());
        let left = || std::fs::read_dir(&root).unwrap().count();
        if pause_first {
            assert_eq!(left(), 2, "the pause keeps the partial and its record");
            transfer_cancel(&sessions, connection_id, id, CancelIntent::Stop)
                .await
                .unwrap();
        }
        assert_eq!(left(), 0, "pause first: {pause_first}");
        std::fs::remove_dir_all(root).unwrap();
    }
}

/// Stopped partway into a file, straight away or once paused, a download
/// takes back the partial it was writing along with the folders it made.
#[tokio::test]
async fn a_stopped_download_takes_back_its_partial() {
    for stop_while_running in [true, false] {
        let root = std::env::temp_dir().join(format!("ftpeach-recursive-{}", uuid::Uuid::new_v4()));
        let server = Arc::new(Server {
            dirs: vec!["/src".into(), "/src/sub".into()],
            files: HashMap::from([("/src/sub/big".to_owned(), vec![7; 64 * 1024])]),
            stop_instead: AtomicBool::new(stop_while_running),
            ..Server::default()
        });
        let (sessions, intent) = download_of_src(&server, &root).await;
        *server.pause_at.lock().unwrap() = Some((intent.id.clone(), 16 * 1024));
        let told = Arc::new(Mutex::new(Vec::new()));
        let progress = ProgressEmitter::for_tests({
            let told = told.clone();
            let id = intent.id.clone();
            move |payload| {
                if payload.id == id {
                    told.lock().unwrap().push(payload);
                }
            }
        });
        let report = run(&sessions, Some(&progress), intent.clone()).await;
        {
            let told = told.lock().unwrap();
            let total = told.iter().rev().find_map(|payload| payload.total);
            let bytes = told.iter().rev().find_map(|payload| payload.bytes);
            assert_eq!(total, Some(64 * 1024));
            assert!(
                bytes.is_some_and(|bytes| (16 * 1024..64 * 1024).contains(&bytes)),
                "cancelling the first file lost its partial progress: {bytes:?}"
            );
        }
        if stop_while_running {
            assert!(
                report
                    .errors
                    .iter()
                    .all(|error| error.code != ErrorCode::CleanupIncomplete),
                "{:?}",
                report.errors
            );
        } else {
            assert!(report.paused, "{:?}", report.errors);
            discard(&sessions, &intent.id).await.unwrap();
        }
        assert!(!root.join("target").exists(), "{stop_while_running}");
        let _ = std::fs::remove_dir_all(root);
    }
}

#[tokio::test]
async fn a_paused_download_carries_on_from_its_partial() {
    let root = std::env::temp_dir().join(format!("ftpeach-recursive-{}", uuid::Uuid::new_v4()));
    let big: Vec<u8> = (0..64 * 1024).map(|index| (index % 251) as u8).collect();
    let server = Arc::new(Server {
        dirs: vec!["/src".into(), "/src/sub".into()],
        files: HashMap::from([
            ("/src/a".to_owned(), b"small".to_vec()),
            ("/src/sub/big".to_owned(), big.clone()),
        ]),
        ..Server::default()
    });
    let (sessions, intent) = download_of_src(&server, &root).await;
    const PAUSE_AT: u64 = 16 * 1024;
    *server.pause_at.lock().unwrap() = Some((intent.id.clone(), PAUSE_AT));
    let quiet = ProgressEmitter::for_tests(|_| {});
    let report = run(&sessions, Some(&quiet), intent.clone()).await;
    assert!(report.paused, "{:?}", report.errors);
    let (report, shown) = resume_noting_first_bytes(&sessions, &intent).await;
    assert!(report.ok, "{:?}", report.errors);
    // The row carries on from the partial too, rather than dropping back to
    // the one small file finished before it.
    let shown = shown.expect("the resumed walk reports progress");
    assert!(
        shown >= PAUSE_AT + 5,
        "the resumed row dropped back to {shown}"
    );
    let starts = server.starts.lock().unwrap().clone();
    let from = |file: &str| -> Vec<u64> {
        starts
            .iter()
            .filter(|(path, _)| path == file)
            .map(|(_, start)| *start)
            .collect()
    };
    assert_eq!(
        from("/src/a"),
        [0],
        "a delivered file is never fetched again"
    );
    let big_starts = from("/src/sub/big");
    assert_eq!(big_starts.len(), 2, "{starts:?}");
    assert!(
        big_starts[1] >= PAUSE_AT,
        "the resumed download started over: {starts:?}"
    );
    assert_eq!(std::fs::read(root.join("target/sub/big")).unwrap(), big);
    // Neither a resume record nor a partial outlives a finished download.
    assert_eq!(files_under(&root.join("target")), ["a", "sub/big"]);
    std::fs::remove_dir_all(root).unwrap();
}

/// Joined to the folder being downloaded into, a name that starts with a
/// drive leaves that folder for the drive's current directory. The drive here
/// is the test's own, so a download that got through lands where the test
/// can see it and take it back.
#[cfg(windows)]
#[tokio::test]
async fn a_listed_name_that_reads_as_a_drive_is_refused_before_anything_is_written() {
    let elsewhere = std::env::current_dir().unwrap();
    let drive = elsewhere.to_string_lossy()[..2].to_owned();
    for as_folder in [false, true] {
        let root = std::env::temp_dir().join(format!("ftpeach-recursive-{}", uuid::Uuid::new_v4()));
        let stray = format!("ftpeach-stray-{}", uuid::Uuid::new_v4());
        let listed = format!("/src/{drive}{stray}");
        let server = Arc::new(if as_folder {
            Server {
                dirs: vec!["/src".into(), listed.clone()],
                files: HashMap::from([(format!("{listed}/inner"), b"x".to_vec())]),
                ..Server::default()
            }
        } else {
            Server {
                dirs: vec!["/src".into()],
                files: HashMap::from([(listed, b"x".to_vec())]),
                ..Server::default()
            }
        });
        let (sessions, intent) = download_of_src(&server, &root).await;
        let quiet = ProgressEmitter::for_tests(|_| {});
        let report = run(&sessions, Some(&quiet), intent).await;
        let escaped = elsewhere.join(&stray);
        let landed = escaped.exists();
        let _ = std::fs::remove_dir_all(&escaped);
        let _ = std::fs::remove_file(&escaped);
        assert!(!landed, "written outside the target: {}", escaped.display());
        assert!(!report.ok);
        assert_eq!(
            report.errors[0].code,
            ErrorCode::InvalidFileName,
            "{:?}",
            report.errors
        );
        assert!(!root.join("target").exists());
    }
}

const UPLOAD_PAUSE_AT: u64 = 16 * 1024;

/// Uploads a local folder of one small file and one big one into `folder` on
/// `server`, pausing partway into the big one. Tests run side by side and a
/// destination is leased process-wide, so each needs a folder of its own.
async fn paused_upload(
    server: &Arc<Server>,
    progress: &ProgressEmitter,
    folder: &str,
) -> (std::path::PathBuf, Sessions, Intent, Vec<u8>) {
    let root = std::env::temp_dir().join(format!("ftpeach-recursive-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("source/sub")).unwrap();
    std::fs::write(root.join("source/a"), b"small").unwrap();
    let big: Vec<u8> = (0..64 * 1024).map(|index| (index % 251) as u8).collect();
    std::fs::write(root.join("source/sub/big"), &big).unwrap();
    let (sessions, connection_id) = serve(server).await;
    let intent = Intent {
        id: uuid::Uuid::new_v4().to_string(),
        source: Endpoint::Local {
            path: root.join("source").to_string_lossy().into_owned(),
        },
        target: Endpoint::Remote {
            path: folder.into(),
            connection_id,
        },
        moving: false,
        overwrite: false,
        skip_existing: false,
        conflict_policy: None,
        resume_from: None,
    };
    *server.pause_at.lock().unwrap() = Some((intent.id.clone(), UPLOAD_PAUSE_AT));
    let report = run(&sessions, Some(progress), intent.clone()).await;
    assert!(report.paused, "{:?}", report.errors);
    (root, sessions, intent, big)
}

/// Another transfer's working files stay where they are; the folder goes
/// without them.
#[tokio::test]
async fn a_folder_goes_without_other_transfers_working_files() {
    let (root, mut intent) = fixture();
    intent.moving = false;
    std::fs::write(root.join("source/a"), b"keep").unwrap();
    std::fs::write(root.join("source/a.ftpeach-resume.json"), b"{}").unwrap();
    for suffix in ["part", "json"] {
        let name = format!(".ftpeach-{}.{suffix}", uuid::Uuid::new_v4());
        std::fs::write(root.join("source").join(name), b"half").unwrap();
    }
    let report = run(&Sessions::default(), None, intent.clone()).await;
    assert!(report.ok, "{:?}", report.errors);
    assert_eq!(files_under(&root.join("target")), ["a"]);
    // A move empties the folder, so it takes them along.
    std::fs::remove_dir_all(root.join("target")).unwrap();
    let report = run(
        &Sessions::default(),
        None,
        Intent {
            id: uuid::Uuid::new_v4().to_string(),
            moving: true,
            ..intent
        },
    )
    .await;
    assert!(report.ok, "{:?}", report.errors);
    assert!(!root.join("source").exists());
    assert_eq!(files_under(&root.join("target")).len(), 4);
    std::fs::remove_dir_all(root).unwrap();
}

/// A folder of many files goes up without listing the server once per file,
/// which made a walk through thousands of small files quadratic, nor once per
/// folder it has just made itself.
#[tokio::test]
async fn an_upload_lists_the_server_a_bounded_number_of_times() {
    let (root, mut intent) = fixture();
    intent.moving = false;
    std::fs::create_dir_all(root.join("source/a/b/c")).unwrap();
    for index in 0..47 {
        std::fs::write(root.join(format!("source/f{index}")), b"small").unwrap();
    }
    for folder in ["a", "a/b", "a/b/c"] {
        std::fs::write(root.join("source").join(folder).join("f"), b"small").unwrap();
    }
    let server = Arc::new(Server::default());
    let (sessions, connection_id) = serve(&server).await;
    intent.target = Endpoint::Remote {
        path: "/many".into(),
        connection_id,
    };
    let progress = ProgressEmitter::for_tests(|_| {});
    let report = run(&sessions, Some(&progress), intent).await;
    assert!(report.ok, "{:?}", report.errors);
    assert_eq!(report.completed, 50);
    // Only the target's parent, to see whether the target already exists.
    assert_eq!(server.lists.load(Ordering::SeqCst), 1);
    assert_eq!(server.made.lock().unwrap().len(), 4);
    std::fs::remove_dir_all(root).unwrap();
}

/// A cancel can cut a file off just after it was put in place. Stopped, the
/// walk still takes it back; paused, the resume does not find its name taken.
#[tokio::test]
async fn a_file_cut_off_after_landing_counts_as_delivered() {
    for (upload, stop) in [(false, true), (false, false), (true, false)] {
        let root = std::env::temp_dir().join(format!("ftpeach-recursive-{}", uuid::Uuid::new_v4()));
        let server = Arc::new(Server {
            dirs: vec!["/src".into(), "/src/sub".into()],
            files: HashMap::from([("/src/sub/a".to_owned(), b"small".to_vec())]),
            stop_instead: AtomicBool::new(stop),
            cut_after_landing: AtomicBool::new(true),
            ..Server::default()
        });
        let (sessions, mut intent) = download_of_src(&server, &root).await;
        if upload {
            std::fs::create_dir_all(root.join("up/sub")).unwrap();
            std::fs::write(root.join("up/sub/a"), b"small").unwrap();
            let remote = std::mem::replace(
                &mut intent.source,
                Endpoint::Local {
                    path: root.join("up").to_string_lossy().into_owned(),
                },
            );
            intent.target = Endpoint::Remote {
                path: "/dst".into(),
                connection_id: remote.connection().to_owned(),
            };
        }
        *server.pause_at.lock().unwrap() = Some((intent.id.clone(), u64::MAX));
        let progress = ProgressEmitter::for_tests(|_| {});
        let report = run(&sessions, Some(&progress), intent.clone()).await;
        if stop {
            assert!(
                report
                    .errors
                    .iter()
                    .all(|error| error.code == ErrorCode::Cancelled),
                "{:?}",
                report.errors
            );
            assert!(!root.join("target").exists());
        } else {
            assert!(report.paused, "{:?}", report.errors);
            server.cut_after_landing.store(false, Ordering::SeqCst);
            let report = run(&sessions, Some(&progress), resumed(&intent)).await;
            assert!(report.ok, "upload {upload}: {:?}", report.errors);
            assert_eq!(report.completed, 1);
        }
        let _ = std::fs::remove_dir_all(root);
    }
}

#[tokio::test]
async fn a_paused_upload_carries_on_from_its_staging_file() {
    // Progress is emitted from behind a 100ms batching timer, and the fake
    // upload can reach its pause point sooner than that; how much sooner
    // depends on the machine's sleep granularity. Holding the pause until the
    // walk has reported keeps the check below about what the walk said, not
    // about how fast the clock ticks.
    let reported = Arc::new(tokio::sync::Notify::new());
    let server = Arc::new(Server {
        pause_gate: Some(reported.clone()),
        ..Server::default()
    });
    let first_id = Arc::new(Mutex::new(None::<String>));
    let landed_early = Arc::new(Mutex::new(None::<u64>));
    let (watched, landed) = (first_id.clone(), landed_early.clone());
    let watching = ProgressEmitter::for_tests(move |payload| {
        if payload.status == "progress" && !payload.id.contains(":file:") {
            watched.lock().unwrap().get_or_insert(payload.id.clone());
            if let Some(count) = payload.landed {
                landed.lock().unwrap().get_or_insert(count);
            }
            reported.notify_one();
        }
    });
    let (root, sessions, intent, big) = paused_upload(&server, &watching, "/dst/folder").await;
    // The walk said it had made both folders while it was still running, so
    // the pane showing them could list them without waiting for it to end.
    // Reports are flushed in batches, so the first may already count a file.
    assert_eq!(*first_id.lock().unwrap(), Some(intent.id.clone()));
    let landed_early = *landed_early.lock().unwrap();
    assert!(
        landed_early.is_some_and(|count| count >= 2),
        "{landed_early:?}"
    );
    let (report, shown) = resume_noting_first_bytes(&sessions, &intent).await;
    assert!(report.ok, "{:?}", report.errors);
    let shown = shown.expect("the resumed walk reports progress");
    assert!(
        shown >= UPLOAD_PAUSE_AT + 5,
        "the resumed row dropped back to {shown}"
    );
    let starts = server.starts.lock().unwrap().clone();
    let big_starts: Vec<u64> = starts
        .iter()
        .filter(|(path, _)| path.starts_with("/dst/folder/sub/"))
        .map(|(_, start)| *start)
        .collect();
    assert_eq!(big_starts.len(), 2, "{starts:?}");
    assert!(
        big_starts[1] >= UPLOAD_PAUSE_AT,
        "the resumed upload started over: {starts:?}"
    );
    assert_eq!(
        starts
            .iter()
            .filter(|(path, _)| !path.starts_with("/dst/folder/sub/"))
            .count(),
        1,
        "a delivered file is never sent again: {starts:?}"
    );
    let written = server.written.lock().unwrap().clone();
    let mut names: Vec<String> = written.keys().cloned().collect();
    names.sort();
    // No staging file outlives the upload it was for.
    assert_eq!(names, ["/dst/folder/a", "/dst/folder/sub/big"]);
    assert_eq!(written["/dst/folder/sub/big"], big);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn stopping_a_paused_upload_keeps_what_landed_and_removes_only_its_own_staging() {
    let server = Arc::new(Server::default());
    let quiet = ProgressEmitter::for_tests(|_| {});
    let (root, sessions, intent, _) = paused_upload(&server, &quiet, "/dst/stopped").await;
    assert!(
        server
            .written
            .lock()
            .unwrap()
            .keys()
            .any(|path| path.starts_with("/dst/stopped/sub/.ftpeach-")),
        "the pause kept the upload's staging file"
    );
    let foreign = format!("/dst/stopped/.ftpeach-{}.part", uuid::Uuid::new_v4());
    server
        .written
        .lock()
        .unwrap()
        .insert(foreign.clone(), b"foreign".to_vec());
    server
        .written
        .lock()
        .unwrap()
        .insert("/dst/stopped/a".into(), b"external".to_vec());
    let staging: Vec<String> = server
        .written
        .lock()
        .unwrap()
        .keys()
        .filter(|path| path.starts_with("/dst/stopped/sub/.ftpeach-"))
        .cloned()
        .collect();
    let mut expected = server.written.lock().unwrap().clone();
    for path in &staging {
        expected.remove(path);
    }
    // Stopping is the user's call: nothing to report, and on a server what
    // landed stays, because nothing there can be deleted only if still ours.
    discard(&sessions, &intent.id).await.unwrap();
    assert!(
        crate::transfer::upload_staging::staged_path(&upload_resume::Key {
            connection_id: intent.target.connection().into(),
            remote_path: intent.target.path("sub/big"),
        })
        .is_none(),
        "the staging record is used up"
    );
    // The upload's own staging went; files that landed, a file someone else
    // wrote and another operation's staging file all stayed.
    assert_eq!(*server.written.lock().unwrap(), expected);
    assert!(expected.contains_key(&foreign));
    assert!(!server.made.lock().unwrap().is_empty());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn resume_with_missing_remote_metadata_retains_source_and_destination() {
    let server = Arc::new(Server::default());
    let progress = ProgressEmitter::for_tests(|_| {});
    let (root, sessions, intent, _) = paused_upload(&server, &progress, "/dst/no-metadata").await;
    let before = server.written.lock().unwrap().clone();
    server.omit_modified.store(true, Ordering::SeqCst);
    let report = run(&sessions, Some(&progress), resumed(&intent)).await;
    assert!(!report.ok);
    assert_eq!(report.errors[0].code, ErrorCode::IntegrityMismatch);
    assert_eq!(*server.written.lock().unwrap(), before);
    assert!(root.join("source/a").is_file());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn a_resume_with_no_paused_walk_behind_it_writes_nothing() {
    let (root, intent) = fixture();
    std::fs::write(root.join("source/a"), "a").unwrap();
    let report = run(&Sessions::default(), None, resumed(&intent)).await;
    assert!(!report.ok);
    assert!(!root.join("target").exists());
    assert!(root.join("source/a").is_file());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn resume_preserves_directory_replacement_even_with_overwrite_consent() {
    for moving in [false, true] {
        let (root, mut intent) = fixture();
        intent.moving = moving;
        intent.overwrite = true;
        for name in ["a", "b"] {
            std::fs::write(root.join("source").join(name), b"original").unwrap();
        }
        let sessions = Sessions::default();
        interrupt_after_first_file(&intent, CancelIntent::Pause);
        assert!(run(&sessions, None, intent.clone()).await.paused);
        let delivered = files_under(&root.join("target"));
        assert_eq!(delivered.len(), 1);
        let target = root.join("target").join(&delivered[0]);
        std::fs::remove_file(&target).unwrap();
        std::fs::create_dir(&target).unwrap();
        std::fs::write(target.join("external"), b"keep").unwrap();
        let report = run(&sessions, None, resumed(&intent)).await;
        assert!(!report.ok);
        assert!(
            report
                .errors
                .iter()
                .any(|error| error.code == ErrorCode::IntegrityMismatch)
        );
        assert_eq!(std::fs::read(target.join("external")).unwrap(), b"keep");
        for name in ["a", "b"] {
            assert_eq!(
                std::fs::read(root.join("source").join(name)).unwrap(),
                b"original"
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn stop_preserves_in_place_changes_and_reports_cleanup_details() {
    let (root, intent, sessions) = copy_paused_after_first_file().await;
    let target = root
        .join("target")
        .join(&files_under(&root.join("target"))[0]);
    let modified = std::fs::metadata(&target).unwrap().modified().unwrap();
    std::fs::write(&target, b"external").unwrap();
    std::fs::File::options()
        .write(true)
        .open(&target)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    let error = discard(&sessions, &intent.id).await.unwrap_err();
    assert_eq!(error.code, ErrorCode::CleanupIncomplete);
    let details: serde_json::Value =
        serde_json::from_str(error.details.as_deref().unwrap()).unwrap();
    assert!(!details.as_array().unwrap().is_empty());
    assert_eq!(std::fs::read(&target).unwrap(), b"external");
    assert_eq!(std::fs::read(root.join("source/a")).unwrap(), b"original");
    assert_eq!(std::fs::read(root.join("source/b")).unwrap(), b"original");
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn a_walk_says_queued_while_its_next_step_waits_for_a_transfer_connection() {
    // Reports are flushed in batches, so each step the walk reports has to
    // last: the gate holds the step that follows the wait until it is seen.
    let gate = Arc::new(ListGate::default());
    let server = Arc::new(Server {
        list_gate: Some(gate.clone()),
        ..Server::default()
    });
    let (sessions, connection_id) = serve(&server).await;
    let root = std::env::temp_dir().join(format!("ftpeach-recursive-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("source")).unwrap();
    std::fs::write(root.join("source/a"), b"small").unwrap();
    let intent = Intent {
        id: uuid::Uuid::new_v4().to_string(),
        source: Endpoint::Local {
            path: root.join("source").to_string_lossy().into_owned(),
        },
        target: Endpoint::Remote {
            path: "/dst/waits".into(),
            connection_id: connection_id.clone(),
        },
        moving: false,
        overwrite: false,
        skip_existing: false,
        conflict_policy: None,
        resume_from: None,
    };
    // Another transfer holds the server's only transfer connection.
    let pool = sessions.pool_for(&connection_id).await.unwrap();
    let (holding, release) = (
        Arc::new(tokio::sync::Notify::new()),
        Arc::new(tokio::sync::Notify::new()),
    );
    let (entered, held) = (holding.clone(), release.clone());
    let task: crate::transfer::transfer_pool::TaskFn = Box::new(move |_| {
        Box::pin(async move {
            entered.notify_one();
            held.notified().await;
            Ok(())
        })
    });
    let busy = tokio::spawn(async move { pool.run("busy".into(), task).await });
    holding.notified().await;

    let (waiting, working) = (
        Arc::new(tokio::sync::Notify::new()),
        Arc::new(tokio::sync::Notify::new()),
    );
    let (told_waiting, told_working, walk_id) =
        (waiting.clone(), working.clone(), intent.id.clone());
    let was_queued = AtomicBool::new(false);
    let progress = ProgressEmitter::for_tests(move |payload| {
        if payload.id != walk_id {
            return;
        }
        if payload.status == "queued" {
            was_queued.store(true, Ordering::SeqCst);
            told_waiting.notify_one();
        } else if payload.status == "progress" && was_queued.load(Ordering::SeqCst) {
            told_working.notify_one();
        }
    });
    let told = async {
        tokio::time::timeout(Duration::from_secs(5), waiting.notified())
            .await
            .expect("a walk whose next step waits says it is queued");
        release.notify_one();
        tokio::time::timeout(Duration::from_secs(5), working.notified())
            .await
            .expect("the row goes back to work once its turn comes");
        loop {
            gate.open.notify_one();
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    let report = tokio::select! {
        report = run(&sessions, Some(&progress), intent) => report,
        () = told => unreachable!(),
    };
    // A walk that ended before its wait never let the busy transfer go.
    release.notify_one();
    busy.await.unwrap().unwrap();
    assert!(report.ok, "{:?}", report.errors);
    std::fs::remove_dir_all(root).unwrap();
}

/// A pause cannot soften a stop under way, and an id that is no walk's is ignored.
#[test]
fn a_pause_after_a_stop_keeps_it_a_stop() {
    let id = uuid::Uuid::new_v4().to_string();
    let control = Control::default();
    OPERATIONS
        .lock()
        .unwrap()
        .insert(id.clone(), control.clone());
    cancel(&id, CancelIntent::Stop);
    cancel(&id, CancelIntent::Pause);
    OPERATIONS.lock().unwrap().remove(&id);
    assert!(control.token.is_cancelled());
    assert!(!control.pause.load(Ordering::SeqCst));

    cancel("not an operation id", CancelIntent::Stop);
    assert!(
        !CANCELLED_BEFORE_START
            .lock()
            .unwrap()
            .iter()
            .any(|(id, _)| id == "not an operation id")
    );
}

/// Without a paused walk's journal nothing can be taken back, and the stop says so.
#[tokio::test]
async fn discarding_a_walk_with_no_journal_says_the_results_may_remain() {
    let error = discard(&Sessions::default(), &uuid::Uuid::new_v4().to_string())
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::CleanupIncomplete);
}

/// A closed connection stops, not pauses, the walks that use it, and only them.
#[test]
fn closing_a_connection_stops_only_the_walks_on_it() {
    let closed = uuid::Uuid::new_v4().to_string();
    let control = |connection: &str| Control {
        pause: Arc::new(AtomicBool::new(true)),
        connections: vec![connection.to_owned()],
        ..Control::default()
    };
    let (on_it, elsewhere) = (control(&closed), control(&uuid::Uuid::new_v4().to_string()));
    let ids = [uuid::Uuid::new_v4(), uuid::Uuid::new_v4()].map(|id| id.to_string());
    {
        let mut operations = OPERATIONS.lock().unwrap();
        operations.insert(ids[0].clone(), on_it.clone());
        operations.insert(ids[1].clone(), elsewhere.clone());
    }
    close_connection(&closed);
    for id in &ids {
        OPERATIONS.lock().unwrap().remove(id);
    }
    assert!(on_it.token.is_cancelled());
    assert!(!on_it.pause.load(Ordering::SeqCst));
    assert!(!elsewhere.token.is_cancelled());
    assert!(elsewhere.pause.load(Ordering::SeqCst));
}

#[tokio::test]
async fn resume_rejects_in_place_source_change_while_paused() {
    let (root, intent, sessions) = copy_paused_after_first_file().await;
    let delivered = files_under(&root.join("target"))[0].clone();
    let source = root.join("source").join(&delivered);
    let modified = std::fs::metadata(&source).unwrap().modified().unwrap();
    std::fs::write(&source, b"external").unwrap();
    std::fs::File::options()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    let report = run(&sessions, None, resumed(&intent)).await;
    assert!(!report.ok);
    assert_eq!(report.errors[0].code, ErrorCode::IntegrityMismatch);
    assert_eq!(files_under(&root.join("target")), vec![delivered.clone()]);
    assert_eq!(
        std::fs::read(root.join("target").join(&delivered)).unwrap(),
        b"original"
    );
    assert_eq!(std::fs::read(&source).unwrap(), b"external");
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn remote_skip_existing_keeps_case_distinct_files_separate() {
    let server = Arc::new(Server {
        dirs: vec!["/root".into(), "/root/dst".into()],
        files: HashMap::from([
            ("/root/dst/Case".into(), b"existing".to_vec()),
            ("/root/dst/same".into(), b"existing-same".to_vec()),
        ]),
        ..Server::default()
    });
    let (sessions, connection_id) = serve(&server).await;
    let (root, mut intent) = fixture();
    intent.moving = false;
    intent.skip_existing = true;
    intent.target = Endpoint::Remote {
        path: "/root/dst".into(),
        connection_id,
    };
    std::fs::write(root.join("source/case"), b"new").unwrap();
    std::fs::write(root.join("source/same"), b"should-skip").unwrap();
    let progress = ProgressEmitter::for_tests(|_| {});
    let report = run(&sessions, Some(&progress), intent).await;
    assert!(report.ok, "{:?}", report.errors);
    assert_eq!(report.completed, 1);
    assert_eq!(report.skipped, 1);
    let written = server.written.lock().unwrap();
    assert_eq!(
        written.get("/root/dst/case").map(Vec::as_slice),
        Some(b"new".as_slice())
    );
    assert!(!written.contains_key("/root/dst/Case"));
    assert!(!written.contains_key("/root/dst/same"));
    drop(written);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn move_retains_source_when_new_file_appears_before_delete() {
    let (root, mut intent) = fixture();
    intent.moving = true;
    std::fs::write(root.join("source/a"), b"original").unwrap();
    let late = root.join("source/late");
    let observer = Arc::new(move |event: Delivery<'_>| -> Result<()> {
        if matches!(event, Delivery::File(_)) {
            std::fs::write(&late, b"late")?;
        }
        Ok(())
    });
    let report = run_observed(&Sessions::default(), None, intent, Some(observer)).await;
    assert!(!report.ok);
    assert_eq!(std::fs::read(root.join("source/a")).unwrap(), b"original");
    assert_eq!(std::fs::read(root.join("source/late")).unwrap(), b"late");
    assert_eq!(std::fs::read(root.join("target/a")).unwrap(), b"original");
    std::fs::remove_dir_all(root).unwrap();
}

fn remote_download_intent(connection_id: String, root: &Path, overwrite: bool) -> Intent {
    Intent {
        id: uuid::Uuid::new_v4().to_string(),
        source: Endpoint::Remote {
            path: "/src".into(),
            connection_id,
        },
        target: Endpoint::Local {
            path: root.join("dst").to_string_lossy().into_owned(),
        },
        moving: false,
        overwrite,
        skip_existing: false,
        conflict_policy: None,
        resume_from: None,
    }
}

#[tokio::test]
async fn parallel_copy_runs_multiple_files_concurrently_and_handles_single_worker_failure() {
    let root = std::env::temp_dir().join(format!("ftpeach-recursive-{}", uuid::Uuid::new_v4()));
    let barrier = Arc::new(tokio::sync::Barrier::new(3));
    let server = Arc::new(Server {
        dirs: vec!["/src".into()],
        files: HashMap::from([
            ("/src/a.bin".into(), vec![b'a'; 2048]),
            ("/src/b.bin".into(), vec![b'b'; 2048]),
            ("/src/c.bin".into(), vec![b'c'; 2048]),
            ("/src/broken.bin".into(), vec![b'x'; 2048]),
        ]),
        fail_files: HashSet::from(["/src/broken.bin".into()]),
        download_barrier: Some(barrier),
        ..Server::default()
    });
    let (sessions, connection_id) = serve_pool(&server, 3, Arc::default()).await;
    let intent = remote_download_intent(connection_id, &root, false);
    let progress = ProgressEmitter::for_tests(|_| {});
    let report = run(&sessions, Some(&progress), intent).await;
    assert!(!report.ok);
    assert_eq!(report.completed, 3);
    assert!(
        report
            .errors
            .iter()
            .any(|error| error.code == ErrorCode::ConnectionLost),
        "{:?}",
        report.errors
    );
    assert!(
        server.max_active_downloads.load(Ordering::SeqCst) >= 3,
        "expected 3 concurrent downloads, got {}",
        server.max_active_downloads.load(Ordering::SeqCst)
    );
    assert_eq!(
        std::fs::read(root.join("dst/a.bin")).unwrap(),
        vec![b'a'; 2048]
    );
    assert_eq!(
        std::fs::read(root.join("dst/b.bin")).unwrap(),
        vec![b'b'; 2048]
    );
    assert_eq!(
        std::fs::read(root.join("dst/c.bin")).unwrap(),
        vec![b'c'; 2048]
    );
    assert!(!root.join("dst/broken.bin").exists());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn parallel_stop_rolls_back_multiple_in_flight_partials_and_completed_files() {
    let root = std::env::temp_dir().join(format!("ftpeach-recursive-{}", uuid::Uuid::new_v4()));
    let barrier = Arc::new(tokio::sync::Barrier::new(3));
    let hold = Arc::new(tokio::sync::Notify::new());
    let server = Arc::new(Server {
        dirs: vec!["/src".into()],
        files: HashMap::from([
            ("/src/a.bin".into(), vec![b'a'; 4096]),
            ("/src/b.bin".into(), vec![b'b'; 4096]),
        ]),
        download_barrier: Some(barrier.clone()),
        download_hold: Some(hold),
        ..Server::default()
    });
    let (sessions, connection_id) = serve_pool(&server, 2, Arc::default()).await;
    let intent = remote_download_intent(connection_id, &root, false);
    let walk_id = intent.id.clone();
    let progress = ProgressEmitter::for_tests(|_| {});
    let (report, ()) = tokio::join!(run(&sessions, Some(&progress), intent), async {
        barrier.wait().await;
        cancel(&walk_id, CancelIntent::Stop);
    });
    assert!(!report.ok);
    assert!(!report.paused);
    assert!(
        !root.join("dst").exists(),
        "Stop must roll back all in-flight partials and the created destination directory"
    );
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn parallel_pause_and_resume_completes_all_in_flight_files() {
    let root = std::env::temp_dir().join(format!("ftpeach-recursive-{}", uuid::Uuid::new_v4()));
    let barrier = Arc::new(tokio::sync::Barrier::new(3));
    let hold = Arc::new(tokio::sync::Notify::new());
    let server = Arc::new(Server {
        dirs: vec!["/src".into()],
        files: [("a.bin", b'a'), ("b.bin", b'b'), ("c.bin", b'c')]
            .into_iter()
            .map(|(n, b)| (format!("/src/{n}"), vec![b; 4096]))
            .collect(),
        download_barrier: Some(barrier.clone()),
        download_hold: Some(hold),
        ..Server::default()
    });
    let (sessions, connection_id) = serve_pool(&server, 2, Arc::default()).await;
    let intent = remote_download_intent(connection_id.clone(), &root, false);
    let walk_id = intent.id.clone();
    let progress = ProgressEmitter::for_tests(|_| {});
    let (paused_report, ()) =
        tokio::join!(run(&sessions, Some(&progress), intent.clone()), async {
            barrier.wait().await;
            cancel(&walk_id, CancelIntent::Pause);
        });
    assert!(paused_report.paused, "{:?}", paused_report.errors);

    // Replace server with an unblocked one holding the same files to verify resume.
    let resumed_server = Arc::new(Server {
        dirs: vec!["/src".into()],
        files: [("a.bin", b'a'), ("b.bin", b'b'), ("c.bin", b'c')]
            .into_iter()
            .map(|(n, b)| (format!("/src/{n}"), vec![b; 4096]))
            .collect(),
        ..Server::default()
    });
    install_pool(
        &sessions,
        &connection_id,
        &resumed_server,
        2,
        Arc::default(),
    )
    .await;

    let final_report = run(&sessions, Some(&progress), resumed(&intent)).await;
    assert!(final_report.ok, "{:?}", final_report.errors);
    assert_eq!(final_report.completed, 3);
    for (name, byte) in [("a.bin", b'a'), ("b.bin", b'b'), ("c.bin", b'c')] {
        assert_eq!(
            std::fs::read(root.join("dst").join(name)).unwrap(),
            vec![byte; 4096]
        );
    }
    // Both files that were in-flight at pause must have resumed from > 0 bytes.
    let resumed_starts: Vec<_> = resumed_server
        .starts
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, offset)| *offset > 0)
        .cloned()
        .collect();
    assert_eq!(
        resumed_starts.len(),
        2,
        "expected both in-flight files to resume from their partials, got {:?}",
        resumed_server.starts.lock().unwrap()
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(any(windows, target_os = "macos"))]
#[tokio::test]
async fn case_colliding_files_are_serialized_on_case_insensitive_target() {
    let root = std::env::temp_dir().join(format!("ftpeach-recursive-{}", uuid::Uuid::new_v4()));
    let server = Arc::new(Server {
        dirs: vec!["/src".into()],
        files: HashMap::from([
            ("/src/a.txt".into(), vec![b'a'; 4096]),
            ("/src/A.txt".into(), vec![b'A'; 4096]),
            ("/src/other.txt".into(), vec![b'o'; 4096]),
        ]),
        ..Server::default()
    });
    let (sessions, connection_id) = serve_pool(&server, 4, Arc::default()).await;
    let intent = remote_download_intent(connection_id, &root, true);
    let progress = ProgressEmitter::for_tests(|_| {});
    let report = run(&sessions, Some(&progress), intent).await;
    assert!(report.ok, "{:?}", report.errors);
    assert!(
        !server.case_collision_seen.load(Ordering::SeqCst),
        "a.txt and A.txt must never download concurrently on a case-insensitive target"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn remote_scan_leaves_browse_client_free_and_does_not_starve_run_pair() {
    let server = Arc::new(Server {
        dirs: vec!["/src".into(), "/src/sub1".into(), "/src/sub2".into()],
        files: HashMap::from([
            ("/src/sub1/f1".into(), b"hello".to_vec()),
            ("/src/sub2/f2".into(), b"world".to_vec()),
        ]),
        ..Server::default()
    });
    let (sessions, connection_id) = serve_pool(&server, 3, Arc::default()).await;
    // Hold browse_client slot for the entire test to prove remote scan never locks it.
    let slot = sessions.lookup_slot(&connection_id);
    let _browse_guard = slot.lock().await;
    let pool = sessions.pool_for(&connection_id).await.unwrap();
    let endpoint = Endpoint::Remote {
        path: "/src".into(),
        connection_id: connection_id.clone(),
    };
    let token = CancellationToken::new();

    let (scan_res, pair_res) = tokio::join!(
        super::scan::scan(&sessions, &endpoint, true, &token),
        pool.run_pair(
            &pool,
            (
                "pair:src".into(),
                Box::new(|_| Box::pin(async { Ok(()) })),
                Box::new(|| {}),
            ),
            (
                "pair:dst".into(),
                Box::new(|_| Box::pin(async { Ok(()) })),
                Box::new(|| {}),
            ),
        )
    );
    let manifest = scan_res.expect("remote scan must succeed while browse_client is held");
    assert_eq!(manifest.entries.len(), 5);
    pair_res.expect("run_pair must not be starved by a concurrent remote scan");
}

#[tokio::test]
async fn invalid_intent_id_is_rejected_and_remote_move_uses_direct_rename() {
    let server = Arc::new(Server {
        dirs: vec!["/src".into()],
        files: HashMap::from([("/src/a.txt".into(), b"hello".to_vec())]),
        ..Server::default()
    });
    server
        .written
        .lock()
        .unwrap()
        .insert("/src".into(), b"dir".to_vec());
    let (sessions, connection_id) = serve_pool(&server, 2, Arc::default()).await;

    // Non-UUID intent id is rejected immediately without running the walk.
    let bad = Intent {
        id: "not-a-uuid".into(),
        source: Endpoint::Remote {
            path: "/src".into(),
            connection_id: connection_id.clone(),
        },
        target: Endpoint::Remote {
            path: "/dst".into(),
            connection_id: connection_id.clone(),
        },
        moving: true,
        overwrite: false,
        skip_existing: false,
        conflict_policy: None,
        resume_from: None,
    };
    let bad_report = run(&sessions, None, bad).await;
    assert!(!bad_report.ok);
    assert_eq!(bad_report.errors[0].code, ErrorCode::InvalidInput);

    // Remote-to-remote folder Move on the same connection executes direct rename.
    for overwrite in [false, true] {
        let intent = Intent {
            id: uuid::Uuid::new_v4().to_string(),
            source: Endpoint::Remote {
                path: if overwrite { "/moved" } else { "/src" }.into(),
                connection_id: connection_id.clone(),
            },
            target: Endpoint::Remote {
                path: if overwrite { "/moved2" } else { "/moved" }.into(),
                connection_id: connection_id.clone(),
            },
            moving: true,
            overwrite,
            skip_existing: false,
            conflict_policy: None,
            resume_from: None,
        };
        let report = run(&sessions, None, intent).await;
        assert!(report.ok, "overwrite={overwrite}: {:?}", report.errors);
        assert_eq!(report.completed, 1);
    }
}

#[tokio::test]
async fn same_connection_remote_copy_and_observer_error_cancel_remaining_in_flight() {
    let server = Arc::new(Server {
        dirs: vec!["/src".into()],
        files: HashMap::from([
            ("/src/a.bin".into(), vec![b'a'; 1024]),
            ("/src/b.bin".into(), vec![b'b'; 1024]),
        ]),
        ..Server::default()
    });
    let (sessions, connection_id) = serve_pool(&server, 4, Arc::default()).await;

    // Same-connection remote-to-remote copy exercises half-pool concurrency sizing.
    let copy_intent = Intent {
        id: uuid::Uuid::new_v4().to_string(),
        source: Endpoint::Remote {
            path: "/src".into(),
            connection_id: connection_id.clone(),
        },
        target: Endpoint::Remote {
            path: "/dst".into(),
            connection_id: connection_id.clone(),
        },
        moving: false,
        overwrite: true,
        skip_existing: false,
        conflict_policy: None,
        resume_from: None,
    };
    let progress = ProgressEmitter::for_tests(|_| {});
    let report = run(&sessions, Some(&progress), copy_intent).await;
    assert!(report.ok, "{:?}", report.errors);
    assert_eq!(report.completed, 2);

    // Observer error during parallel download aborts the walk and cancels sibling in-flight work.
    let root = std::env::temp_dir().join(format!("ftpeach-obs-err-{}", uuid::Uuid::new_v4()));
    let dl_server = Arc::new(Server {
        dirs: vec!["/src".into()],
        files: HashMap::from([
            ("/src/a.bin".into(), vec![b'a'; 2048]),
            ("/src/b.bin".into(), vec![b'b'; 2048]),
            ("/src/c.bin".into(), vec![b'c'; 2048]),
        ]),
        ..Server::default()
    });
    let (dl_sessions, dl_conn) = serve_pool(&dl_server, 2, Arc::default()).await;
    let dl_intent = remote_download_intent(dl_conn, &root, false);
    let obs_report = run_observed(
        &dl_sessions,
        Some(&progress),
        dl_intent,
        Some(Arc::new(|delivery| match delivery {
            Delivery::File(_) => anyhow::bail!("observer rejected delivered file"),
            Delivery::Listed(_) => Ok(()),
        })),
    )
    .await;
    assert!(!obs_report.ok);
    assert!(
        obs_report.errors.iter().any(|e| {
            e.details
                .as_deref()
                .is_some_and(|d| d.contains("observer rejected delivered file"))
        }),
        "{:?}",
        obs_report.errors
    );
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn stages_source_receipt_verification_and_missing_source_paths() {
    let root = std::env::temp_dir().join(format!("ftpeach-stages-cov-{}", uuid::Uuid::new_v4()));
    let src = root.join("src");
    let dst = root.join("dst");
    std::fs::create_dir_all(&src).unwrap();
    let file_a = src.join("a.txt");
    let file_b = src.join("b.txt");
    std::fs::write(&file_a, b"alpha").unwrap();
    std::fs::write(&file_b, b"bravo-longer").unwrap();

    // Pure receipt verification: unchanged, changed (IntegrityMismatch), and I/O error.
    let receipt_a = identity::capture(&file_a).unwrap();
    let receipt_b = identity::capture(&file_b).unwrap();
    assert_eq!(
        stages::verify_local_source_receipt(receipt_a.clone(), Ok(receipt_a.clone())).unwrap(),
        receipt_a
    );
    let mismatch = stages::verify_local_source_receipt(receipt_a.clone(), Ok(receipt_b))
        .expect_err("changed source must fail with IntegrityMismatch");
    assert_eq!(
        CommandError::from_anyhow(&mismatch).code,
        ErrorCode::IntegrityMismatch
    );
    assert!(
        stages::verify_local_source_receipt(
            receipt_a.clone(),
            Err(anyhow::anyhow!("source vanished"))
        )
        .is_err()
    );

    // Local source deleted between scan and copy_files aborts cleanly.
    let sessions = Sessions::default();
    let progress = ProgressEmitter::for_tests(|_| {});
    let intent = Intent {
        id: uuid::Uuid::new_v4().to_string(),
        source: Endpoint::Local {
            path: src.to_string_lossy().into_owned(),
        },
        target: Endpoint::Local {
            path: dst.to_string_lossy().into_owned(),
        },
        moving: false,
        overwrite: true,
        skip_existing: false,
        conflict_policy: None,
        resume_from: None,
    };
    let delete_target = file_a.clone();
    let report = run_observed(
        &sessions,
        Some(&progress),
        intent.clone(),
        Some(Arc::new(move |delivery| {
            if matches!(delivery, Delivery::Listed(_)) {
                let _ = std::fs::remove_file(&delete_target);
            }
            Ok(())
        })),
    )
    .await;
    assert!(!report.ok);

    // Target deleted inside Delivery::File causes stamp_local to fail and abort the walk.
    std::fs::write(&file_a, b"alpha").unwrap();
    let dst_file_a = dst.join("a.txt");
    let stamp_err_report = run_observed(
        &sessions,
        Some(&progress),
        Intent {
            id: uuid::Uuid::new_v4().to_string(),
            ..intent.clone()
        },
        Some(Arc::new(move |delivery| {
            if matches!(delivery, Delivery::File("a.txt")) {
                let _ = std::fs::remove_file(&dst_file_a);
            }
            Ok(())
        })),
    )
    .await;
    assert!(!stamp_err_report.ok);

    // Local-to-local resume with in_flight entry exercises the wildcard resumable_len arm
    // and fails cleanly when a previously delivered source vanished before resume.
    let mut journal = Journal::default();
    journal.in_flight.insert("b.txt".into());
    journal.done.insert("a.txt".into(), (5, None));
    journal.sources.insert("a.txt".into(), receipt_a);
    let _ = std::fs::remove_file(&file_a);
    let mut manifest = manifest::Manifest::default();
    manifest.entries = vec![
        manifest::Entry {
            relative: "a.txt".into(),
            directory: false,
            size: 5,
            modified: None,
            modified_precision: None,
        },
        manifest::Entry {
            relative: "b.txt".into(),
            directory: false,
            size: 12,
            modified: None,
            modified_precision: None,
        },
    ];
    let token = CancellationToken::new();
    let walk = super::Walk {
        sessions: &sessions,
        progress: Some(&progress),
        intent: &intent,
        token: &token,
        observer: None,
    };
    let mut resume_report = Report::default();
    let res = stages::copy_files(
        &walk,
        &manifest,
        2,
        &HashMap::new(),
        &mut journal,
        &mut resume_report,
    )
    .await;
    assert!(res.is_err());

    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn make_directories_caches_existing_parent_listing_instead_of_listing_per_subdir() {
    let (root, mut intent) = fixture();
    for i in 0..30 {
        std::fs::create_dir(root.join("source").join(format!("sub-{i:02}"))).unwrap();
    }
    // Pre-create the remote target root under `/parent` so `list("/parent")` finds it
    // and `made_now` does not contain `""`.
    let server = Arc::new(Server {
        dirs: vec!["/parent".into(), "/parent/dst".into()],
        ..Default::default()
    });
    let (sessions, download) = download_of_src(&server, &root).await;
    intent.moving = false;
    intent.overwrite = true;
    intent.target = Endpoint::Remote {
        connection_id: download.source.connection().to_owned(),
        path: "/parent/dst".into(),
    };
    let report = run(&sessions, None, intent).await;
    assert!(report.ok, "{:?}", report.errors);
    let list_calls = server.lists.load(Ordering::SeqCst);
    eprintln!("4.2 make_directories LIST calls for 30 subdirs into existing parent: {list_calls}");
    let _ = std::fs::remove_dir_all(root);
    // At most 1 LIST of `/` (to check `/dst`) and 1 LIST of `/dst` (reused for all 30 subdirs).
    assert!(
        list_calls <= 2,
        "expected O(1) LIST per existing parent, got {list_calls} LIST calls for 30 subdirs"
    );
}

#[test]
fn should_overwrite_in_merge_enforces_exact_precision_and_one_second_boundary() {
    use crate::protocol::TimestampPrecision;
    use stages::{TargetFileMeta, should_overwrite_in_merge};

    let src = |size: u64, modified: Option<&str>, precision: Option<TimestampPrecision>| Entry {
        relative: "a.txt".into(),
        directory: false,
        size,
        modified: modified.map(str::to_owned),
        modified_precision: precision,
    };
    let dst =
        |size: u64, modified: Option<&str>, precision: Option<TimestampPrecision>| TargetFileMeta {
            size,
            modified: modified.map(str::to_owned),
            modified_precision: precision,
        };

    let t0 = Some("2024-03-15T10:20:30Z");
    let t_plus_1 = Some("2024-03-15T10:20:31Z");
    let t_plus_2 = Some("2024-03-15T10:20:32Z");
    let t_minus_2 = Some("2024-03-15T10:20:28Z");
    let exact = Some(TimestampPrecision::Exact);
    let coarse = Some(TimestampPrecision::Coarse);

    // OverwriteIfNewer: requires Exact on both sides and diff > 1s.
    assert!(should_overwrite_in_merge(
        ConflictPolicy::OverwriteIfNewer,
        &src(10, t_plus_2, exact),
        &dst(10, t0, exact),
    ));
    // 1-second boundary (diff == 0 or diff == 1) and older are fail-closed (skipped).
    assert!(!should_overwrite_in_merge(
        ConflictPolicy::OverwriteIfNewer,
        &src(10, t_plus_1, exact),
        &dst(10, t0, exact),
    ));
    assert!(!should_overwrite_in_merge(
        ConflictPolicy::OverwriteIfNewer,
        &src(10, t0, exact),
        &dst(10, t0, exact),
    ));
    assert!(!should_overwrite_in_merge(
        ConflictPolicy::OverwriteIfNewer,
        &src(10, t_minus_2, exact),
        &dst(10, t0, exact),
    ));
    // Coarse FTP LIST or missing mtime never overwrites silently.
    assert!(!should_overwrite_in_merge(
        ConflictPolicy::OverwriteIfNewer,
        &src(10, t_plus_2, coarse),
        &dst(10, t0, exact),
    ));
    assert!(!should_overwrite_in_merge(
        ConflictPolicy::OverwriteIfNewer,
        &src(10, t_plus_2, exact),
        &dst(10, t0, coarse),
    ));
    assert!(!should_overwrite_in_merge(
        ConflictPolicy::OverwriteIfNewer,
        &src(10, None, None),
        &dst(10, t0, exact),
    ));

    // OverwriteIfNewerOrDifferentSize: overwrites when size differs, or strictly newer.
    assert!(should_overwrite_in_merge(
        ConflictPolicy::OverwriteIfNewerOrDifferentSize,
        &src(12, t_minus_2, exact),
        &dst(10, t0, exact),
    ));
    assert!(should_overwrite_in_merge(
        ConflictPolicy::OverwriteIfNewerOrDifferentSize,
        &src(10, t_plus_2, exact),
        &dst(10, t0, exact),
    ));
    // Same size + within 1s or coarse -> still fail-closed (skipped).
    assert!(!should_overwrite_in_merge(
        ConflictPolicy::OverwriteIfNewerOrDifferentSize,
        &src(10, t_plus_1, exact),
        &dst(10, t0, exact),
    ));
    assert!(!should_overwrite_in_merge(
        ConflictPolicy::OverwriteIfNewerOrDifferentSize,
        &src(10, t_plus_2, coarse),
        &dst(10, t0, exact),
    ));
}

#[tokio::test]
async fn local_folder_merge_with_overwrite_if_newer_overwrites_only_strictly_newer_files() {
    let root = std::env::temp_dir().join(format!("ftpeach-merge-newer-{}", uuid::Uuid::new_v4()));
    let src_dir = root.join("src");
    let dst_dir = root.join("dst");
    std::fs::create_dir_all(&src_dir).unwrap();
    std::fs::create_dir_all(&dst_dir).unwrap();

    let set_mtime = |path: &Path, iso: &str| {
        let ts: jiff::Timestamp = iso.parse().unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(std::time::SystemTime::try_from(ts).unwrap())
            .unwrap();
    };

    // newer.txt: source 10s newer -> overwritten
    std::fs::write(src_dir.join("newer.txt"), b"new-content").unwrap();
    std::fs::write(dst_dir.join("newer.txt"), b"old-content").unwrap();
    set_mtime(&dst_dir.join("newer.txt"), "2024-03-15T10:20:20Z");
    set_mtime(&src_dir.join("newer.txt"), "2024-03-15T10:20:30Z");

    // older.txt: source 10s older -> skipped
    std::fs::write(src_dir.join("older.txt"), b"old-source").unwrap();
    std::fs::write(dst_dir.join("older.txt"), b"keep-newer").unwrap();
    set_mtime(&src_dir.join("older.txt"), "2024-03-15T10:20:10Z");
    set_mtime(&dst_dir.join("older.txt"), "2024-03-15T10:20:20Z");

    // boundary.txt: source only 1s newer -> fail-closed (skipped)
    std::fs::write(src_dir.join("boundary.txt"), b"src-1s").unwrap();
    std::fs::write(dst_dir.join("boundary.txt"), b"dst-keep").unwrap();
    set_mtime(&dst_dir.join("boundary.txt"), "2024-03-15T10:20:20Z");
    set_mtime(&src_dir.join("boundary.txt"), "2024-03-15T10:20:21Z");

    // fresh.txt: does not exist in dst -> copied
    std::fs::write(src_dir.join("fresh.txt"), b"brand-new").unwrap();

    let sessions = Sessions::default();
    let intent = Intent {
        id: uuid::Uuid::new_v4().to_string(),
        source: Endpoint::Local {
            path: src_dir.to_string_lossy().into_owned(),
        },
        target: Endpoint::Local {
            path: dst_dir.to_string_lossy().into_owned(),
        },
        moving: false,
        overwrite: true,
        skip_existing: false,
        conflict_policy: Some(ConflictPolicy::OverwriteIfNewer),
        resume_from: None,
    };
    let report = run(&sessions, None, intent).await;
    assert!(report.ok, "{:?}", report.errors);
    assert_eq!(report.completed, 2);
    assert_eq!(report.skipped, 2);
    assert_eq!(
        std::fs::read(dst_dir.join("newer.txt")).unwrap(),
        b"new-content"
    );
    assert_eq!(
        std::fs::read(dst_dir.join("older.txt")).unwrap(),
        b"keep-newer"
    );
    assert_eq!(
        std::fs::read(dst_dir.join("boundary.txt")).unwrap(),
        b"dst-keep"
    );
    assert_eq!(
        std::fs::read(dst_dir.join("fresh.txt")).unwrap(),
        b"brand-new"
    );
    let _ = std::fs::remove_dir_all(root);
}
