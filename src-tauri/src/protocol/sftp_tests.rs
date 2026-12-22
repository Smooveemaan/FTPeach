use super::*;
// The backend takes only `KnownHostsStore`; these suites hand it the real
// `Store`, which is the implementation that has to keep working.
use crate::store::Store;

#[test]
fn ssh_algorithm_reference_matches_client_defaults() {
    let preferred = client::Config::default().preferred;
    let rows: [(&str, Vec<String>); 5] = [
        (
            "Key exchange",
            preferred
                .kex
                .iter()
                .map(|name| name.as_ref().to_owned())
                .filter(|name| !name.starts_with("ext-info-") && !name.starts_with("kex-strict-"))
                .collect(),
        ),
        (
            "Host key",
            preferred.key.iter().map(ToString::to_string).collect(),
        ),
        (
            "Cipher",
            preferred
                .cipher
                .iter()
                .map(|name| name.as_ref().to_owned())
                .collect(),
        ),
        (
            "MAC",
            preferred
                .mac
                .iter()
                .map(|name| name.as_ref().to_owned())
                .collect(),
        ),
        (
            "Compression",
            preferred
                .compression
                .iter()
                .map(|name| name.as_ref().to_owned())
                .collect(),
        ),
    ];
    let reference = include_str!("../../../docs/guide/protocol-reference.md");
    for (label, actual) in rows {
        let prefix = format!("| {label} | ");
        let row = reference
            .lines()
            .find(|line| line.starts_with(&prefix))
            .expect("missing SSH reference row");
        let documented: Vec<_> = row.split('`').skip(1).step_by(2).collect();
        assert_eq!(
            documented, actual,
            "Update the {label} row after reviewing the SSH defaults"
        );
    }
    assert!(preferred.host_key_certificates.is_empty());
}

#[test]
fn a_key_path_never_decides_what_kind_of_failure_it_was() {
    let code = |error| {
        crate::ipc::CommandError::from_anyhow(&key_file_error(error, r"C:\keys\2401\id")).code
    };
    let io = |kind| russh::keys::Error::IO(std::io::Error::from(kind));
    assert_eq!(code(io(std::io::ErrorKind::Other)), ErrorCode::Internal);
    assert_eq!(code(io(std::io::ErrorKind::NotFound)), ErrorCode::NotFound);
    assert_eq!(
        code(russh::keys::Error::KeyIsCorrupt),
        ErrorCode::KeyUnreadable
    );
}

#[test]
fn openssh_private_keys_load_with_and_without_a_passphrase() {
    use russh::keys::ssh_key::{Algorithm, EcdsaCurve, LineEnding, PrivateKey};

    let directory = std::env::temp_dir().join(format!("ftpeach-keys-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&directory).unwrap();
    let path = directory.join("key");
    for algorithm in [
        Algorithm::Ed25519,
        Algorithm::Rsa { hash: None },
        Algorithm::Ecdsa {
            curve: EcdsaCurve::NistP256,
        },
    ] {
        let key = PrivateKey::random(&mut rand::rng(), algorithm).unwrap();
        key.write_openssh_file(&path, LineEnding::LF).unwrap();
        assert_eq!(
            load_secret_key(&path, None).unwrap().public_key(),
            key.public_key()
        );

        let encrypted = key.encrypt(&mut rand::rng(), "test passphrase").unwrap();
        encrypted.write_openssh_file(&path, LineEnding::LF).unwrap();
        assert_eq!(
            load_secret_key(&path, Some("test passphrase"))
                .unwrap()
                .public_key(),
            key.public_key()
        );
        assert!(load_secret_key(&path, Some("wrong passphrase")).is_err());
        assert!(load_secret_key(&path, None).is_err());
    }
    std::fs::remove_dir_all(directory).unwrap();
}

#[cfg(test)]
mod transfer_tests {
    use super::*;
    use russh_sftp::protocol::{Attrs, Data, File, Handle, Name, Status};

    #[tokio::test]
    async fn download_window_is_bounded_and_reorders_wire_replies() {
        let read_window = pipeline::window_for_chunk(CHUNK_SIZE);
        let (client, mut server) = tokio::io::duplex(4 * 1024 * 1024);
        let task = tokio::spawn(async move {
            async fn packet(server: &mut tokio::io::DuplexStream) -> Vec<u8> {
                let length = server.read_u32().await.unwrap();
                assert!(length < 64 * 1024);
                let mut bytes = vec![0; length as usize];
                server.read_exact(&mut bytes).await.unwrap();
                bytes
            }
            assert_eq!(packet(&mut server).await[0], 1);
            server
                .write_all(&[0, 0, 0, 5, 2, 0, 0, 0, 3])
                .await
                .unwrap();
            let mut requests = Vec::new();
            for _ in 0..read_window {
                requests.push(packet(&mut server).await);
            }
            // Known size == start + read_window * CHUNK_SIZE: must not read past EOF.
            assert!(
                tokio::time::timeout(Duration::from_millis(30), server.read_u8())
                    .await
                    .is_err()
            );
            for request in requests.iter().rev() {
                assert_eq!(request[0], 5); // SSH_FXP_READ
                let handle_len = u32::from_be_bytes(request[5..9].try_into().unwrap()) as usize;
                let at = 9 + handle_len;
                let offset = u64::from_be_bytes(request[at..at + 8].try_into().unwrap());
                server.write_u32((9 + CHUNK_SIZE) as u32).await.unwrap();
                server.write_u8(103).await.unwrap(); // DATA
                server.write_all(&request[1..5]).await.unwrap();
                server.write_u32(CHUNK_SIZE as u32).await.unwrap();
                let bytes: Vec<u8> = (offset..offset + CHUNK_SIZE as u64)
                    .map(|n| (n % 251) as u8)
                    .collect();
                server.write_all(&bytes).await.unwrap();
            }
        });
        let raw = Arc::new(RawSftpSession::new(client));
        raw.init().await.unwrap();
        let mut bytes = Vec::new();
        let progress: ProgressSink = Arc::new(|_| {});
        let start = 123;
        let total = start + (read_window * CHUNK_SIZE) as u64;
        let count = tokio::time::timeout(
            Duration::from_secs(5),
            read_pipelined(
                &raw,
                &SftpHandle::from("file"),
                &mut bytes,
                start,
                Some(total),
                CHUNK_SIZE,
                &progress,
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(count, total);
        assert_eq!(
            bytes,
            (start..total).map(|n| (n % 251) as u8).collect::<Vec<_>>()
        );
        task.await.unwrap();
    }

    #[tokio::test]
    async fn failed_download_close_does_not_publish_destination() {
        let disk = Arc::new(StdMutex::new(Disk {
            bytes: data(),
            fail_close: true,
            ..Default::default()
        }));
        let mut backend = backend(disk.clone()).await;
        let root = std::env::temp_dir().join(format!("sftp-close-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let target = root.join("target");
        tokio::fs::write(&target, b"original").await.unwrap();
        let done = Arc::new(AtomicBool::new(false));
        let seen = done.clone();
        let result = backend
            .download(
                "/file",
                &target,
                false,
                Arc::new(move |event| {
                    if matches!(event, ProgressInfo::Done) {
                        seen.store(true, Ordering::SeqCst);
                    }
                }),
            )
            .await;
        assert!(result.is_err());
        assert!(!done.load(Ordering::SeqCst));
        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"original");
        assert_eq!(disk.lock().unwrap().closes, 1);
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn write_window_is_bounded_and_accepts_out_of_order_acknowledgements() {
        async fn packet(stream: &mut tokio::io::DuplexStream) -> Vec<u8> {
            let length = stream.read_u32().await.unwrap();
            assert!(length < 64 * 1024);
            let mut bytes = vec![0; length as usize];
            stream.read_exact(&mut bytes).await.unwrap();
            bytes
        }
        async fn ack(stream: &mut tokio::io::DuplexStream, request: &[u8]) {
            stream.write_u32(17).await.unwrap();
            stream.write_u8(101).await.unwrap(); // SSH_FXP_STATUS
            stream.write_all(&request[1..5]).await.unwrap();
            stream.write_all(&[0; 12]).await.unwrap(); // OK, empty message/language
        }
        let write_window = pipeline::window_for_chunk(CHUNK_SIZE);
        let (client, mut server) = tokio::io::duplex(4 * 1024 * 1024);
        let expected = vec![7; (write_window + 1) * CHUNK_SIZE];
        let task = tokio::spawn(async move {
            assert_eq!(packet(&mut server).await[0], 1); // INIT
            server
                .write_all(&[0, 0, 0, 5, 2, 0, 0, 0, 3])
                .await
                .unwrap();
            let mut requests = Vec::new();
            for _ in 0..write_window {
                requests.push(packet(&mut server).await);
            }
            // No acknowledgement yet: a serial client never reaches here;
            // an unbounded pipeline sends the next request too early.
            assert!(
                tokio::time::timeout(Duration::from_millis(30), server.read_u8())
                    .await
                    .is_err()
            );
            for request in requests.iter().rev() {
                ack(&mut server, request).await;
            }
            let last = packet(&mut server).await;
            ack(&mut server, &last).await;
            requests.push(last);
            let mut reconstructed = vec![0; (write_window + 1) * CHUNK_SIZE];
            for request in requests {
                assert_eq!(request[0], 6); // WRITE
                let handle_length = u32::from_be_bytes(request[5..9].try_into().unwrap()) as usize;
                let at = 9 + handle_length;
                let offset = u64::from_be_bytes(request[at..at + 8].try_into().unwrap()) as usize;
                let payload = &request[at + 12..];
                assert_eq!(payload.len(), CHUNK_SIZE);
                reconstructed[offset..offset + payload.len()].copy_from_slice(payload);
            }
            reconstructed
        });
        let raw = Arc::new(RawSftpSession::new(client));
        raw.init().await.unwrap();
        let observed = Arc::new(StdMutex::new(Vec::new()));
        let seen = observed.clone();
        let progress: ProgressSink = Arc::new(move |event| {
            if let ProgressInfo::Progress { bytes, .. } = event {
                seen.lock().unwrap().push(bytes);
            }
        });
        let written = tokio::time::timeout(
            Duration::from_secs(5),
            write_pipelined(
                &raw,
                &SftpHandle::from("file"),
                &mut expected.as_slice(),
                0,
                expected.len() as u64,
                CHUNK_SIZE,
                &progress,
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(written, expected.len() as u64);
        assert_eq!(task.await.unwrap(), expected);
        let values = observed.lock().unwrap();
        assert!(values.windows(2).all(|pair| pair[0] < pair[1]));
        assert_eq!(values.last(), Some(&written));
    }

    #[derive(Default)]
    struct Disk {
        bytes: Vec<u8>,
        closes: usize,
        stats: usize,
        fail_close: bool,
        fail_write: bool,
        oversized_read: bool,
        flags: Vec<OpenFlags>,
        link_root: bool,
        readlink_root: bool,
        extra_readdir_files: Vec<File>,
        readdirs: usize,
        /// Every rename that went through: how it was asked for, and the two paths.
        renames: Vec<(&'static str, String, String)>,
        /// The paths on the server, for tests that follow renames and removals.
        /// Without it, every path answers as an existing file.
        names: Option<std::collections::BTreeSet<String>>,
        /// A plain rename replaces an existing target, as SFTPGo does.
        rename_replaces: bool,
        /// Sources whose rename the server refuses, by the start of their path.
        refused_sources: Vec<String>,
        removed: Vec<String>,
        /// Another program saves the file, keeping its length, as the
        /// download closes it; `saved` once it has.
        save_on_close: bool,
        saved: bool,
    }
    struct Server(Arc<StdMutex<Disk>>);
    fn ok(id: u32) -> Status {
        Status {
            id,
            status_code: StatusCode::Ok,
            error_message: String::new(),
            language_tag: String::new(),
        }
    }
    impl russh_sftp::server::Handler for Server {
        type Error = StatusCode;
        fn unimplemented(&self) -> StatusCode {
            StatusCode::OpUnsupported
        }
        async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
            if self
                .0
                .lock()
                .unwrap()
                .names
                .as_ref()
                .is_some_and(|names| !names.contains(&path))
            {
                return Err(StatusCode::NoSuchFile);
            }
            Ok(Attrs {
                id,
                attrs: FileAttributes {
                    permissions: Some(if self.0.lock().unwrap().link_root {
                        0o120777
                    } else {
                        0o040755
                    }),
                    ..Default::default()
                },
            })
        }
        async fn readlink(&mut self, id: u32, _: String) -> Result<Name, StatusCode> {
            if self.0.lock().unwrap().readlink_root {
                Ok(Name {
                    id,
                    files: vec![File::new("/target", FileAttributes::empty())],
                })
            } else {
                Err(StatusCode::OpUnsupported)
            }
        }
        async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, StatusCode> {
            Ok(Handle {
                id,
                handle: path.into(),
            })
        }
        async fn readdir(&mut self, id: u32, _: SftpHandle) -> Result<Name, StatusCode> {
            let mut disk = self.0.lock().unwrap();
            disk.readdirs += 1;
            if disk.readdirs > 1 {
                return Err(StatusCode::Eof);
            }
            let mut files = vec![File::new(
                "link",
                FileAttributes {
                    permissions: Some(0o120777),
                    ..Default::default()
                },
            )];
            files.extend(disk.extra_readdir_files.clone());
            Ok(Name { id, files })
        }
        async fn open(
            &mut self,
            id: u32,
            filename: String,
            flags: OpenFlags,
            _: FileAttributes,
        ) -> Result<Handle, StatusCode> {
            let mut disk = self.0.lock().unwrap();
            disk.flags.push(flags);
            if flags.contains(OpenFlags::EXCLUDE)
                && disk
                    .names
                    .as_ref()
                    .is_some_and(|names| names.contains(&filename))
            {
                return Err(StatusCode::Failure);
            }
            if flags.contains(OpenFlags::TRUNCATE) {
                disk.bytes.clear();
            }
            Ok(Handle {
                id,
                handle: filename.into(),
            })
        }
        async fn write(
            &mut self,
            id: u32,
            _: SftpHandle,
            offset: u64,
            data: Vec<u8>,
        ) -> Result<Status, StatusCode> {
            let mut disk = self.0.lock().unwrap();
            if disk.fail_write {
                return Err(StatusCode::PermissionDenied);
            }
            let offset = offset as usize;
            let size = disk.bytes.len().max(offset + data.len());
            disk.bytes.resize(size, 0);
            disk.bytes[offset..offset + data.len()].copy_from_slice(&data);
            Ok(ok(id))
        }
        async fn read(
            &mut self,
            id: u32,
            _: SftpHandle,
            offset: u64,
            len: u32,
        ) -> Result<Data, StatusCode> {
            let disk = self.0.lock().unwrap();
            if disk.oversized_read {
                return Ok(Data {
                    id,
                    data: vec![0; len as usize + 1],
                });
            }
            let offset = offset as usize;
            if offset >= disk.bytes.len() {
                return Err(StatusCode::Eof);
            }
            // Deliberately short packets: clients must continue until EOF.
            let end = (offset + (len as usize).min(997)).min(disk.bytes.len());
            Ok(Data {
                id,
                data: disk.bytes[offset..end].to_vec(),
            })
        }
        async fn stat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
            let mut disk = self.0.lock().unwrap();
            disk.stats += 1;
            if disk
                .names
                .as_ref()
                .is_some_and(|names| !names.contains(&path))
            {
                return Err(StatusCode::NoSuchFile);
            }
            Ok(Attrs {
                id,
                attrs: FileAttributes {
                    size: Some(disk.bytes.len() as u64),
                    mtime: Some(if disk.saved { 43 } else { 42 }),
                    ..Default::default()
                },
            })
        }
        async fn close(&mut self, id: u32, _: SftpHandle) -> Result<Status, StatusCode> {
            let mut disk = self.0.lock().unwrap();
            disk.closes += 1;
            disk.saved |= disk.save_on_close;
            if disk.fail_close {
                Err(StatusCode::Failure)
            } else {
                Ok(ok(id))
            }
        }
        /// As OpenSSH does, unless `rename_replaces`: a plain rename never replaces. Without `names`,
        /// every target here exists.
        async fn rename(
            &mut self,
            id: u32,
            old: String,
            new: String,
        ) -> Result<Status, StatusCode> {
            let mut disk = self.0.lock().unwrap();
            let refused = disk
                .refused_sources
                .iter()
                .any(|source| old.starts_with(source));
            let replaces = disk.rename_replaces;
            let Some(names) = disk.names.as_mut() else {
                return Err(StatusCode::Failure);
            };
            let taken = names.contains(&new) && !replaces;
            if refused || taken || !names.remove(&old) {
                return Err(StatusCode::Failure);
            }
            names.insert(new.clone());
            disk.renames.push(("rename", old, new));
            Ok(ok(id))
        }
        async fn remove(&mut self, id: u32, path: String) -> Result<Status, StatusCode> {
            let mut disk = self.0.lock().unwrap();
            if !disk.names.as_mut().is_some_and(|names| names.remove(&path)) {
                return Err(StatusCode::NoSuchFile);
            }
            disk.removed.push(path);
            Ok(ok(id))
        }
        async fn extended(
            &mut self,
            id: u32,
            request: String,
            data: Vec<u8>,
        ) -> Result<Packet, StatusCode> {
            if request != POSIX_RENAME {
                return Err(StatusCode::OpUnsupported);
            }
            let mut paths = Vec::new();
            let mut rest = data.as_slice();
            while let Some((length, tail)) = rest.split_first_chunk::<4>() {
                let (path, tail) = tail.split_at(u32::from_be_bytes(*length) as usize);
                paths.push(String::from_utf8(path.to_vec()).unwrap());
                rest = tail;
            }
            let [old, new] = <[String; 2]>::try_from(paths).unwrap();
            self.0
                .lock()
                .unwrap()
                .renames
                .push(("posix-rename", old, new));
            Ok(Packet::Status(ok(id)))
        }
    }

    #[tokio::test]
    async fn approved_overwrite_replaces_through_posix_rename_only() {
        let disk = Arc::new(StdMutex::new(Disk::default()));
        let mut backend = backend(disk.clone()).await;
        backend.posix_rename = true;
        backend.rename("/staging", "/file").await.unwrap();
        // Without consent to replace, the extension is never used.
        let error = backend
            .rename_no_replace("/staging", "/file")
            .await
            .unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::AlreadyExists
        );
        assert_eq!(
            disk.lock().unwrap().renames,
            [("posix-rename", "/staging".to_owned(), "/file".to_owned())]
        );
    }

    fn names(paths: &[&str]) -> Option<std::collections::BTreeSet<String>> {
        Some(paths.iter().map(|path| path.to_string()).collect())
    }

    #[tokio::test]
    async fn without_posix_rename_the_existing_file_is_set_aside_then_removed() {
        let disk = Arc::new(StdMutex::new(Disk {
            names: names(&["/dir/staging", "/dir/file"]),
            ..Default::default()
        }));
        let mut backend = backend(disk.clone()).await;

        backend.rename("/dir/staging", "/dir/file").await.unwrap();

        let disk = disk.lock().unwrap();
        assert_eq!(disk.names, names(&["/dir/file"]));
        let aside = disk.renames[0].2.clone();
        assert!(
            aside.starts_with("/dir/.ftpeach-") && aside.ends_with(".old"),
            "{aside}"
        );
        assert_eq!(
            disk.renames,
            [
                ("rename", "/dir/file".to_owned(), aside.clone()),
                ("rename", "/dir/staging".to_owned(), "/dir/file".to_owned()),
            ]
        );
        assert_eq!(disk.removed, [aside]);
    }

    #[tokio::test]
    async fn a_set_aside_file_is_put_back_when_the_new_one_cannot_take_its_name() {
        let disk = Arc::new(StdMutex::new(Disk {
            names: names(&["/staging", "/file"]),
            refused_sources: vec!["/staging".to_owned()],
            ..Default::default()
        }));
        let mut backend = backend(disk.clone()).await;

        let error = backend.rename("/staging", "/file").await.unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::ReplaceUnsupported
        );

        let disk = disk.lock().unwrap();
        assert_eq!(disk.names, names(&["/staging", "/file"]));
        let aside = disk.renames[0].2.clone();
        assert_eq!(
            disk.renames,
            [
                ("rename", "/file".to_owned(), aside.clone()),
                ("rename", aside, "/file".to_owned()),
            ]
        );
        assert!(disk.removed.is_empty());
    }

    /// Replaces `{dir}/file` with `{dir}/staging` over a connection that is
    /// lost once the old file is set aside: neither rename that follows
    /// reaches the server until the refusals are cleared. Returns the hidden
    /// name the old file was given.
    async fn cut_between_renames(
        dir: &str,
        server: &str,
    ) -> (Arc<StdMutex<Disk>>, SftpBackend, String) {
        let disk = Arc::new(StdMutex::new(Disk {
            names: names(&[&format!("{dir}/staging"), &format!("{dir}/file")]),
            refused_sources: vec![format!("{dir}/staging"), format!("{dir}/.ftpeach-")],
            ..Default::default()
        }));
        let mut backend = backend(disk.clone()).await;
        backend.server = server.to_owned();
        backend
            .rename(&format!("{dir}/staging"), &format!("{dir}/file"))
            .await
            .unwrap_err();
        let aside = disk.lock().unwrap().renames[0].2.clone();
        (disk, backend, aside)
    }

    #[tokio::test]
    async fn a_file_left_aside_is_put_back_before_its_staging_file_goes() {
        let (disk, mut backend, aside) = cut_between_renames("/cut", "cut server").await;
        let staging = "/cut/staging";

        // Failing, it keeps the staging file, since the new version may be
        // there only, and immediately strands the record for the next connection.
        assert!(!crate::protocol::put_back_set_aside(&mut backend, staging).await);
        assert_eq!(disk.lock().unwrap().names, names(&[staging, &aside]));
        assert_eq!(
            crate::protocol::stranded_on("cut server"),
            [crate::protocol::StrandedEntry {
                key: staging.to_owned(),
                delete_staging: true,
            }]
        );
        assert!(crate::protocol::strand_set_aside(staging, "cut server"));
        assert!(crate::protocol::stranded_on("another server").is_empty());

        disk.lock().unwrap().refused_sources.clear();
        assert!(crate::protocol::put_back_set_aside(&mut backend, staging).await);
        assert_eq!(disk.lock().unwrap().names, names(&[staging, "/cut/file"]));
        // Each is put back once.
        assert!(crate::protocol::stranded_on("cut server").is_empty());
        assert!(!crate::protocol::strand_set_aside(staging, "cut server"));
    }

    #[tokio::test]
    async fn a_resumed_upload_that_takes_the_name_removes_the_file_its_pause_left_aside() {
        let (disk, mut backend, aside) = cut_between_renames("/paused", "paused server").await;
        disk.lock().unwrap().refused_sources.clear();

        // The resumed attempt finds the name free and takes it.
        let staging = "/paused/staging";
        backend
            .rename_no_replace(staging, "/paused/file")
            .await
            .unwrap();
        crate::protocol::remove_set_aside(&mut backend, staging).await;

        assert_eq!(disk.lock().unwrap().names, names(&["/paused/file"]));
        assert_eq!(disk.lock().unwrap().removed, [aside]);
        assert!(crate::protocol::put_back_set_aside(&mut backend, staging).await);
    }

    #[tokio::test]
    async fn no_replace_rename_keeps_a_target_the_server_would_overwrite() {
        let disk = Arc::new(StdMutex::new(Disk {
            names: names(&["/staging", "/file"]),
            rename_replaces: true,
            ..Default::default()
        }));
        let mut backend = backend(disk.clone()).await;

        let error = backend
            .rename_no_replace("/staging", "/file")
            .await
            .unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::AlreadyExists
        );
        assert!(disk.lock().unwrap().renames.is_empty());

        backend
            .rename_no_replace("/staging", "/free")
            .await
            .unwrap();
        assert_eq!(disk.lock().unwrap().names, names(&["/file", "/free"]));
    }

    #[tokio::test]
    async fn creating_a_taken_name_says_it_exists_and_opens_nothing_else() {
        let disk = Arc::new(StdMutex::new(Disk {
            names: names(&["/file"]),
            ..Default::default()
        }));
        let mut backend = backend(disk.clone()).await;

        let error = backend.create_file("/file").await.unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::AlreadyExists
        );
        backend.create_file("/free").await.unwrap();
        let disk = disk.lock().unwrap();
        assert!(disk.flags.iter().all(
            |flags| flags.contains(OpenFlags::EXCLUDE) && !flags.contains(OpenFlags::TRUNCATE)
        ));
        assert_eq!(disk.flags.len(), 2);
    }

    async fn backend(disk: Arc<StdMutex<Disk>>) -> SftpBackend {
        let (client, server) = tokio::io::duplex(1024 * 1024);
        russh_sftp::server::run(server, Server(disk)).await;
        let raw = RawSftpSession::new(client);
        raw.init().await.unwrap();
        let store =
            Store::new_at(std::env::temp_dir().join(format!("sftp-test-{}", uuid::Uuid::new_v4())));
        let backend = SftpBackend::new(Arc::new(store));
        *backend.sftp.write().unwrap() = Some(Arc::new(raw));
        backend
    }
    fn data() -> Vec<u8> {
        (0..CHUNK_SIZE * 35 + 123)
            .map(|n| (n % 251) as u8)
            .collect()
    }

    #[tokio::test]
    async fn recursive_listing_refuses_root_and_child_links_without_following_them() {
        for link_root in [false, true] {
            let disk = Arc::new(StdMutex::new(Disk {
                link_root,
                ..Default::default()
            }));
            let mut backend = backend(disk.clone()).await;
            let error = backend.list_for_recursive("/folder").await.err().unwrap();
            assert!(error.to_string().contains("symbolic link"));
            let disk = disk.lock().unwrap();
            assert_eq!(
                disk.stats, 0,
                "recursive listing must never follow a link with STAT"
            );
            assert_eq!(disk.closes, if link_root { 0 } else { 1 });
        }
    }

    #[tokio::test]
    async fn stats_listing_omits_child_symlinks_and_refuses_linked_roots() {
        // Folder containing a regular file and a symlink omits the symlink without calling STAT.
        let disk = Arc::new(StdMutex::new(Disk {
            extra_readdir_files: vec![File::new(
                "report.bin",
                FileAttributes {
                    size: Some(42),
                    permissions: Some(0o100644),
                    ..Default::default()
                },
            )],
            ..Default::default()
        }));
        let mut client = backend(disk.clone()).await;
        let listing = client.list_for_stats("/folder").await.unwrap();
        assert_eq!(listing.skipped_links, 1);
        assert_eq!(listing.entries.len(), 1);
        assert_eq!(listing.entries[0].name, "report.bin");
        assert_eq!(listing.entries[0].size, 42);
        assert_eq!(disk.lock().unwrap().stats, 0);

        // Both lstat-reported symlinks and ProFTPD readlink-only symlinks fail with LinkNotFollowed.
        for (link_root, readlink_root) in [(true, false), (false, true)] {
            let disk = Arc::new(StdMutex::new(Disk {
                link_root,
                readlink_root,
                ..Default::default()
            }));
            let mut client = backend(disk.clone()).await;
            let error = client.list_for_stats("/folder").await.err().unwrap();
            assert_eq!(
                crate::ipc::CommandError::from_anyhow(&error).code,
                ErrorCode::LinkNotFollowed
            );
            assert_eq!(disk.lock().unwrap().closes, 0);
        }
    }

    #[tokio::test]
    async fn relay_round_trip_preserves_every_byte_across_short_reads() {
        let disk = Arc::new(StdMutex::new(Disk::default()));
        let mut backend = backend(disk.clone()).await;
        let expected = data();
        backend
            .upload_from_reader(&mut expected.as_slice(), "/file")
            .await
            .unwrap();
        let mut downloaded = Vec::new();
        backend
            .download_to_writer("/file", &mut downloaded)
            .await
            .unwrap();
        assert_eq!(downloaded, expected);
        assert_eq!(disk.lock().unwrap().closes, 2);
    }

    #[tokio::test]
    async fn resumed_upload_uses_offsets_and_close_failure_never_reports_done() {
        let expected = data();
        let root = std::env::temp_dir().join(format!("sftp-transfer-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let source = root.join("source");
        tokio::fs::write(&source, &expected).await.unwrap();
        for fail_close in [false, true] {
            let disk = Arc::new(StdMutex::new(Disk {
                bytes: expected[..12345].to_vec(),
                fail_close,
                ..Default::default()
            }));
            let mut backend = backend(disk.clone()).await;
            let events = Arc::new(StdMutex::new(Vec::new()));
            let seen = events.clone();
            let result = backend
                .upload(
                    &source,
                    "/file",
                    true,
                    Arc::new(move |info| seen.lock().unwrap().push(info)),
                )
                .await;
            assert_eq!(result.is_err(), fail_close);
            let disk = disk.lock().unwrap();
            assert_eq!(disk.bytes, expected);
            assert_eq!(disk.closes, 1);
            assert_eq!(disk.flags.len(), 1);
            assert_eq!(disk.flags[0].bits(), OpenFlags::WRITE.bits());
            assert_eq!(
                events
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|event| matches!(event, ProgressInfo::Done)),
                !fail_close
            );
        }
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn failed_write_is_preserved_and_handle_is_closed() {
        let disk = Arc::new(StdMutex::new(Disk {
            fail_write: true,
            fail_close: true,
            ..Default::default()
        }));
        let mut backend = backend(disk.clone()).await;
        let error = backend
            .upload_from_reader(&mut data().as_slice(), "/file")
            .await
            .unwrap_err();
        assert!(error.chain().any(|cause| matches!(cause.downcast_ref::<SftpClientError>(), Some(SftpClientError::Status(status)) if status.status_code == StatusCode::PermissionDenied)));
        assert_eq!(disk.lock().unwrap().closes, 1);
    }

    #[tokio::test]
    async fn oversized_range_reply_is_rejected_and_closed() {
        let disk = Arc::new(StdMutex::new(Disk {
            oversized_read: true,
            ..Default::default()
        }));
        let mut backend = backend(disk.clone()).await;
        assert!(backend.read_range("/file", 0, 12).await.is_err());
        assert_eq!(disk.lock().unwrap().closes, 1);
    }

    #[tokio::test]
    async fn download_fetches_one_metadata_snapshot_and_preserves_short_reads() {
        let expected = data();
        let disk = Arc::new(StdMutex::new(Disk {
            bytes: expected.clone(),
            ..Default::default()
        }));
        let mut backend = backend(disk.clone()).await;
        let root = std::env::temp_dir().join(format!("sftp-download-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let target = root.join("target");
        backend
            .download("/file", &target, false, Arc::new(|_| {}))
            .await
            .unwrap();
        assert_eq!(tokio::fs::read(target).await.unwrap(), expected);
        // One before the read, one after it to see the file did not change.
        assert_eq!(disk.lock().unwrap().stats, 2);
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    /// A save on the server while the file was read, even one that keeps its
    /// length, leaves the local file as it was and nothing to resume from.
    #[tokio::test]
    async fn a_file_saved_on_the_server_during_the_download_is_not_put_in_place() {
        let disk = Arc::new(StdMutex::new(Disk {
            bytes: data(),
            save_on_close: true,
            ..Default::default()
        }));
        let mut backend = backend(disk).await;
        let root = std::env::temp_dir().join(format!("sftp-changed-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let target = root.join("target");
        tokio::fs::write(&target, b"original").await.unwrap();
        // Allowed to replace it, so only the check keeps the old file.
        let error = crate::protocol::ALLOW_OVERWRITE
            .scope(
                true,
                backend.download("/file", &target, true, Arc::new(|_| {})),
            )
            .await
            .unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::RemoteChanged
        );
        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"original");
        let mut left = tokio::fs::read_dir(&root).await.unwrap();
        let mut names = Vec::new();
        while let Some(entry) = left.next_entry().await.unwrap() {
            names.push(entry.file_name());
        }
        assert_eq!(names, ["target"]);
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
}

#[cfg(test)]
mod encoding_tests {
    use super::encode_hex;

    #[test]
    fn encodes_lowercase_hex_with_leading_zeroes() {
        assert_eq!(encode_hex(&[0x00, 0x09, 0xaf, 0xff]), "0009afff");
    }
}

#[cfg(test)]
mod path_guard_tests {
    use super::*;

    #[test]
    fn sftp_readdir_names_cannot_cross_a_path_boundary() {
        for name in ["..", ".", "../escape", r"..\escape", "/absolute", "a/b"] {
            assert!(
                !is_safe_path_segment(name),
                "unsafe SFTP name accepted: {name}"
            );
        }
        for name in ["..report.txt", "normal", "文件🙂.txt"] {
            assert!(
                is_safe_path_segment(name),
                "safe SFTP name rejected: {name}"
            );
        }
    }
}

#[cfg(test)]
mod local_integration_tests {
    use super::*;
    use russh::server::{Auth, Msg, Session};
    use russh::{Channel, ChannelId};
    use russh_sftp::protocol::{File, Handle, Name, Status, Version};
    use std::collections::HashMap;
    use tokio::net::TcpListener;

    #[derive(Default)]
    struct TestSshSession {
        channels: Arc<AsyncMutex<HashMap<ChannelId, Channel<Msg>>>>,
    }

    impl russh::server::Handler for TestSshSession {
        type Error = anyhow::Error;

        async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
            if user == "local" && password == "test" {
                Ok(Auth::Accept)
            } else {
                Ok(Auth::reject())
            }
        }

        async fn auth_keyboard_interactive<'a>(
            &mut self,
            user: &str,
            _submethods: &str,
            response: Option<russh::server::Response<'a>>,
        ) -> Result<Auth, Self::Error> {
            if user != "interactive" {
                return Ok(Auth::reject());
            }
            Ok(match response {
                None => Auth::Partial {
                    name: "".into(),
                    instructions: "".into(),
                    prompts: vec![("Password: ".into(), false)].into(),
                },
                Some(mut answers) => {
                    if answers.next().as_deref() == Some(b"test") {
                        Auth::Accept
                    } else {
                        Auth::reject()
                    }
                }
            })
        }

        async fn channel_open_session(
            &mut self,
            channel: Channel<Msg>,
            reply: russh::server::ChannelOpenHandle,
            _session: &mut Session,
        ) -> Result<(), Self::Error> {
            self.channels.lock().await.insert(channel.id(), channel);
            reply.accept().await;
            Ok(())
        }

        async fn subsystem_request(
            &mut self,
            channel_id: ChannelId,
            name: &str,
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            if name != "sftp" {
                session.channel_failure(channel_id)?;
                return Ok(());
            }
            let channel = self
                .channels
                .lock()
                .await
                .remove(&channel_id)
                .expect("opened SFTP channel");
            session.channel_success(channel_id)?;
            russh_sftp::server::run(channel.into_stream(), TestSftpSession::default()).await;
            Ok(())
        }
    }

    #[derive(Default)]
    struct TestSftpSession {
        listed: bool,
    }

    impl russh_sftp::server::Handler for TestSftpSession {
        type Error = StatusCode;

        fn unimplemented(&self) -> Self::Error {
            StatusCode::OpUnsupported
        }

        async fn init(
            &mut self,
            _version: u32,
            _extensions: HashMap<String, String>,
        ) -> Result<Version, Self::Error> {
            Ok(Version::new())
        }

        async fn realpath(&mut self, id: u32, _path: String) -> Result<Name, Self::Error> {
            Ok(Name {
                id,
                files: vec![File::dummy("/")],
            })
        }

        async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, Self::Error> {
            self.listed = false;
            Ok(Handle {
                id,
                handle: path.into(),
            })
        }

        async fn readdir(&mut self, id: u32, handle: SftpHandle) -> Result<Name, Self::Error> {
            if handle.as_bytes() == b"/" && !self.listed {
                self.listed = true;
                let attrs = FileAttributes {
                    size: Some(5),
                    ..Default::default()
                };
                return Ok(Name {
                    id,
                    files: vec![File::new("hello.txt", attrs)],
                });
            }
            Err(StatusCode::Eof)
        }

        async fn close(&mut self, id: u32, _handle: SftpHandle) -> Result<Status, Self::Error> {
            Ok(Status {
                id,
                status_code: StatusCode::Ok,
                error_message: "Ok".to_string(),
                language_tag: "en-US".to_string(),
            })
        }
    }

    fn random_host_key() -> russh::keys::PrivateKey {
        russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::ssh_key::Algorithm::Ed25519)
            .unwrap()
    }

    pub(super) async fn spawn_sftp_server() -> (
        u16,
        Arc<StdMutex<russh::keys::PrivateKey>>,
        tokio::task::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let key = Arc::new(StdMutex::new(random_host_key()));
        let server_key = key.clone();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    return;
                };
                let config = russh::server::Config {
                    auth_rejection_time: Duration::ZERO,
                    auth_rejection_time_initial: Some(Duration::ZERO),
                    keys: vec![server_key.lock().unwrap().clone()],
                    ..Default::default()
                };
                tokio::spawn(async move {
                    if let Ok(running) = russh::server::run_stream(
                        Arc::new(config),
                        socket,
                        TestSshSession::default(),
                    )
                    .await
                    {
                        let _ = running.await;
                    }
                });
            }
        });
        (port, key, handle)
    }

    #[tokio::test]
    async fn password_login_falls_back_to_keyboard_interactive() {
        let (port, _, server) = spawn_sftp_server().await;
        let directory =
            std::env::temp_dir().join(format!("ftpeach-interactive-{}", uuid::Uuid::new_v4()));
        let store = Store::new_at(directory.clone());
        for (password, accepted) in [("test", true), ("wrong", false)] {
            let map = serde_json::json!({
                "protocol": "sftp", "host": "127.0.0.1", "port": port,
                "user": "interactive", "password": password, "strictHostKeyCheck": false
            })
            .as_object()
            .unwrap()
            .clone();
            let config = crate::protocol::config::ConnectionConfig::for_test(&map).unwrap();
            let mut backend = SftpBackend::new(Arc::new(store.clone()));
            assert_eq!(backend.connect(&config).await.is_ok(), accepted);
            assert_eq!(backend.is_connected(), accepted);
            if accepted {
                backend.list("/").await.unwrap();
                backend.disconnect().await.unwrap();
            }
        }
        server.abort();
        drop(store);
        if directory.exists() {
            std::fs::remove_dir_all(directory).unwrap();
        }
    }

    #[tokio::test]
    async fn local_server_pins_reuses_and_rejects_changed_host_key() {
        let (port, server_key, server) = spawn_sftp_server().await;
        let store_dir = std::env::temp_dir().join(format!("ftpeach-sftp-{}", uuid::Uuid::new_v4()));
        let store = Store::new_at(store_dir.clone());
        let map = serde_json::json!({
            "protocol": "sftp",
            "host": "127.0.0.1",
            "port": port,
            "user": "local",
            "password": "test"
        })
        .as_object()
        .unwrap()
        .clone();
        let strict = crate::protocol::config::ConnectionConfig::for_test(&map).unwrap();
        let mut backend = SftpBackend::new(Arc::new(store.clone()));

        // Strict is the default: an unconfirmed first key is refused, and
        // nothing is written, so the next attempt is still a first sighting.
        let error = backend.connect(&strict).await.unwrap_err();
        let refused = error.downcast_ref::<HostKeyMismatchError>().unwrap();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            crate::ipc::ErrorCode::HostKeyMismatch
        );
        assert_eq!(refused.expected, None);
        assert!(!refused.actual.is_empty());
        assert!(!backend.is_connected());
        assert_eq!(
            store.get_known_host_fingerprint("127.0.0.1", port).await,
            None
        );

        let mut map = map;
        map.insert("strictHostKeyCheck".into(), serde_json::Value::Bool(false));
        let config = crate::protocol::config::ConnectionConfig::for_test(&map).unwrap();

        backend.connect(&config).await.unwrap();
        assert!(backend.is_connected());
        assert_eq!(
            backend.ssh_fingerprint(),
            store.get_known_host_fingerprint("127.0.0.1", port).await
        );
        let entries = backend.list("/").await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "hello.txt");
        assert_eq!(entries[0].size, 5);
        backend.disconnect().await.unwrap();

        backend.connect(&config).await.unwrap();
        assert!(backend.is_connected());
        backend.disconnect().await.unwrap();

        *server_key.lock().unwrap() = random_host_key();
        let error = backend.connect(&config).await.unwrap_err();
        let changed = error.downcast_ref::<HostKeyMismatchError>().unwrap();
        // Trust on first use does not extend to a key that changed.
        assert!(changed.expected.is_some());
        assert_ne!(changed.expected.as_deref(), Some(changed.actual.as_str()));
        assert!(!backend.is_connected());

        tokio::fs::remove_dir_all(&store_dir).await.unwrap();
        server.abort();
    }
}

#[cfg(test)]
mod tofu_tests {
    use super::*;
    use russh::keys::{Algorithm, PrivateKey};
    use russh::server::{Auth, Server as _};
    use std::net::SocketAddr;

    #[derive(Clone)]
    struct TestServer;

    impl russh::server::Server for TestServer {
        type Handler = TestSession;
        fn new_client(&mut self, _: Option<SocketAddr>) -> Self::Handler {
            TestSession
        }
    }

    struct TestSession;

    impl russh::server::Handler for TestSession {
        type Error = anyhow::Error;

        async fn auth_password(
            &mut self,
            _user: &str,
            _password: &str,
        ) -> anyhow::Result<Auth, Self::Error> {
            Ok(Auth::Accept)
        }
    }

    fn random_host_key() -> PrivateKey {
        PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap()
    }

    async fn spawn_server(host_key: PrivateKey) -> (u16, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let config = Arc::new(russh::server::Config {
            auth_rejection_time: Duration::from_millis(50),
            auth_rejection_time_initial: Some(Duration::ZERO),
            keys: vec![host_key],
            ..Default::default()
        });
        let mut server = TestServer;
        let handle = tokio::spawn(async move {
            let _ = server.run_on_socket(config, &listener).await;
        });
        (port, handle)
    }

    fn test_store() -> (Store, std::path::PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("ftpeach-sftp-tofu-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        (Store::new_at(dir.clone()), dir)
    }

    enum Outcome {
        Connected,
        Rejected(HostKeyMismatchError),
    }

    async fn try_connect(store: &Store, port: u16) -> Outcome {
        let mismatch = Arc::new(StdMutex::new(None));
        let handler = TofuHandler {
            fingerprint: Arc::new(StdMutex::new(None)),
            known_hosts: Arc::new(store.clone()),
            host: "127.0.0.1".to_string(),
            port,
            mismatch: mismatch.clone(),
            allow_first_pin: true,
        };
        let config = Arc::new(client::Config::default());
        match client::connect(config, ("127.0.0.1", port), handler).await {
            Ok(mut session) => {
                let auth = session
                    .authenticate_password("spike", "spike")
                    .await
                    .unwrap();
                assert!(auth.success());
                let _ = session
                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                    .await;
                Outcome::Connected
            }
            Err(_) => Outcome::Rejected(
                mismatch
                    .lock()
                    .unwrap()
                    .take()
                    .expect("connect failed with no recorded mismatch"),
            ),
        }
    }

    #[tokio::test]
    async fn tofu_pins_matches_and_fails_closed_on_mismatch() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let (store, dir) = test_store();

        let key_a = random_host_key();
        let (port_a, server_a) = spawn_server(key_a).await;
        assert!(
            matches!(try_connect(&store, port_a).await, Outcome::Connected),
            "first sighting should pin and accept"
        );

        assert!(
            matches!(try_connect(&store, port_a).await, Outcome::Connected),
            "repeat connection should match pinned key"
        );
        server_a.abort();

        let key_b = random_host_key();
        let (port_b, server_b) = spawn_server(key_b).await;
        let pinned = store
            .get_known_host_fingerprint("127.0.0.1", port_a)
            .await
            .unwrap();
        store
            .set_known_host_fingerprint("127.0.0.1", port_b, &pinned)
            .await
            .unwrap();
        match try_connect(&store, port_b).await {
            Outcome::Rejected(m) => assert_ne!(
                m.expected.as_deref(),
                Some(m.actual.as_str()),
                "mismatch must report two different fingerprints"
            ),
            Outcome::Connected => panic!("a changed host key must never be silently accepted"),
        }
        server_b.abort();

        let still_pinned = store
            .get_known_host_fingerprint("127.0.0.1", port_b)
            .await
            .unwrap();
        assert_eq!(
            still_pinned, pinned,
            "a rejected mismatch must never be auto-persisted"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sliding_window_handles_zero_small_multiples_short_reads_and_bounds_buffer_on_delayed_head()
     {
        async fn read_packet(server: &mut tokio::io::DuplexStream) -> Vec<u8> {
            let length = server.read_u32().await.unwrap();
            let mut bytes = vec![0; length as usize];
            server.read_exact(&mut bytes).await.unwrap();
            bytes
        }
        async fn write_data(server: &mut tokio::io::DuplexStream, req_id: &[u8], payload: &[u8]) {
            server.write_u32((9 + payload.len()) as u32).await.unwrap();
            server.write_u8(103).await.unwrap(); // SSH_FXP_DATA
            server.write_all(req_id).await.unwrap();
            server.write_u32(payload.len() as u32).await.unwrap();
            server.write_all(payload).await.unwrap();
        }

        // 1. 0-byte file sends zero SSH_FXP_READ packets.
        {
            let (client, mut server) = tokio::io::duplex(64 * 1024);
            let task = tokio::spawn(async move {
                assert_eq!(read_packet(&mut server).await[0], 1);
                server
                    .write_all(&[0, 0, 0, 5, 2, 0, 0, 0, 3])
                    .await
                    .unwrap();
                assert!(
                    tokio::time::timeout(Duration::from_millis(30), server.read_u8())
                        .await
                        .is_err(),
                    "0-byte file must not send any SSH_FXP_READ"
                );
            });
            let raw = Arc::new(RawSftpSession::new(client));
            raw.init().await.unwrap();
            let mut out = Vec::new();
            let progress: ProgressSink = Arc::new(|_| {});
            let count = read_pipelined(
                &raw,
                &SftpHandle::from("f"),
                &mut out,
                0,
                Some(0),
                CHUNK_SIZE,
                &progress,
            )
            .await
            .unwrap();
            assert_eq!(count, 0);
            assert!(out.is_empty());
            task.await.unwrap();
        }

        // 2. Delayed first chunk bounds in_flight + buffered <= window even when total > window * CHUNK_SIZE.
        {
            let read_window = pipeline::window_for_chunk(CHUNK_SIZE);
            let total_chunks = read_window + 3;
            let total = (total_chunks * CHUNK_SIZE) as u64;
            let (client, mut server) = tokio::io::duplex(4 * 1024 * 1024);
            let task = tokio::spawn(async move {
                assert_eq!(read_packet(&mut server).await[0], 1);
                server
                    .write_all(&[0, 0, 0, 5, 2, 0, 0, 0, 3])
                    .await
                    .unwrap();
                let mut first_wave = Vec::new();
                for _ in 0..read_window {
                    first_wave.push(read_packet(&mut server).await);
                }
                async fn answer_chunk(server: &mut tokio::io::DuplexStream, req: &[u8]) {
                    let handle_len = u32::from_be_bytes(req[5..9].try_into().unwrap()) as usize;
                    let offset = u64::from_be_bytes(
                        req[9 + handle_len..17 + handle_len].try_into().unwrap(),
                    );
                    let payload: Vec<u8> = (offset..offset + CHUNK_SIZE as u64)
                        .map(|n| (n % 251) as u8)
                        .collect();
                    write_data(server, &req[1..5], &payload).await;
                }
                // Answer chunks 1..read_window while holding chunk 0.
                for req in &first_wave[1..] {
                    answer_chunk(&mut server, req).await;
                }
                // Because chunk 0 is still unreturned, all read_window-1 replies sit in `buffered`
                // and `in_flight (1) + buffered (read_window - 1) == read_window`: no more reads may be sent!
                assert!(
                    tokio::time::timeout(Duration::from_millis(40), server.read_u8())
                        .await
                        .is_err(),
                    "sliding window must not exceed read_window when head chunk is delayed"
                );
                // Now answer chunk 0 with a short read (half + half) to also exercise short DATA assembly.
                let head = &first_wave[0];
                let half = CHUNK_SIZE / 2;
                let head_part1: Vec<u8> = (0..half as u64).map(|n| (n % 251) as u8).collect();
                write_data(&mut server, &head[1..5], &head_part1).await;
                let head_retry = read_packet(&mut server).await;
                let head_part2: Vec<u8> = (half as u64..CHUNK_SIZE as u64)
                    .map(|n| (n % 251) as u8)
                    .collect();
                write_data(&mut server, &head_retry[1..5], &head_part2).await;

                // Remaining 3 chunks slide in as the window drains.
                for _ in 0..3 {
                    let req = read_packet(&mut server).await;
                    answer_chunk(&mut server, &req).await;
                }
            });
            let raw = Arc::new(RawSftpSession::new(client));
            raw.init().await.unwrap();
            let mut out = Vec::new();
            let progress: ProgressSink = Arc::new(|_| {});
            let count = tokio::time::timeout(
                Duration::from_secs(5),
                read_pipelined(
                    &raw,
                    &SftpHandle::from("f"),
                    &mut out,
                    0,
                    Some(total),
                    CHUNK_SIZE,
                    &progress,
                ),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(count, total);
            assert_eq!(out, (0..total).map(|n| (n % 251) as u8).collect::<Vec<_>>());
            task.await.unwrap();
        }
    }

    #[tokio::test]
    async fn sftp_key_cache_reuses_decrypted_key_skips_corrupt_and_clears_on_disconnect() {
        use russh::keys::ssh_key::{Algorithm, LineEnding, PrivateKey};

        let dir = std::env::temp_dir().join(format!("ftpeach-keycache-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::new_at(dir.join("store"));

        // 1. Corrupt key must fail and must NOT populate the shared cache.
        let corrupt_path = dir.join("corrupt.key");
        std::fs::write(&corrupt_path, b"not-a-valid-key").unwrap();
        let shared: SharedPrivateKey = Arc::new(StdMutex::new(None));
        let (port, server) = spawn_server(random_host_key()).await;
        let bad_map = serde_json::json!({
            "protocol": "sftp", "host": "127.0.0.1", "port": port,
            "user": "local", "useKeyAuth": true,
            "keyPath": corrupt_path.to_string_lossy(), "strictHostKeyCheck": false
        })
        .as_object()
        .unwrap()
        .clone();
        let bad_cfg = crate::protocol::config::ConnectionConfig::for_test(&bad_map).unwrap();
        let mut backend = SftpBackend::with_shared_key(Arc::new(store.clone()), shared.clone());
        assert!(backend.connect(&bad_cfg).await.is_err());
        assert!(
            shared.lock().unwrap().is_none(),
            "corrupt key must never be cached"
        );

        // 2. Passphrase-protected key is decrypted once, cached, and cleared on disconnect.
        let key_path = dir.join("id_ed25519");
        let raw_key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
        let encrypted = raw_key.encrypt(&mut rand::rng(), "secret-pass").unwrap();
        encrypted
            .write_openssh_file(&key_path, LineEnding::LF)
            .unwrap();
        let map = serde_json::json!({
            "protocol": "sftp", "host": "127.0.0.1", "port": port,
            "user": "local", "useKeyAuth": true,
            "keyPath": key_path.to_string_lossy(),
            "keyPassphrase": "secret-pass",
            "strictHostKeyCheck": false
        })
        .as_object()
        .unwrap()
        .clone();
        let cfg = crate::protocol::config::ConnectionConfig::for_test(&map).unwrap();
        // TestSshSession only accepts password auth, so authenticate_publickey returns
        // AuthFailed AFTER the key has been decrypted and cached.
        let _ = backend.connect(&cfg).await;
        assert!(
            shared.lock().unwrap().is_some(),
            "decrypted key should be cached in SharedPrivateKey"
        );
        // Delete key file from disk: a second worker sharing `shared` must still load
        // from the in-memory cache rather than failing with NotFound.
        std::fs::remove_file(&key_path).unwrap();
        let mut worker = SftpBackend::with_shared_key(Arc::new(store.clone()), shared.clone());
        let err = worker.connect(&cfg).await.unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&err).code,
            ErrorCode::AuthFailed,
            "second worker should reuse cached key instead of reading deleted file: {err:#}"
        );

        // Disconnecting clears the cached key immediately.
        backend.disconnect().await.unwrap();
        assert!(
            shared.lock().unwrap().is_none(),
            "disconnect must clear cached private key"
        );

        server.abort();
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn list_entries_pipelines_symlink_stats_for_valid_and_broken_links() {
        use russh_sftp::protocol::{Attrs, File, Handle, Name, Status};
        struct SymlinkServer {
            listed: bool,
        }
        impl russh_sftp::server::Handler for SymlinkServer {
            type Error = StatusCode;
            fn unimplemented(&self) -> Self::Error {
                StatusCode::OpUnsupported
            }
            async fn opendir(&mut self, id: u32, _path: String) -> Result<Handle, Self::Error> {
                Ok(Handle {
                    id,
                    handle: "dir".into(),
                })
            }
            async fn readdir(&mut self, id: u32, _handle: SftpHandle) -> Result<Name, Self::Error> {
                if self.listed {
                    return Err(StatusCode::Eof);
                }
                self.listed = true;
                let link_attrs = FileAttributes {
                    permissions: Some(0o120777),
                    ..Default::default()
                };
                Ok(Name {
                    id,
                    files: vec![
                        File::new("dir_link", link_attrs.clone()),
                        File::new("file_link", link_attrs.clone()),
                        File::new("broken_link", link_attrs),
                    ],
                })
            }
            async fn stat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
                match path.as_str() {
                    "/dir_link" => Ok(Attrs {
                        id,
                        attrs: FileAttributes {
                            permissions: Some(0o040755),
                            ..Default::default()
                        },
                    }),
                    "/file_link" => Ok(Attrs {
                        id,
                        attrs: FileAttributes {
                            permissions: Some(0o100644),
                            size: Some(12),
                            ..Default::default()
                        },
                    }),
                    _ => Err(StatusCode::NoSuchFile),
                }
            }
            async fn close(&mut self, id: u32, _handle: SftpHandle) -> Result<Status, Self::Error> {
                Ok(Status {
                    id,
                    status_code: StatusCode::Ok,
                    error_message: "Ok".into(),
                    language_tag: "en-US".into(),
                })
            }
        }
        let (client, server) = tokio::io::duplex(256 * 1024);
        tokio::spawn(russh_sftp::server::run(
            server,
            SymlinkServer { listed: false },
        ));
        let raw = Arc::new(RawSftpSession::new(client));
        raw.init().await.unwrap();
        let (mut backend, dir) = sftp_with_raw(raw);

        let entries = backend.list("/").await.unwrap();
        let by_name: std::collections::HashMap<_, _> =
            entries.into_iter().map(|e| (e.name.clone(), e)).collect();
        assert!(by_name["dir_link"].is_directory);
        assert!(!by_name["file_link"].is_directory);
        assert!(!by_name["broken_link"].is_directory);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn keepalive_does_not_drop_connection_during_slow_upload() {
        use russh_sftp::protocol::{Attrs, Handle, Status};
        struct SlowWriteServer;
        impl russh_sftp::server::Handler for SlowWriteServer {
            type Error = StatusCode;
            fn unimplemented(&self) -> Self::Error {
                StatusCode::OpUnsupported
            }
            async fn open(
                &mut self,
                id: u32,
                filename: String,
                _: OpenFlags,
                _: FileAttributes,
            ) -> Result<Handle, Self::Error> {
                Ok(Handle {
                    id,
                    handle: filename.into(),
                })
            }
            async fn write(
                &mut self,
                id: u32,
                _: SftpHandle,
                _: u64,
                _: Vec<u8>,
            ) -> Result<Status, Self::Error> {
                // Exceeds keepalive interval (40ms) + probe timeout (60ms).
                tokio::time::sleep(Duration::from_millis(220)).await;
                Ok(Status {
                    id,
                    status_code: StatusCode::Ok,
                    error_message: String::new(),
                    language_tag: String::new(),
                })
            }
            async fn close(&mut self, id: u32, _: SftpHandle) -> Result<Status, Self::Error> {
                Ok(Status {
                    id,
                    status_code: StatusCode::Ok,
                    error_message: String::new(),
                    language_tag: String::new(),
                })
            }
            async fn stat(&mut self, id: u32, _: String) -> Result<Attrs, Self::Error> {
                Ok(Attrs {
                    id,
                    attrs: FileAttributes::empty(),
                })
            }
            async fn rename(
                &mut self,
                id: u32,
                _: String,
                _: String,
            ) -> Result<Status, Self::Error> {
                Ok(Status {
                    id,
                    status_code: StatusCode::Ok,
                    error_message: String::new(),
                    language_tag: String::new(),
                })
            }
        }
        let (client, server) = tokio::io::duplex(256 * 1024);
        tokio::spawn(russh_sftp::server::run(server, SlowWriteServer));
        let raw = Arc::new(RawSftpSession::new(client));
        raw.set_timeout(5);
        raw.init().await.unwrap();
        let (mut backend, dir) = sftp_with_raw(raw);
        backend.keep_alive_handle = Some(SftpBackend::spawn_keep_alive(
            backend.sftp.clone(),
            backend.session.clone(),
            backend.connected.clone(),
            backend.busy.clone(),
            Duration::from_millis(40),
            Duration::from_millis(60),
            backend.logger.clone(),
        ));

        let payload = vec![b'x'; 1024];
        backend
            .upload_from_reader(&mut payload.as_slice(), "/part")
            .await
            .unwrap();
        assert!(
            backend.is_connected(),
            "keepalive must not drop an active slow upload"
        );
        backend.rename("/part", "/final").await.unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    fn sftp_with_raw(raw: Arc<RawSftpSession>) -> (SftpBackend, std::path::PathBuf) {
        let (store, dir) = test_store();
        let backend = SftpBackend::new(Arc::new(store));
        *backend.sftp.write().unwrap() = Some(raw);
        backend.connected.store(true, Ordering::SeqCst);
        (backend, dir)
    }

    async fn silent_sftp_session(
        timeout_secs: u64,
    ) -> (Arc<RawSftpSession>, tokio::task::JoinHandle<()>) {
        let (client, mut peer) = tokio::io::duplex(64 * 1024);
        let silent = tokio::spawn(async move {
            let len = peer.read_u32().await.unwrap();
            let mut init = vec![0u8; len as usize];
            peer.read_exact(&mut init).await.unwrap();
            peer.write_all(&[0, 0, 0, 5, 2, 0, 0, 0, 3]).await.unwrap();
            let _keep_open = peer;
            std::future::pending::<()>().await;
        });
        let raw = Arc::new(RawSftpSession::new(client));
        raw.set_timeout(timeout_secs);
        raw.init().await.unwrap();
        (raw, silent)
    }

    #[tokio::test]
    async fn keepalive_failure_closes_ssh_session() {
        let (port, _, server) = super::local_integration_tests::spawn_sftp_server().await;
        let (store, dir) = test_store();
        let map = serde_json::json!({
            "protocol": "sftp",
            "host": "127.0.0.1",
            "port": port,
            "user": "local",
            "password": "test",
            "strictHostKeyCheck": false
        })
        .as_object()
        .unwrap()
        .clone();
        let config = crate::protocol::config::ConnectionConfig::for_test(&map).unwrap();
        let mut backend = SftpBackend::new(Arc::new(store));
        backend.connect(&config).await.unwrap();
        let ssh = backend.ssh_handle().unwrap();
        assert!(!ssh.is_closed());

        // Replace the SFTP channel with one that completes INIT and then never answers STAT.
        let (raw, silent) = silent_sftp_session(5).await;
        *backend.sftp.write().unwrap() = Some(raw);
        if let Some(handle) = backend.keep_alive_handle.take() {
            handle.abort();
        }
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = events.clone();
        backend.set_log_sink(Some(Arc::new(move |text, kind| {
            recorded.lock().unwrap().push((text, kind));
        })));
        let ka = SftpBackend::spawn_keep_alive(
            backend.sftp.clone(),
            backend.session.clone(),
            backend.connected.clone(),
            backend.busy.clone(),
            Duration::from_millis(20),
            Duration::from_millis(50),
            backend.logger.clone(),
        );
        ka.await.unwrap();

        assert!(!backend.is_connected());
        assert!(
            events.lock().unwrap().iter().any(|(text, kind)| {
                *kind == LogKind::Error
                    && matches!(
                        text,
                        crate::protocol::LogText::Key {
                            key: "keepAliveTimedOut",
                            ..
                        }
                    )
            }),
            "SFTP keepalive timeout must emit a keepAliveTimedOut error log event"
        );
        assert!(
            backend.session.read().unwrap().is_none(),
            "dead keepalive must clear SftpBackend::session"
        );
        assert!(
            ssh.is_closed(),
            "dead keepalive must disconnect the underlying SSH session"
        );

        silent.abort();
        server.abort();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mutations_report_connection_lost_when_session_is_closed() {
        let (raw, silent) = silent_sftp_session(1).await;
        let (mut backend, dir) = sftp_with_raw(raw);
        // `backend.session` is None, representing a closed SSH transport.

        let cases: Vec<(&str, BackendResult<()>)> = vec![
            ("mkdir", backend.mkdir("/dir").await),
            ("create_file", backend.create_file("/file").await),
            ("remove", backend.remove("/file", false).await),
            ("rename", backend.rename("/a", "/b").await),
            ("chmod", backend.chmod("/a", 0o644).await),
            (
                "rename_no_replace",
                backend.rename_no_replace("/a", "/b").await,
            ),
        ];
        for (name, outcome) in cases {
            let err = outcome.expect_err(name);
            assert_eq!(
                crate::ipc::CommandError::from_anyhow(&err).code,
                ErrorCode::ConnectionLost,
                "{name} must map timeout on closed session to ConnectionLost, got: {err:#}"
            );
        }

        silent.abort();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn parse_sftp_limits_negotiates_larger_chunks_safely() {
        let mut openssh = Vec::new();
        for v in [262_144u64, 261_120, 261_120, 1024] {
            openssh.extend_from_slice(&v.to_be_bytes());
        }
        assert_eq!(
            parse_sftp_limits(&openssh),
            Some((MAX_NEGOTIATED_CHUNK_SIZE, MAX_NEGOTIATED_CHUNK_SIZE))
        );

        // Tight packet cap must clamp both read and write chunks below max_packet.
        let mut tight = Vec::new();
        for v in [33_280u64, 131_072, 131_072, 64] {
            tight.extend_from_slice(&v.to_be_bytes());
        }
        assert_eq!(parse_sftp_limits(&tight), Some((32_768, 32_768)));

        // Truncated reply is ignored.
        assert_eq!(parse_sftp_limits(&[0u8; 16]), None);
    }

    #[tokio::test]
    async fn write_pipelined_coalesces_small_reader_chunks() {
        struct FragmentedReader {
            remaining: usize,
            piece: usize,
        }
        impl tokio::io::AsyncRead for FragmentedReader {
            fn poll_read(
                mut self: std::pin::Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
                buf: &mut tokio::io::ReadBuf<'_>,
            ) -> std::task::Poll<std::io::Result<()>> {
                let n = self.remaining.min(self.piece).min(buf.remaining());
                if n > 0 {
                    buf.put_slice(&vec![0x5Au8; n]);
                    self.remaining -= n;
                }
                std::task::Poll::Ready(Ok(()))
            }
        }
        let mut reader = FragmentedReader {
            remaining: 64 * 1024,
            piece: 4 * 1024,
        };
        let mut buf = vec![0u8; 64 * 1024];
        let got = pipeline::read_full_chunk(&mut reader, &mut buf, 0)
            .await
            .unwrap();
        assert_eq!(got, 64 * 1024);
        assert_eq!(
            pipeline::read_full_chunk(&mut reader, &mut buf, 64 * 1024)
                .await
                .unwrap(),
            0
        );
    }
}
