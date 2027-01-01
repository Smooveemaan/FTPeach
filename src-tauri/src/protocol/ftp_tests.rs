use super::*;

#[test]
fn a_refused_port_is_told_apart_from_an_unknown_listing_command() {
    let refused = |code: u32, text: &str| {
        active_mode_refused(&suppaftp::types::Response::new(
            Status::from(code),
            format!("{code} {text}").into_bytes(),
        ))
    };
    assert!(refused(
        500,
        "I won't open a connection to 127.0.0.1 (only to 172.19.0.1)"
    ));
    assert!(refused(500, "Illegal PORT command."));
    assert!(refused(425, "Failed to establish connection."));
    assert!(!refused(500, "Unknown command"));
    assert!(!refused(550, "No such file or directory"));
}

#[tokio::test]
async fn list_reader_rejects_stalls_and_enforces_budgets_before_eof() {
    let (mut writer, mut reader) = tokio::io::duplex(32);
    writer.write_all(b"partial filename").await.unwrap();
    let error = read_list_data(&mut reader, Duration::from_millis(10))
        .await
        .unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&error).code,
        ErrorCode::TimedOut
    );
    for data in [
        vec![b'x'; super::super::MAX_DIRECTORY_TEXT_BYTES + 1],
        vec![b'\n'; super::super::MAX_RAW_DIRECTORY_ENTRIES + 1],
    ] {
        let mut reader = std::io::Cursor::new(data);
        let error = read_list_data(&mut reader, Duration::from_secs(1))
            .await
            .unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::ResourceLimit
        );
    }
}

#[cfg(test)]
mod path_guard_tests {
    use super::*;

    #[test]
    fn parsed_ftp_list_names_cannot_cross_a_path_boundary() {
        let now = Timestamp::now();
        for name in ["..", ".", "../escape", r"..\escape", "folder/file"] {
            let line = format!("-rw-r--r-- 1 owner group 1 Nov 5 2018 {name}");
            let raw = list_parse::parse_line(&line, now).unwrap();
            assert!(
                !is_safe_path_segment(&raw.name),
                "unsafe FTP name accepted: {name}"
            );
        }
        let raw = list_parse::parse_line("-rw-r--r-- 1 owner group 1 Nov 5 2018 ..report.txt", now)
            .unwrap();
        assert!(is_safe_path_segment(&raw.name));
    }
}

#[cfg(test)]
mod local_integration_tests {
    use super::*;
    use base64::Engine;
    use serde_json::json;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{TcpListener, TcpStream};

    const TEST_CERT_DER: &str = "MIIBszCCAVmgAwIBAgIUUg3keFcU1xXWK8BNVb1KynPulV8wCgYIKoZIzj0EAwIwJjEkMCIGA1UEAwwbUnVzdGxzIFJvYnVzdCBSb290IC0gUnVuZyAyMCAXDTc1MDEwMTAwMDAwMFoYDzQwOTYwMTAxMDAwMDAwWjAhMR8wHQYDVQQDDBZyY2dlbiBzZWxmIHNpZ25lZCBjZXJ0MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEud6w4gtZ0xbwJ3E69SSMy5TZfdIifl9L5ZY+hgEe4UiUsBWS32f6Y5NR5Jo8FO1f6o13b3+FvVHREHCGdvppL6NoMGYwFQYDVR0RBA4wDIIKZm9vYmFyLmNvbTAdBgNVHSUEFjAUBggrBgEFBQcDAQYIKwYBBQUHAwIwHQYDVR0OBBYEFELvxbj5tD75n4pYFvJyr+c8qVEiMA8GA1UdEwEB/wQFMAMBAQAwCgYIKoZIzj0EAwIDSAAwRQIhALxSSdUsrRFnwNMu/doBqI8i8u5HdohVAheFTDwObkOMAiASSjULUtkWSD15u/7Sr01Wm9J1MpqW1pobBVqU3CNRlA==";
    const TEST_KEY_DER: &str = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgTbAQpfjAT46fgF4BmP15n37woNG5ZNJmwcqsred/7tmhRANCAAS53rDiC1nTFvAncTr1JIzLlNl90iJ+X0vllj6GAR7hSJSwFZLfZ/pjk1HkmjwU7V/qjXdvf4W9UdEQcIZ2+mkv";

    async fn serve_tls_commands<S>(stream: S)
    where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    {
        let (reader, mut writer) = tokio::io::split(stream);
        let mut lines = BufReader::new(reader).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let command = line.split_whitespace().next().unwrap_or_default();
            let response: &[u8] = match command.to_ascii_uppercase().as_str() {
                "PBSZ" | "PROT" | "OPTS" | "TYPE" | "NOOP" => b"200 OK\r\n",
                "USER" => b"331 Password required\r\n",
                "PASS" if line == "PASS test" => b"230 Logged in\r\n",
                "PASS" => b"530 Login incorrect\r\n",
                "SYST" => b"215 UNIX Type: L8\r\n",
                "FEAT" => b"211-Features\r\n UTF8\r\n211 End\r\n",
                "QUIT" => {
                    writer.write_all(b"221 Goodbye\r\n").await.unwrap();
                    return;
                }
                other => panic!("unexpected FTPS command: {other}"),
            };
            writer.write_all(response).await.unwrap();
        }
    }

    #[tokio::test]
    async fn explicit_ftps_connects_with_tls12_and_tls13() {
        let _ = crate::protocol::tls_crypto_provider().install_default();
        for version in [&rustls::version::TLS12, &rustls::version::TLS13] {
            let decode = |value| {
                base64::engine::general_purpose::STANDARD
                    .decode(value)
                    .unwrap()
            };
            let (port, server) =
                spawn_ftps_server_with_cert(decode(TEST_CERT_DER), decode(TEST_KEY_DER), version)
                    .await;
            let map = json!({
                "protocol": "ftp", "host": "127.0.0.1", "port": port,
                "user": "local", "password": "test", "secure": true,
                "allowInvalidCert": true
            })
            .as_object()
            .unwrap()
            .clone();
            let config = crate::protocol::config::ConnectionConfig::for_test(&map).unwrap();
            let mut backend = FtpBackend::new();
            let result = backend.connect(&config).await;
            server.abort();
            result.unwrap();
            assert!(backend.is_connected());
            backend.disconnect().await.unwrap();
        }
    }

    async fn spawn_ftps_server() -> (u16, tokio::task::JoinHandle<()>) {
        let decode = |value| {
            base64::engine::general_purpose::STANDARD
                .decode(value)
                .unwrap()
        };
        spawn_ftps_server_with_cert(
            decode(TEST_CERT_DER),
            decode(TEST_KEY_DER),
            &rustls::version::TLS12,
        )
        .await
    }

    async fn spawn_ftps_server_with_cert(
        cert_der: Vec<u8>,
        key_der: Vec<u8>,
        version: &'static rustls::SupportedProtocolVersion,
    ) -> (u16, tokio::task::JoinHandle<()>) {
        let cert = rustls_pki_types::CertificateDer::from(cert_der);
        let key = rustls_pki_types::PrivateKeyDer::Pkcs8(
            rustls_pki_types::PrivatePkcs8KeyDer::from(key_der),
        );
        let tls = rustls::ServerConfig::builder_with_provider(Arc::new(
            crate::protocol::tls_crypto_provider(),
        ))
        .with_protocol_versions(&[version])
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)
        .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(tls));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    socket
                        .write_all(b"220 FTPeach local FTPS server\r\n")
                        .await
                        .unwrap();
                    let mut auth = String::new();
                    {
                        let mut reader = BufReader::new(&mut socket);
                        reader.read_line(&mut auth).await.unwrap();
                    }
                    assert_eq!(auth.trim_end(), "AUTH TLS");
                    socket.write_all(b"234 Start TLS\r\n").await.unwrap();
                    if let Ok(tls_stream) = acceptor.accept(socket).await {
                        serve_tls_commands(tls_stream).await;
                    }
                });
            }
        });
        (port, handle)
    }

    /// What the local test server holds: file paths, each five bytes long.
    #[derive(Clone)]
    struct TestServer {
        files: Arc<std::sync::Mutex<std::collections::BTreeSet<String>>>,
        /// Off, SIZE is refused the way servers without RFC 3659 refuse it.
        size_supported: bool,
    }

    impl TestServer {
        fn holding(paths: &[&str], size_supported: bool) -> Self {
            let files = paths.iter().map(|path| path.to_string()).collect();
            Self {
                files: Arc::new(std::sync::Mutex::new(files)),
                size_supported,
            }
        }

        fn has(&self, path: &str) -> bool {
            self.files.lock().unwrap().contains(path)
        }

        fn paths(&self) -> Vec<String> {
            self.files.lock().unwrap().iter().cloned().collect()
        }

        fn listing(&self, dir: &str) -> String {
            let prefix = format!("{}/", dir.trim_end_matches('/'));
            self.files
                .lock()
                .unwrap()
                .iter()
                .filter_map(|path| path.strip_prefix(&prefix))
                .filter(|name| !name.contains('/'))
                .map(|name| format!("-rw-r--r-- 1 owner group 5 Nov 05 2018 {name}\r\n"))
                .collect()
        }

        fn rename(&self, from: &str, to: &str) {
            let mut files = self.files.lock().unwrap();
            files.remove(from);
            files.insert(to.to_owned());
        }
    }

    fn local_config(port: u16) -> crate::protocol::config::ConnectionConfig {
        let config = json!({
            "protocol": "ftp",
            "host": "127.0.0.1",
            "port": port,
            "user": "local",
            "password": "test"
        })
        .as_object()
        .unwrap()
        .clone();
        crate::protocol::config::ConnectionConfig::for_test(&config).unwrap()
    }

    async fn serve_control(socket: TcpStream, server: TestServer) {
        let (reader, mut writer) = socket.into_split();
        let mut lines = BufReader::new(reader).lines();
        let mut passive_listener: Option<TcpListener> = None;
        let mut renaming: Option<String> = None;
        // `/saved` is saved again, keeping its length, while it is retrieved.
        let mut saved = false;
        // How many requests for a passive port this connection still refuses.
        let mut busy_passive = if server.has("/busy-passive") {
            usize::MAX
        } else if server.has("/busy-passive-twice") {
            2
        } else {
            0
        };
        writer
            .write_all(b"220 FTPeach local test server\r\n")
            .await
            .unwrap();

        while let Ok(Some(line)) = lines.next_line().await {
            let (command, argument) = line
                .split_once(' ')
                .map_or((line.as_str(), ""), |(command, argument)| {
                    (command, argument)
                });
            match command.to_ascii_uppercase().as_str() {
                "OPTS" if server.has("/reject-opts") => {
                    writer.write_all(b"504 Unknown command\r\n").await.unwrap()
                }
                "OPTS" if server.has("/close-opts") => {
                    writer
                        .write_all(b"421 Service unavailable\r\n")
                        .await
                        .unwrap();
                    return;
                }
                "OPTS" => writer.write_all(b"200 UTF8 enabled\r\n").await.unwrap(),
                "USER" => writer
                    .write_all(b"331 Password required\r\n")
                    .await
                    .unwrap(),
                // The password arrives as typed, not as a redaction placeholder.
                "PASS" if line == "PASS test" => {
                    writer.write_all(b"230 Logged in\r\n").await.unwrap()
                }
                "PASS" => writer.write_all(b"530 Login incorrect\r\n").await.unwrap(),
                "SYST" => writer.write_all(b"215 UNIX Type: L8\r\n").await.unwrap(),
                "FEAT" => writer
                    .write_all(b"211-Features\r\n UTF8\r\n EPSV\r\n211 End\r\n")
                    .await
                    .unwrap(),
                "TYPE" => writer.write_all(b"200 Type set\r\n").await.unwrap(),
                "EPSV" | "PASV" if busy_passive > 0 => {
                    busy_passive -= 1;
                    writer
                        .write_all(b"425 Unable to identify the local data socket: Address already in use\r\n")
                        .await
                        .unwrap();
                }
                "EPSV" => {
                    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                    let port = listener.local_addr().unwrap().port();
                    passive_listener = Some(listener);
                    writer
                        .write_all(
                            format!("229 Entering Extended Passive Mode (|||{port}|)\r\n")
                                .as_bytes(),
                        )
                        .await
                        .unwrap();
                }
                "PASV" => {
                    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                    let port = listener.local_addr().unwrap().port();
                    passive_listener = Some(listener);
                    writer
                        .write_all(
                            format!(
                                "227 Entering Passive Mode (127,0,0,1,{},{})\r\n",
                                port / 256,
                                port % 256
                            )
                            .as_bytes(),
                        )
                        .await
                        .unwrap();
                }
                "LIST" => {
                    let listing = server.listing(if argument.is_empty() { "/" } else { argument });
                    writer
                        .write_all(b"150 Opening data connection\r\n")
                        .await
                        .unwrap();
                    let listener = passive_listener.take().expect("PASV/EPSV before LIST");
                    let (mut data, _) = listener.accept().await.unwrap();
                    data.write_all(listing.as_bytes()).await.unwrap();
                    data.shutdown().await.unwrap();
                    writer
                        .write_all(b"226 Transfer complete\r\n")
                        .await
                        .unwrap();
                }
                "SIZE" => {
                    if argument == "/drop-size" {
                        return;
                    }
                    let reply: &[u8] = if !server.size_supported {
                        b"502 Command not implemented\r\n"
                    } else if server.has(argument)
                        // Like IIS, which finds a file whatever the case.
                        || server.has("/ignore-case")
                            && server.paths().iter().any(|path| path.eq_ignore_ascii_case(argument))
                    {
                        b"213 5\r\n"
                    } else {
                        b"550 No such file\r\n"
                    };
                    writer.write_all(reply).await.unwrap();
                }
                "MDTM" if saved && argument == "/saved" => {
                    writer.write_all(b"213 20260911000001\r\n").await.unwrap()
                }
                "MDTM" => writer.write_all(b"213 20260911000000\r\n").await.unwrap(),
                "RETR" => {
                    writer
                        .write_all(b"150 Opening data connection\r\n")
                        .await
                        .unwrap();
                    let (mut data, _) = passive_listener.take().unwrap().accept().await.unwrap();
                    data.write_all(b"hello").await.unwrap();
                    if argument == "/extra" {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        let _ = data.write_all(b"!").await;
                    }
                    let _ = data.shutdown().await;
                    saved |= argument == "/saved";
                    let _ = writer.write_all(b"226 Transfer complete\r\n").await;
                }
                "RNFR" => {
                    renaming = Some(argument.to_owned());
                    writer.write_all(b"350 Ready for RNTO\r\n").await.unwrap();
                }
                "RNTO" => {
                    // Like most servers, a rename replaces whatever stood there.
                    server.rename(&renaming.take().expect("RNFR before RNTO"), argument);
                    writer.write_all(b"250 Renamed\r\n").await.unwrap();
                }
                "QUIT" => {
                    writer.write_all(b"221 Goodbye\r\n").await.unwrap();
                    return;
                }
                "NOOP" => {
                    let reply: &[u8] = if server.has("/reject-noop") {
                        b"421 Service unavailable\r\n"
                    } else {
                        b"200 Still here\r\n"
                    };
                    writer.write_all(reply).await.unwrap();
                }
                other => panic!("unexpected FTP command: {other} {argument}"),
            }
        }
    }

    async fn spawn_ftp_server(server: TestServer) -> (u16, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(serve_control(socket, server.clone()));
            }
        });
        (port, handle)
    }

    #[tokio::test]
    async fn optional_utf8_refusal_is_a_response_but_service_loss_is_an_error() {
        for (marker, succeeds) in [("/reject-opts", true), ("/close-opts", false)] {
            let (port, server) = spawn_ftp_server(TestServer::holding(&[marker], true)).await;
            let mut backend = FtpBackend::new();
            let logs = Arc::new(std::sync::Mutex::new(Vec::new()));
            let captured = logs.clone();
            backend.set_log_sink(Some(Arc::new(move |text, kind| {
                captured.lock().unwrap().push((text, kind));
            })));
            assert_eq!(backend.connect(&local_config(port)).await.is_ok(), succeeds);
            {
                let logs = logs.lock().unwrap();
                let raw: Vec<_> = logs
                    .iter()
                    .filter_map(|(text, kind)| match text {
                        LogText::Raw(text) => Some((text.as_str(), kind)),
                        _ => None,
                    })
                    .collect();
                assert_eq!(
                    raw.iter()
                        .filter(|(text, _)| *text == "OPTS UTF8 ON")
                        .count(),
                    1
                );
                let opts = raw
                    .iter()
                    .position(|(text, _)| *text == "OPTS UTF8 ON")
                    .unwrap();
                let pass = raw
                    .iter()
                    .position(|(text, _)| *text == "PASS ****")
                    .unwrap();
                assert!(opts > pass);
                if succeeds {
                    assert!(!logs.iter().any(|(_, kind)| matches!(kind, LogKind::Error)));
                    assert!(
                        raw.iter()
                            .any(|(text, kind)| text.contains("504 Unknown command")
                                && matches!(kind, LogKind::Response))
                    );
                } else {
                    assert!(
                        raw.iter()
                            .any(|(text, kind)| text.contains("421")
                                && matches!(kind, LogKind::Error))
                    );
                }
            }
            backend.disconnect().await.unwrap();
            server.abort();
        }
    }

    #[tokio::test]
    async fn failed_metadata_transport_discards_connection_but_refusal_does_not() {
        let (port, server) = spawn_ftp_server(TestServer::holding(&[], false)).await;
        let mut backend = FtpBackend::new();
        backend.connect(&local_config(port)).await.unwrap();
        assert_eq!(backend.known_size("/unsupported").await, None);
        assert!(backend.is_connected());
        assert_eq!(backend.known_size("/drop-size").await, None);
        assert!(!backend.is_connected());
        assert!(backend.stream.lock().await.is_none());
        server.abort();
    }

    /// Pure-FTPd answers 425 when two of its sessions pick the same passive
    /// port at the same moment, and picks another port when asked again.
    #[tokio::test]
    async fn a_passive_port_the_server_could_not_open_is_asked_for_again() {
        let files = ["/busy-passive-twice", "/hello.txt"];
        let (port, server) = spawn_ftp_server(TestServer::holding(&files, true)).await;
        let mut backend = FtpBackend::new();
        backend.connect(&local_config(port)).await.unwrap();
        let entries = backend.list("/").await.unwrap();
        assert!(entries.iter().any(|entry| entry.name == "hello.txt"));
        backend.disconnect().await.unwrap();
        server.abort();

        // A server with no port to give is not asked for ever.
        let (port, server) = spawn_ftp_server(TestServer::holding(&["/busy-passive"], true)).await;
        let mut backend = FtpBackend::new();
        backend.connect(&local_config(port)).await.unwrap();
        let Err(error) = backend.list("/").await else {
            panic!("a listing went through without a passive port");
        };
        assert!(format!("{error:#}").contains("425"), "{error:#}");
        server.abort();
    }

    #[tokio::test]
    async fn download_rejects_extra_bytes_arriving_after_advertised_size() {
        let (port, server) = spawn_ftp_server(TestServer::holding(&["/extra"], true)).await;
        let mut backend = FtpBackend::new();
        backend.connect(&local_config(port)).await.unwrap();
        let root = std::env::temp_dir().join(format!("ftp-extra-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let target = root.join("target");
        tokio::fs::write(&target, b"original").await.unwrap();
        let error = tokio::time::timeout(
            Duration::from_secs(3),
            backend.download("/extra", &target, false, Arc::new(|_| {})),
        )
        .await
        .unwrap()
        .unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::IntegrityMismatch
        );
        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"original");
        assert!(!backend.is_connected());
        backend.disconnect().await.unwrap();
        server.abort();
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    /// A save on the server while the file was read, even one that keeps its
    /// length, leaves the local file as it was.
    #[tokio::test]
    async fn a_file_saved_on_the_server_during_the_download_is_not_put_in_place() {
        let (port, server) = spawn_ftp_server(TestServer::holding(&["/saved"], true)).await;
        let mut backend = FtpBackend::new();
        backend.connect(&local_config(port)).await.unwrap();
        let root = std::env::temp_dir().join(format!("ftp-saved-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let target = root.join("target");
        tokio::fs::write(&target, b"original").await.unwrap();
        // Allowed to replace it, so only the check keeps the old file.
        let error = crate::protocol::ALLOW_OVERWRITE
            .scope(
                true,
                backend.download("/saved", &target, true, Arc::new(|_| {})),
            )
            .await
            .unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::RemoteChanged
        );
        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"original");
        // Nothing to resume from: the partial and its record are gone.
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
        backend.disconnect().await.unwrap();
        server.abort();
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn rejected_keep_alive_marks_connection_lost() {
        let (port, server) = spawn_ftp_server(TestServer::holding(&["/reject-noop"], true)).await;
        let mut backend = FtpBackend::new();
        backend.connect(&local_config(port)).await.unwrap();
        backend.keep_alive_handle.take().unwrap().abort();
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = events.clone();
        backend.set_log_sink(Some(Arc::new(move |text, kind| {
            recorded.lock().unwrap().push((text, kind));
        })));
        let keep_alive = FtpBackend::spawn_keep_alive(
            backend.stream.clone(),
            backend.busy.clone(),
            backend.connected.clone(),
            Duration::from_millis(10),
            backend.logger.clone(),
        );
        tokio::time::timeout(Duration::from_secs(2), keep_alive)
            .await
            .unwrap()
            .unwrap();
        assert!(!backend.is_connected());
        assert!(backend.stream.lock().await.is_none());
        let logged = events.lock().unwrap();
        assert!(
            logged.iter().any(|(text, kind)| {
                *kind == LogKind::Error
                    && matches!(
                        text,
                        LogText::Key {
                            key: "keepAliveLost",
                            ..
                        }
                    )
            }),
            "keepalive NOOP failure must emit a keepAliveLost error log event"
        );
        server.abort();
    }

    #[tokio::test]
    async fn listing_preserves_trailing_spaces_in_remote_names() {
        let (port, server) = spawn_ftp_server(TestServer::holding(&["/hello.txt "], true)).await;
        let mut backend = FtpBackend::new();
        backend.connect(&local_config(port)).await.unwrap();
        assert_eq!(backend.list("/").await.unwrap()[0].name, "hello.txt ");
        backend.disconnect().await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn cancelled_control_operation_discards_the_socket() {
        let (port, server) = spawn_ftp_server(TestServer::holding(&[], true)).await;
        let mut backend = FtpBackend::new();
        backend.connect(&local_config(port)).await.unwrap();
        let result = tokio::time::timeout(
            Duration::from_millis(20),
            backend.with_stream(|_| Box::pin(std::future::pending::<BackendResult<()>>())),
        )
        .await;
        assert!(result.is_err());
        assert!(!backend.is_connected());
        assert!(backend.stream.lock().await.is_none());
        backend.disconnect().await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn no_replace_rename_refuses_a_taken_target_and_moves_onto_a_free_one() {
        let _ = crate::protocol::tls_crypto_provider().install_default();
        for size_supported in [true, false] {
            let files = TestServer::holding(&["/staged.part", "/taken.txt"], size_supported);
            let (port, server) = spawn_ftp_server(files.clone()).await;
            let mut backend = FtpBackend::new();
            backend.connect(&local_config(port)).await.unwrap();

            // RNTO would replace it; the check before RNFR is all that stops it.
            let error = backend
                .rename_no_replace("/staged.part", "/taken.txt")
                .await
                .unwrap_err();
            assert!(format!("{error:#}").contains("already exists"), "{error:#}");
            assert_eq!(files.paths(), ["/staged.part", "/taken.txt"]);

            backend
                .rename_no_replace("/staged.part", "/free.txt")
                .await
                .unwrap();
            assert_eq!(files.paths(), ["/free.txt", "/taken.txt"]);
            backend.disconnect().await.unwrap();
            server.abort();
        }
    }

    #[tokio::test]
    async fn a_server_that_ignores_case_lets_a_name_change_only_its_case() {
        let _ = crate::protocol::tls_crypto_provider().install_default();
        let files = TestServer::holding(&["/ignore-case", "/a.txt", "/b.txt", "/B.txt"], true);
        let (port, server) = spawn_ftp_server(files.clone()).await;
        let mut backend = FtpBackend::new();
        backend.connect(&local_config(port)).await.unwrap();
        backend.rename_no_replace("/a.txt", "/A.txt").await.unwrap();
        // A file listed under exactly the new spelling is still in the way.
        let error = backend
            .rename_no_replace("/b.txt", "/B.txt")
            .await
            .unwrap_err();
        assert!(format!("{error:#}").contains("already exists"), "{error:#}");
        assert_eq!(
            files.paths(),
            ["/A.txt", "/B.txt", "/b.txt", "/ignore-case"]
        );
        backend.disconnect().await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn local_server_supports_connect_list_disconnect_and_reconnect() {
        let _ = crate::protocol::tls_crypto_provider().install_default();
        let (port, server) = spawn_ftp_server(TestServer::holding(&["/hello.txt"], true)).await;
        let config = local_config(port);
        let mut backend = FtpBackend::new();

        backend.connect(&config).await.unwrap();
        assert!(backend.is_connected());
        let entries = backend.list("/").await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "hello.txt");
        assert_eq!(entries[0].size, 5);
        backend.disconnect().await.unwrap();
        assert!(!backend.is_connected());

        backend.connect(&config).await.unwrap();
        assert!(backend.is_connected());
        assert_eq!(backend.list("/").await.unwrap().len(), 1);
        backend.disconnect().await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn local_ftps_server_rejects_bad_certificate_unless_explicitly_allowed() {
        let _ = crate::protocol::tls_crypto_provider().install_default();
        let (port, server) = spawn_ftps_server().await;
        let make_config = |allow_invalid_cert| {
            let map = json!({
                "protocol": "ftp",
                "host": "127.0.0.1",
                "port": port,
                "user": "local",
                "password": "test",
                "secure": true,
                "allowInvalidCert": allow_invalid_cert
            })
            .as_object()
            .unwrap()
            .clone();
            crate::protocol::config::ConnectionConfig::for_test(&map).unwrap()
        };

        let mut strict_backend = FtpBackend::new();
        let error = strict_backend
            .connect(&make_config(false))
            .await
            .unwrap_err();
        assert!(format!("{error:#}").contains("TLS handshake failed"));
        assert!(!strict_backend.is_connected());

        let mut permissive_backend = FtpBackend::new();
        permissive_backend
            .connect(&make_config(true))
            .await
            .unwrap();
        assert!(permissive_backend.is_connected());
        permissive_backend.disconnect().await.unwrap();
        assert!(!permissive_backend.is_connected());
        server.abort();
    }

    /// Turning certificate checks off is said once in the log, as an error, and
    /// never for a connection that checks or that has no TLS at all.
    #[tokio::test]
    async fn an_unchecked_ftps_certificate_is_warned_about_once_and_only_over_tls() {
        let _ = crate::protocol::tls_crypto_provider().install_default();
        let warnings = |port: u16, secure: bool, allow_invalid_cert: bool| async move {
            let lines = Arc::new(std::sync::Mutex::new(Vec::new()));
            let sink = lines.clone();
            let mut backend = FtpBackend::new();
            backend.set_log_sink(Some(Arc::new(move |text, kind| {
                if let LogText::Raw(line) = text {
                    sink.lock().unwrap().push((line, kind));
                }
            })));
            let map = json!({
                "protocol": "ftp",
                "host": "127.0.0.1",
                "port": port,
                "user": "local",
                "password": "test",
                "secure": secure,
                "allowInvalidCert": allow_invalid_cert
            })
            .as_object()
            .unwrap()
            .clone();
            let config = crate::protocol::config::ConnectionConfig::for_test(&map).unwrap();
            let _ = backend.connect(&config).await;
            let _ = backend.disconnect().await;
            let lines = lines.lock().unwrap();
            lines
                .iter()
                .filter(|(line, kind)| {
                    line.contains("certificate verification is disabled")
                        && matches!(kind, LogKind::Error)
                })
                .count()
        };

        let (port, server) = spawn_ftps_server().await;
        assert_eq!(warnings(port, true, true).await, 1);
        assert_eq!(warnings(port, true, false).await, 0);
        server.abort();

        let (port, server) = spawn_ftp_server(TestServer::holding(&[], true)).await;
        assert_eq!(warnings(port, false, true).await, 0);
        server.abort();
    }

    const MATCHING_ROOT_CERT_DER: &str = "MIIBhDCCASqgAwIBAgIUb+aUDSU0xdgv8DyDqyweoBbNY2IwCgYIKoZIzj0EAwIwHzEdMBsGA1UEAwwUZnRwZWFjaC10ZXN0LXJvb3QtY2EwIBcNMjYwODI5MTg1NDE5WhgPMjEyNjA4MDUxODU0MTlaMB8xHTAbBgNVBAMMFGZ0cGVhY2gtdGVzdC1yb290LWNhMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAER9qbh6qJqIt9daFwpqqwfliFHFlIGfaCJWAb2dFxrNuzd91LsTjvW/RlheCJMzIZrv83d/L6mqt8UgL+LDHhqqNCMEAwDwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8BAf8EBAMCAQYwHQYDVR0OBBYEFMaBfeeoVBs54Dvo0Sfk0qNhgO/GMAoGCCqGSM49BAMCA0gAMEUCIFkn2z+GloHeuNRJr922v1nlK2+yr0b6dJ7pLXY0IwL8AiEAjGntu0RK6TTuIuTdP0uNbMAUnGGDOdYQHYoKLm6amWo=";
    const MATCHING_LEAF_CERT_DER: &str = "MIIBvzCCAWWgAwIBAgIUWjQBguKnJwGAYeIVifukEv8gnDkwCgYIKoZIzj0EAwIwHzEdMBsGA1UEAwwUZnRwZWFjaC10ZXN0LXJvb3QtY2EwIBcNMjYwODI5MTg1NDIwWhgPMjEyNjA4MDUxODU0MjBaMBQxEjAQBgNVBAMMCTEyNy4wLjAuMTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABHwttXYm5NqoSl/OAECWZCe+05Xox2b1CRbi5DD06G+giQwHY2Y/OdPLLi9/RXmlRbaZIylbZ248cz9z5a4xamyjgYcwgYQwDAYDVR0TAQH/BAIwADAOBgNVHQ8BAf8EBAMCB4AwEwYDVR0lBAwwCgYIKwYBBQUHAwEwDwYDVR0RBAgwBocEfwAAATAdBgNVHQ4EFgQUcbODXE4zLwiGgbRcN2o6vZdCIC4wHwYDVR0jBBgwFoAUxoF956hUGzngO+jRJ+TSo2GA78YwCgYIKoZIzj0EAwIDSAAwRQIhAJJuw37Zo/u97GiDu39z8qbWMjxpTeRRM1h0KbcCESjtAiBeUGrcOteQZ4pTaMyuv6UPfKQzaGxxroBQoJeasrY9Ug==";
    const MATCHING_LEAF_KEY_DER: &str = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgno6yGLnBy7FvEU9JgjG1Xq0iKPB4ZGEDELeHt/rFhxWhRANCAAR8LbV2JuTaqEpfzgBAlmQnvtOV6Mdm9QkW4uQw9OhvoIkMB2NmPznTyy4vf0V5pUW2mSMpW2duPHM/c+WuMWps";

    const WRONG_CA_CERT_PEM: &str = "-----BEGIN CERTIFICATE-----
MIIBkDCCATWgAwIBAgIUT5Izs46mU5CLqTxbYVK1FHSzVnEwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRdW5yZWxhdGVkLWNhLnRlc3QwIBcNMjYwODI5MTg1MDQyWhgP
MjEyNjA4MDUxODUwNDJaMBwxGjAYBgNVBAMMEXVucmVsYXRlZC1jYS50ZXN0MFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE+KFxAsEm8gU/GoOGhY09s8bFkO20BY5A
fP5sRvzIuAGeIm9iJcFey4X/9lGMNuR7QmkBQhyYbFu9hiCyR83buaNTMFEwHQYD
VR0OBBYEFFinzsbHuiL5d5gQHsvPCiwLDahMMB8GA1UdIwQYMBaAFFinzsbHuiL5
d5gQHsvPCiwLDahMMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSQAwRgIh
ALLCQwcz39/hflNRSxKoOe11ejzMMeCgyTDNqsiDMxVSAiEAzbZlpHjZq001C5vi
nfhou3BTAtiYqzFm/Rh6t9+2OLA=
-----END CERTIFICATE-----
";

    fn pem_wrap_certificate(base64_der: &str) -> String {
        let mut pem = String::from("-----BEGIN CERTIFICATE-----\n");
        for chunk in base64_der.as_bytes().chunks(64) {
            pem.push_str(std::str::from_utf8(chunk).unwrap());
            pem.push('\n');
        }
        pem.push_str("-----END CERTIFICATE-----\n");
        pem
    }

    #[tokio::test]
    async fn local_ftps_server_accepts_a_matching_custom_ca_and_rejects_a_mismatched_one() {
        let _ = crate::protocol::tls_crypto_provider().install_default();
        let decode = |value| {
            base64::engine::general_purpose::STANDARD
                .decode(value)
                .unwrap()
        };
        let (port, server) = spawn_ftps_server_with_cert(
            decode(MATCHING_LEAF_CERT_DER),
            decode(MATCHING_LEAF_KEY_DER),
            &rustls::version::TLS12,
        )
        .await;
        let dir =
            std::env::temp_dir().join(format!("ftpeach-ca-cert-test-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let matching_ca_path = dir.join("matching-ca.pem");
        let wrong_ca_path = dir.join("wrong-ca.pem");
        tokio::fs::write(
            &matching_ca_path,
            pem_wrap_certificate(MATCHING_ROOT_CERT_DER),
        )
        .await
        .unwrap();
        tokio::fs::write(&wrong_ca_path, WRONG_CA_CERT_PEM)
            .await
            .unwrap();

        let make_config = |ca_cert_path: &std::path::Path| {
            let map = json!({
                "protocol": "ftp",
                "host": "127.0.0.1",
                "port": port,
                "user": "local",
                "password": "test",
                "secure": true,
                "caCertPath": ca_cert_path.to_string_lossy(),
            })
            .as_object()
            .unwrap()
            .clone();
            crate::protocol::config::ConnectionConfig::for_test(&map).unwrap()
        };

        let mut wrong_ca_backend = FtpBackend::new();
        let error = wrong_ca_backend
            .connect(&make_config(&wrong_ca_path))
            .await
            .unwrap_err();
        assert!(format!("{error:#}").contains("TLS handshake failed"));
        assert!(!wrong_ca_backend.is_connected());

        let mut matching_ca_backend = FtpBackend::new();
        matching_ca_backend
            .connect(&make_config(&matching_ca_path))
            .await
            .unwrap();
        assert!(matching_ca_backend.is_connected());
        matching_ca_backend.disconnect().await.unwrap();

        server.abort();
        let _ = tokio::fs::remove_dir_all(dir).await;
    }

    #[derive(Clone, Copy, Debug)]
    enum Flood {
        /// One line that never ends.
        Line,
        /// Continuation lines that never reach a terminal line.
        Lines,
        /// Half a reply, then silence with the connection held open.
        Stall,
    }

    /// A server that answers everything with `flood` and never closes the
    /// connection.
    async fn spawn_flooding_server(
        flood: Flood,
        tls: Option<tokio_rustls::TlsAcceptor>,
    ) -> (u16, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let tls = tls.clone();
                tokio::spawn(async move {
                    let mut stream: Box<dyn TlsOrPlain> = match tls {
                        None => Box::new(socket),
                        Some(acceptor) => {
                            socket
                                .write_all(b"220 FTPeach flooding server\r\n")
                                .await
                                .unwrap();
                            let mut auth = String::new();
                            {
                                let mut reader = BufReader::new(&mut socket);
                                reader.read_line(&mut auth).await.unwrap();
                            }
                            socket.write_all(b"234 Start TLS\r\n").await.unwrap();
                            let Ok(tls_stream) = acceptor.accept(socket).await else {
                                return;
                            };
                            Box::new(tls_stream)
                        }
                    };
                    let (start, filler): (&[u8], Vec<u8>) = match flood {
                        Flood::Line => (b"220-", vec![b'x'; 1024]),
                        Flood::Lines => (b"220-still going\r\n", b"220-still going\r\n".repeat(64)),
                        Flood::Stall => (b"220-half a rep", Vec::new()),
                    };
                    if stream.write_all(start).await.is_err() {
                        return;
                    }
                    if filler.is_empty() {
                        return std::future::pending().await;
                    }
                    // Never a terminal line and never EOF: the client has to
                    // stop on its own budget.
                    while stream.write_all(&filler).await.is_ok() {
                        tokio::task::yield_now().await;
                    }
                });
            }
        });
        (port, handle)
    }

    trait TlsOrPlain: tokio::io::AsyncWrite + Unpin + Send {}
    impl<T: tokio::io::AsyncWrite + Unpin + Send> TlsOrPlain for T {}

    fn flooding_config(
        port: u16,
        secure: bool,
        encoding: &str,
        timeout_ms: u64,
    ) -> crate::protocol::config::ConnectionConfig {
        let map = json!({
            "protocol": "ftp",
            "host": "127.0.0.1",
            "port": port,
            "user": "local",
            "password": "test",
            "secure": secure,
            "allowInvalidCert": secure,
            "encoding": encoding,
            "timeout": timeout_ms
        })
        .as_object()
        .unwrap()
        .clone();
        crate::protocol::config::ConnectionConfig::for_test(&map).unwrap()
    }

    pub(super) fn flooding_tls() -> tokio_rustls::TlsAcceptor {
        let _ = crate::protocol::tls_crypto_provider().install_default();
        let decode = |value| {
            base64::engine::general_purpose::STANDARD
                .decode(value)
                .unwrap()
        };
        let cert = rustls_pki_types::CertificateDer::from(decode(TEST_CERT_DER));
        let key = rustls_pki_types::PrivateKeyDer::Pkcs8(
            rustls_pki_types::PrivatePkcs8KeyDer::from(decode(TEST_KEY_DER)),
        );
        let tls = rustls::ServerConfig::builder_with_provider(Arc::new(
            crate::protocol::tls_crypto_provider(),
        ))
        .with_protocol_versions(&[&rustls::version::TLS12])
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)
        .unwrap();
        tokio_rustls::TlsAcceptor::from(Arc::new(tls))
    }

    const FLOODED_CHANNELS: [(bool, &str); 3] = [(false, ""), (true, ""), (false, "windows-1251")];

    #[tokio::test]
    async fn implicit_ftps_is_rejected_as_a_tls_negotiation_error() {
        let acceptor = flooding_tls();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (_initial, _) = listener.accept().await.unwrap();
            let (probe, _) = listener.accept().await.unwrap();
            let mut tls = acceptor.accept(probe).await.unwrap();
            tls.write_all(b"220 Implicit FTPS\r\n").await.unwrap();
            std::future::pending::<()>().await;
        });
        let mut backend = FtpBackend::new();
        let result = backend
            .connect(&flooding_config(port, true, "", 10_000))
            .await;
        server.abort();
        let error = result.unwrap_err();
        assert!(format!("{error:#}").contains("implicit FTPS"));
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            crate::ipc::ErrorCode::TlsNegotiationFailed
        );
        assert!(!backend.is_connected());
    }

    #[tokio::test]
    async fn an_endless_control_reply_stops_on_the_client_budget() {
        let acceptor = flooding_tls();
        for flood in [Flood::Line, Flood::Lines] {
            for (secure, encoding) in FLOODED_CHANNELS {
                let (port, server) =
                    spawn_flooding_server(flood, secure.then(|| acceptor.clone())).await;
                let mut backend = FtpBackend::new();
                let error = tokio::time::timeout(
                    Duration::from_secs(20),
                    backend.connect(&flooding_config(port, secure, encoding, 30_000)),
                )
                .await
                .expect("the client must stop reading instead of following the server")
                .expect_err("an endless reply must not be accepted");
                assert_eq!(
                    crate::ipc::CommandError::from_anyhow(&error).code,
                    crate::ipc::ErrorCode::ResourceLimit,
                    "{flood:?} secure={secure} encoding={encoding:?}: {error:#}"
                );
                assert!(!backend.is_connected());
                server.abort();
            }
        }
    }

    /// A peer that stops halfway through a reply and keeps the socket open
    /// is bounded by the configured timeout, and abandoning the connect
    /// leaves nothing connected behind.
    #[tokio::test]
    async fn a_stalled_control_reply_times_out_and_can_be_abandoned() {
        let acceptor = flooding_tls();
        for (secure, encoding) in FLOODED_CHANNELS {
            let (port, server) =
                spawn_flooding_server(Flood::Stall, secure.then(|| acceptor.clone())).await;

            let mut backend = FtpBackend::new();
            let error = tokio::time::timeout(
                Duration::from_secs(10),
                backend.connect(&flooding_config(port, secure, encoding, 300)),
            )
            .await
            .unwrap_or_else(|_| panic!("secure={secure} encoding={encoding:?}: the configured timeout must end the wait"))
            .expect_err("half a reply must not be accepted");
            assert_eq!(
                crate::ipc::CommandError::from_anyhow(&error).code,
                crate::ipc::ErrorCode::TimedOut,
                "secure={secure} encoding={encoding:?}: {error:#}"
            );
            assert!(!backend.is_connected());

            let mut backend = FtpBackend::new();
            let abandoned = tokio::time::timeout(
                Duration::from_millis(200),
                backend.connect(&flooding_config(port, secure, encoding, 30_000)),
            )
            .await;
            assert!(abandoned.is_err(), "secure={secure} encoding={encoding:?}");
            assert!(!backend.is_connected());
            server.abort();
        }
    }

    /// The reply budget holds memory down, not only time: the client runs
    /// in a separate process that Windows refuses more than
    /// `MEMORY_CAP` of commit, and is fed an endless reply over every
    /// control channel. Following the server would exhaust the cap within
    /// seconds on loopback and abort the child.
    #[cfg(windows)]
    #[test]
    fn an_endless_reply_fits_in_a_process_with_a_hard_memory_cap() {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOB_OBJECT_LIMIT_PROCESS_MEMORY, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JobObjectExtendedLimitInformation, SetInformationJobObject,
        };
        const MEMORY_CAP: usize = 128 * 1024 * 1024;

        let child_test = module_path!()
            .split_once("::")
            .map(|(_, path)| format!("{path}::endless_reply_under_a_memory_cap"))
            .unwrap();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                child_test.as_str(),
                "--exact",
                "--ignored",
                "--test-threads=1",
            ])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        // ponytail: the child runs unconstrained until assigned; its test
        // harness start-up is far below the cap, so the gap cannot hide a
        // flood. CREATE_SUSPENDED would close it at the cost of raw spawns.
        let job = unsafe {
            let job = CreateJobObjectW(None, None).unwrap();
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            limits.ProcessMemoryLimit = MEMORY_CAP;
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                std::ptr::from_ref(&limits).cast(),
                u32::try_from(std::mem::size_of_val(&limits)).unwrap(),
            )
            .unwrap();
            AssignProcessToJobObject(job, HANDLE(child.as_raw_handle())).unwrap();
            job
        };

        let deadline = std::time::Instant::now() + Duration::from_secs(120);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break Some(status);
            }
            if std::time::Instant::now() > deadline {
                let _ = child.kill();
                break None;
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        let output = child.wait_with_output().unwrap();
        unsafe { CloseHandle(job).unwrap() };
        let report = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            report.contains("1 passed"),
            "the child must have run the flood: {report}"
        );
        assert!(
            status.is_some_and(|status| status.success()),
            "the capped child failed or hung ({status:?}): {report}"
        );
    }

    #[tokio::test]
    #[ignore = "child half of an_endless_reply_fits_in_a_process_with_a_hard_memory_cap, which runs it under the cap"]
    async fn endless_reply_under_a_memory_cap() {
        let acceptor = flooding_tls();
        for flood in [Flood::Line, Flood::Lines] {
            for (secure, encoding) in FLOODED_CHANNELS {
                let (port, server) =
                    spawn_flooding_server(flood, secure.then(|| acceptor.clone())).await;
                let error = FtpBackend::new()
                    .connect(&flooding_config(port, secure, encoding, 0))
                    .await
                    .expect_err("an endless reply must not be accepted");
                assert_eq!(
                    crate::ipc::CommandError::from_anyhow(&error).code,
                    crate::ipc::ErrorCode::ResourceLimit,
                    "{flood:?} secure={secure} encoding={encoding:?}: {error:#}"
                );
                server.abort();
            }
        }
    }

    /// A server that closes the control connection instead of replying has
    /// dropped the link; it did not send a malformed reply.
    #[tokio::test]
    async fn a_control_connection_closed_before_a_reply_is_connection_lost() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = socket.into_split();
            writer.write_all(b"220 about to vanish\r\n").await.unwrap();
            let _ = BufReader::new(reader).lines().next_line().await;
        });
        let error = FtpBackend::new()
            .connect(&flooding_config(port, false, "", 5_000))
            .await
            .expect_err("a vanished server must not log in");
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            crate::ipc::ErrorCode::ConnectionLost,
            "{error:#}"
        );
        server.await.unwrap();
    }

    /// A greeting other than 220 is the server turning the session away, not
    /// an unknown failure; 421 "too many" keeps its own resource-limit code.
    #[tokio::test]
    async fn a_refusing_greeting_is_connection_refused() {
        for (greeting, expected) in [
            (
                "500 Access denied",
                crate::ipc::ErrorCode::ConnectionRefused,
            ),
            (
                "421 Too many connections from your address",
                crate::ipc::ErrorCode::ResourceLimit,
            ),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                socket
                    .write_all(format!("{greeting}\r\n").as_bytes())
                    .await
                    .unwrap();
            });
            let error = FtpBackend::new()
                .connect(&flooding_config(port, false, "", 5_000))
                .await
                .expect_err("a refusing greeting must not log in");
            assert_eq!(
                crate::ipc::CommandError::from_anyhow(&error).code,
                expected,
                "{greeting}: {error:#}"
            );
            server.await.unwrap();
        }
    }

    /// Two addresses of this machine: the server's and another one. macOS
    /// answers only 127.0.0.1 on loopback, so there the server takes the
    /// machine's network address (a UDP `connect` picks it without sending
    /// anything) and the other one is 127.0.0.1: the client listens on the
    /// address it reached the server from, and macOS does not route a
    /// network source to a loopback listener. With a VPN on, the picked
    /// address is the tunnel's and the test's own connections break.
    fn server_and_foreign_ips() -> (std::net::IpAddr, std::net::IpAddr) {
        let loopback = std::net::Ipv4Addr::LOCALHOST.into();
        if cfg!(target_os = "macos") {
            let probe = std::net::UdpSocket::bind("0.0.0.0:0").unwrap();
            probe
                .connect("192.0.2.1:9")
                .expect("macOS needs a network address for this test");
            (probe.local_addr().unwrap().ip(), loopback)
        } else {
            (loopback, std::net::Ipv4Addr::new(127, 0, 0, 2).into())
        }
    }

    /// Active mode: the listener is open to anyone, so a data connection
    /// from another address must be ignored, not taken for the server's.
    #[tokio::test]
    async fn an_active_data_connection_is_taken_only_from_the_server() {
        let (server_ip, foreign_ip) = server_and_foreign_ips();
        let listener = TcpListener::bind((server_ip, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = socket.into_split();
            let mut lines = BufReader::new(reader).lines();
            writer
                .write_all(b"220 FTPeach active server\r\n")
                .await
                .unwrap();
            let mut data: Option<std::net::SocketAddr> = None;
            while let Ok(Some(line)) = lines.next_line().await {
                let (command, argument) = line.split_once(' ').unwrap_or((line.as_str(), ""));
                match command.to_ascii_uppercase().as_str() {
                    "PORT" => {
                        let numbers: Vec<u16> = argument
                            .split(',')
                            .map(|part| part.parse().unwrap())
                            .collect();
                        data = Some(std::net::SocketAddr::from((
                            [
                                numbers[0] as u8,
                                numbers[1] as u8,
                                numbers[2] as u8,
                                numbers[3] as u8,
                            ],
                            numbers[4] << 8 | numbers[5],
                        )));
                        writer.write_all(b"200 PORT ok\r\n").await.unwrap();
                    }
                    "LIST" => {
                        let target = data.unwrap();
                        // Someone else answers first, from another address.
                        let foreign = tokio::net::TcpSocket::new_v4().unwrap();
                        foreign.bind((foreign_ip, 0).into()).unwrap();
                        // A connect that fails would let the test pass without the attack.
                        let mut stream = foreign
                            .connect(target)
                            .await
                            .expect("the foreign connection must reach the client");
                        let _ = stream
                            .write_all(b"-rw-r--r-- 1 o g 5 Nov 05 2018 evil.txt\r\n")
                            .await;
                        let _ = stream.shutdown().await;
                        writer.write_all(b"150 Opening\r\n").await.unwrap();
                        let mut stream = TcpStream::connect(target).await.unwrap();
                        stream
                            .write_all(b"-rw-r--r-- 1 o g 5 Nov 05 2018 real.txt\r\n")
                            .await
                            .unwrap();
                        stream.shutdown().await.unwrap();
                        writer
                            .write_all(b"226 Transfer complete\r\n")
                            .await
                            .unwrap();
                    }
                    "QUIT" => return,
                    _ => writer.write_all(b"200 OK\r\n").await.unwrap(),
                }
            }
        });

        let tcp = TcpStream::connect((server_ip, port)).await.unwrap();
        let mut stream = AsyncRustlsFtpStream::connect_with_stream(tcp)
            .await
            .expect("the test server must answer; on macOS a VPN takes the network address");
        stream.set_mode(suppaftp::types::Mode::Active);
        let listing = tokio::time::timeout(Duration::from_secs(20), stream.list(None))
            .await
            .expect("the client must ignore the foreign connection and wait for the server")
            .unwrap();
        assert!(
            listing.iter().all(|line| !line.contains("evil.txt")),
            "{listing:?}"
        );
        assert!(
            listing.iter().any(|line| line.contains("real.txt")),
            "{listing:?}"
        );
        server.abort();
    }
}

#[cfg(test)]
mod recursive_stop_tests {
    //! Uploads stopped partway, and the folders they leave behind, against a
    //! server that behaves like pure-ftpd: LIST leaves out the names that
    //! start with a dot, MLSD lists everything, and a data connection that
    //! closes simply ends the file.
    use super::*;
    use crate::application::recursive_transfer::{self, Endpoint, Intent, Report};
    use crate::application::transfer_service::CancelIntent;
    use crate::session::{Session, Sessions};
    use crate::transfer::progress::ProgressEmitter;
    use crate::transfer::transfer_pool::{BackendFactory, BoxBackend, PoolSize, TransferPool};
    use serde_json::json;
    use std::collections::{BTreeMap, BTreeSet};
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::tcp::OwnedWriteHalf;
    use tokio::net::{TcpListener, TcpStream};

    /// About the size of the file in the report.
    const FILE_SIZE: usize = 330_000;

    #[derive(Default)]
    struct Disk {
        dirs: BTreeSet<String>,
        files: BTreeMap<String, Vec<u8>>,
        /// FEAT announces MLST...
        offers_mlst: bool,
        /// ...and MLSD is turned away all the same.
        refuses_mlsd: bool,
        /// Lists no more than this many entries, as pure-ftpd stops at 10 000.
        listing_cap: Option<usize>,
        denies_cwd: bool,
        refuses_size: bool,
        /// DELEs to refuse before honouring them again.
        deletes_to_refuse: usize,
        /// RNTO onto an existing file is refused, as IIS does.
        refuses_replacing_rename: bool,
        /// A file another client stores the moment APPE arrives.
        arrives_on_appe: Option<(String, Vec<u8>)>,
        /// A file another client stores the moment RNFR arrives.
        arrives_on_rnfr: Option<(String, Vec<u8>)>,
        refuses_appe: bool,
        /// APPE takes the data, then fails the transfer instead of 226.
        fails_appe_completion: bool,
        /// How long the server takes over each 4 KiB it receives.
        pace: Duration,
        /// Every listing is turned away with a reply that names no reason.
        refuses_listings: bool,
        /// How many LIST and MLSD commands arrived.
        listings: usize,
    }

    type Shared = Arc<std::sync::Mutex<Disk>>;

    fn disk(configure: impl FnOnce(&mut Disk)) -> Shared {
        let mut disk = Disk {
            offers_mlst: true,
            ..Default::default()
        };
        disk.dirs.insert("/".to_string());
        configure(&mut disk);
        Arc::new(std::sync::Mutex::new(disk))
    }

    fn parent(path: &str) -> &str {
        match path.trim_end_matches('/').rsplit_once('/') {
            Some((parent, _)) if !parent.is_empty() => parent,
            _ => "/",
        }
    }

    fn name(path: &str) -> &str {
        path.rsplit('/').next().unwrap_or(path)
    }

    fn resolve(cwd: &str, argument: &str) -> String {
        let joined = if argument.starts_with('/') {
            argument.to_string()
        } else {
            format!("{}/{argument}", cwd.trim_end_matches('/'))
        };
        match joined.trim_end_matches('/') {
            "" => "/".to_string(),
            trimmed => trimmed.to_string(),
        }
    }

    impl Disk {
        /// Everything directly in `dir`, with each file's size.
        fn children(&self, dir: &str) -> Vec<(String, Option<usize>)> {
            let dirs = self
                .dirs
                .iter()
                .filter(|path| path.as_str() != dir && parent(path) == dir)
                .map(|path| (name(path).to_string(), None));
            let files = self
                .files
                .iter()
                .filter(|(path, _)| parent(path) == dir)
                .map(|(path, bytes)| (name(path).to_string(), Some(bytes.len())));
            dirs.chain(files).collect()
        }

        fn list(&self, dir: &str) -> String {
            self.children(dir)
                .into_iter()
                .filter(|(name, _)| !name.starts_with('.'))
                .map(|(name, size)| match size {
                    None => format!("drwxr-xr-x 1 owner group 0 Nov 05 2018 {name}\r\n"),
                    Some(size) => format!("-rw-r--r-- 1 owner group {size} Nov 05 2018 {name}\r\n"),
                })
                .collect()
        }

        fn mlsd(&self, dir: &str) -> String {
            let mut listing = "type=cdir;modify=20181105000000; .\r\n".to_string();
            let cap = self.listing_cap.unwrap_or(usize::MAX);
            for (name, size) in self.children(dir).into_iter().take(cap) {
                listing.push_str(&match size {
                    None => format!("type=dir;modify=20181105000000; {name}\r\n"),
                    Some(size) => {
                        format!("type=file;size={size};modify=20181105000000; {name}\r\n")
                    }
                });
            }
            listing
        }

        fn is_empty_dir(&self, dir: &str) -> bool {
            self.children(dir).is_empty()
        }
    }

    /// Where the next data connection comes from: the listener the client
    /// was told to connect to, or in active mode the client's own.
    enum DataEnd {
        Passive(TcpListener),
        Active(std::net::SocketAddr),
    }

    async fn accept(data: &mut Option<DataEnd>) -> Option<TcpStream> {
        let connected = async {
            match data.take()? {
                DataEnd::Passive(listener) => Some(listener.accept().await.ok()?.0),
                DataEnd::Active(client) => TcpStream::connect(client).await.ok(),
            }
        };
        tokio::time::timeout(Duration::from_secs(5), connected)
            .await
            .ok()?
    }

    /// Takes a file in over a slow link. Closed, the data connection ends the
    /// file, the way stream mode defines it; reset, the upload was abandoned.
    async fn store(
        disk: &Shared,
        path: String,
        append: bool,
        passive: &mut Option<DataEnd>,
        writer: &mut OwnedWriteHalf,
    ) -> String {
        {
            let mut disk = disk.lock().unwrap();
            if !disk.dirs.contains(parent(&path)) {
                return "553 Cannot store".to_string();
            }
            let file = disk.files.entry(path.clone()).or_default();
            if !append {
                file.clear();
            }
        }
        if writer.write_all(b"150 Ok to send data\r\n").await.is_err() {
            return String::new();
        }
        let Some(mut data) = accept(passive).await else {
            return "425 No data connection".to_string();
        };
        let pace = disk.lock().unwrap().pace;
        let mut buf = vec![0u8; 4096];
        loop {
            match data.read(&mut buf).await {
                Ok(0) if append && disk.lock().unwrap().fails_appe_completion => {
                    return "451 Local error in processing".to_string();
                }
                Ok(0) => return "226 Transfer complete".to_string(),
                Ok(n) => {
                    if let Some(file) = disk.lock().unwrap().files.get_mut(&path) {
                        file.extend_from_slice(&buf[..n]);
                    }
                }
                Err(_) => return "426 Transfer aborted".to_string(),
            }
            tokio::time::sleep(pace).await;
        }
    }

    async fn send_listing(
        listing: String,
        passive: &mut Option<DataEnd>,
        writer: &mut OwnedWriteHalf,
    ) -> String {
        if writer
            .write_all(b"150 Here comes the listing\r\n")
            .await
            .is_err()
        {
            return String::new();
        }
        let Some(mut data) = accept(passive).await else {
            return "425 No data connection".to_string();
        };
        let _ = data.write_all(listing.as_bytes()).await;
        let _ = data.shutdown().await;
        "226 Transfer complete".to_string()
    }

    async fn serve(socket: TcpStream, disk: Shared) {
        let (reader, mut writer) = socket.into_split();
        let mut lines = BufReader::new(reader).lines();
        let mut passive: Option<DataEnd> = None;
        let mut restart: Option<usize> = None;
        let mut renaming: Option<String> = None;
        let mut cwd = "/".to_string();
        if writer.write_all(b"220 ready\r\n").await.is_err() {
            return;
        }
        while let Ok(Some(line)) = lines.next_line().await {
            let (command, argument) = line.split_once(' ').unwrap_or((line.as_str(), ""));
            let command = command.to_ascii_uppercase();
            let path = resolve(&cwd, argument);
            let reply = match command.as_str() {
                "OPTS" | "TYPE" | "NOOP" => "200 OK".to_string(),
                "USER" => "331 Password required".to_string(),
                "PASS" => "230 Logged in".to_string(),
                "SYST" => "215 UNIX Type: L8".to_string(),
                "FEAT" => if disk.lock().unwrap().offers_mlst {
                    "211-Features\r\n EPSV\r\n SIZE\r\n MLST type*;size*;modify*;\r\n211 End"
                } else {
                    "211-Features\r\n EPSV\r\n SIZE\r\n211 End"
                }
                .to_string(),
                "EPSV" | "PASV" => {
                    // RFC 3659 §5.3: another command before RETR clears REST.
                    restart = None;
                    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                    let port = listener.local_addr().unwrap().port();
                    passive = Some(DataEnd::Passive(listener));
                    if command == "EPSV" {
                        format!("229 Entering Extended Passive Mode (|||{port}|)")
                    } else {
                        format!(
                            "227 Entering Passive Mode (127,0,0,1,{},{})",
                            port / 256,
                            port % 256
                        )
                    }
                }
                "PORT" => {
                    restart = None;
                    let numbers: Vec<u16> = argument
                        .split(',')
                        .map(|part| part.parse().unwrap())
                        .collect();
                    let address = [numbers[0], numbers[1], numbers[2], numbers[3]].map(|n| n as u8);
                    passive = Some(DataEnd::Active(
                        (address, numbers[4] << 8 | numbers[5]).into(),
                    ));
                    "200 PORT ok".to_string()
                }
                "CWD" => {
                    if disk.lock().unwrap().denies_cwd {
                        "550 Permission denied".to_string()
                    } else if disk.lock().unwrap().dirs.contains(&path) {
                        cwd = path;
                        "250 OK".to_string()
                    } else {
                        "550 No such directory".to_string()
                    }
                }
                "PWD" => format!("257 \"{cwd}\""),
                "MKD" => {
                    let mut disk = disk.lock().unwrap();
                    if disk.dirs.contains(&path)
                        || disk.files.contains_key(&path)
                        || !disk.dirs.contains(parent(&path))
                    {
                        "550 Cannot create".to_string()
                    } else {
                        disk.dirs.insert(path.clone());
                        format!("257 \"{path}\" created")
                    }
                }
                "RMD" => {
                    let mut disk = disk.lock().unwrap();
                    if disk.dirs.contains(&path) && disk.is_empty_dir(&path) {
                        disk.dirs.remove(&path);
                        "250 Removed".to_string()
                    } else {
                        "550 Directory not empty".to_string()
                    }
                }
                "DELE" => {
                    let mut disk = disk.lock().unwrap();
                    if disk.deletes_to_refuse > 0 {
                        disk.deletes_to_refuse -= 1;
                        "550 Cannot delete".to_string()
                    } else if disk.files.remove(&path).is_some() {
                        "250 Deleted".to_string()
                    } else {
                        "550 No such file".to_string()
                    }
                }
                "SIZE" if disk.lock().unwrap().refuses_size => "502 Not implemented".to_string(),
                "SIZE" => match disk.lock().unwrap().files.get(&path) {
                    Some(bytes) => format!("213 {}", bytes.len()),
                    None => "550 No such file".to_string(),
                },
                "RNFR" => {
                    let mut disk = disk.lock().unwrap();
                    if let Some((name, bytes)) = disk.arrives_on_rnfr.take() {
                        disk.files.insert(name, bytes);
                    }
                    renaming = Some(path);
                    "350 Ready for RNTO".to_string()
                }
                "RNTO" => {
                    let from = renaming.take().unwrap_or_default();
                    let mut disk = disk.lock().unwrap();
                    if disk.refuses_replacing_rename && disk.files.contains_key(&path) {
                        "550 Cannot create a file when that file already exists.".to_string()
                    } else {
                        match disk.files.remove(&from) {
                            Some(bytes) => {
                                disk.files.insert(path, bytes);
                                "250 Renamed".to_string()
                            }
                            None => "550 No such file".to_string(),
                        }
                    }
                }
                "LIST" | "MLSD" => {
                    let dir = if argument.is_empty() {
                        cwd.clone()
                    } else {
                        path
                    };
                    let listing = {
                        let mut disk = disk.lock().unwrap();
                        disk.listings += 1;
                        if disk.refuses_listings {
                            Err("550 Failed to open")
                        } else if !disk.dirs.contains(&dir) {
                            Err("550 No such directory")
                        } else if command == "LIST" {
                            Ok(disk.list(&dir))
                        } else if disk.refuses_mlsd {
                            Err("502 Command not implemented")
                        } else {
                            Ok(disk.mlsd(&dir))
                        }
                    };
                    match listing {
                        Ok(listing) => send_listing(listing, &mut passive, &mut writer).await,
                        Err(reply) => reply.to_string(),
                    }
                }
                "REST" => match argument.parse::<usize>() {
                    Ok(offset) => {
                        restart = Some(offset);
                        format!("350 Restarting at {offset}")
                    }
                    Err(_) => "501 Syntax error".to_string(),
                },
                "RETR" => {
                    let offset = restart.take().unwrap_or(0);
                    let content = disk.lock().unwrap().files.get(&path).cloned();
                    match content {
                        Some(bytes) => {
                            let tail = &bytes[offset.min(bytes.len())..];
                            let text = String::from_utf8_lossy(tail).into_owned();
                            send_listing(text, &mut passive, &mut writer).await
                        }
                        // IIS words a missing file and a missing folder alike.
                        None => "550 The system cannot find the path specified.".to_string(),
                    }
                }
                "APPE" if disk.lock().unwrap().refuses_appe => "502 Not implemented".to_string(),
                "STOR" | "APPE" => {
                    if command == "APPE" {
                        let mut disk = disk.lock().unwrap();
                        if let Some((racer, bytes)) = disk.arrives_on_appe.take() {
                            disk.files.insert(racer, bytes);
                        }
                    }
                    store(&disk, path, command == "APPE", &mut passive, &mut writer).await
                }
                "QUIT" => {
                    let _ = writer.write_all(b"221 Goodbye\r\n").await;
                    return;
                }
                _ => "502 Not implemented".to_string(),
            };
            if writer
                .write_all(format!("{reply}\r\n").as_bytes())
                .await
                .is_err()
            {
                return;
            }
        }
    }

    async fn spawn_server(disk: Shared) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                tokio::spawn(serve(socket, disk.clone()));
            }
        });
        port
    }

    fn config(port: u16) -> crate::protocol::config::ConnectionConfig {
        let map = json!({
            "protocol": "ftp",
            "host": "127.0.0.1",
            "port": port,
            "user": "local",
            "password": "test"
        });
        crate::protocol::config::ConnectionConfig::for_test(map.as_object().unwrap()).unwrap()
    }

    #[tokio::test]
    async fn create_new_never_truncates_an_existing_or_newly_arrived_ftp_file() {
        // The same with and without MLST: creation must not lean on it.
        for offers_mlst in [true, false] {
            let disk = disk(|disk| disk.offers_mlst = offers_mlst);
            disk.lock()
                .unwrap()
                .files
                .insert("/existing.txt".into(), b"keep these bytes".to_vec());
            let port = spawn_server(disk.clone()).await;
            let mut backend = FtpBackend::new();
            backend.connect(&config(port)).await.unwrap();
            let error = backend.create_file("/existing.txt").await.unwrap_err();
            assert_eq!(
                crate::ipc::CommandError::from_anyhow(&error).code,
                ErrorCode::AlreadyExists,
                "MLST offered: {offers_mlst}"
            );
            // Another client stores it after the existence check, just
            // before APPE: the command succeeds and adds nothing to it.
            disk.lock().unwrap().arrives_on_appe =
                Some(("/racing.txt".into(), b"arrived after the check".to_vec()));
            backend.create_file("/racing.txt").await.unwrap();
            backend.create_file("/absent.txt").await.unwrap();
            let files = &disk.lock().unwrap().files;
            assert_eq!(files.len(), 3, "no temporary artifact may be left behind");
            assert_eq!(files["/existing.txt"], b"keep these bytes");
            assert_eq!(files["/racing.txt"], b"arrived after the check");
            assert_eq!(files["/absent.txt"], b"");
        }
    }

    #[tokio::test]
    async fn create_new_reports_a_refused_or_failed_append_without_storing() {
        let refusing = disk(|disk| disk.refuses_appe = true);
        let port = spawn_server(refusing.clone()).await;
        let mut backend = FtpBackend::new();
        backend.connect(&config(port)).await.unwrap();
        let error = backend.create_file("/absent.txt").await.unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::CreateUnsupported
        );
        assert!(
            refusing.lock().unwrap().files.is_empty(),
            "no STOR fallback"
        );

        let failing = disk(|disk| disk.fails_appe_completion = true);
        let port = spawn_server(failing.clone()).await;
        let mut backend = FtpBackend::new();
        backend.connect(&config(port)).await.unwrap();
        let error = backend.create_file("/absent.txt").await.unwrap_err();
        assert_ne!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::CreateUnsupported,
            "a failed transfer is not a missing command"
        );
    }

    /// In active mode the data connection is suppaftp's: it accepts it from
    /// the server and reads the server's verdict on the transfer itself.
    #[tokio::test]
    async fn active_mode_stores_lists_and_fetches_over_the_servers_connection() {
        let disk = disk(|_| {});
        let port = spawn_server(disk.clone()).await;
        let map = json!({
            "protocol": "ftp", "host": "127.0.0.1", "port": port,
            "user": "local", "password": "test", "activeMode": true
        });
        let config =
            crate::protocol::config::ConnectionConfig::for_test(map.as_object().unwrap()).unwrap();
        let mut backend = FtpBackend::new();
        backend.connect(&config).await.unwrap();
        // Twice: the control connection is in step again after each verdict.
        for name in ["/one.txt", "/two.txt"] {
            backend
                .upload_from_reader(&mut std::io::Cursor::new(b"active".to_vec()), name)
                .await
                .unwrap();
            let mut fetched = Vec::new();
            backend
                .download_to_writer(name, &mut fetched)
                .await
                .unwrap();
            assert_eq!(fetched, b"active");
        }
        let listed = backend.list("/").await.unwrap();
        let mut names: Vec<_> = listed.iter().map(|entry| entry.name.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, ["one.txt", "two.txt"]);
        backend.create_file("/empty.txt").await.unwrap();
        assert_eq!(disk.lock().unwrap().files["/empty.txt"], b"");
        backend.disconnect().await.unwrap();
    }

    /// RFC 3659 §5.3 requires REST immediately before RETR, after PASV/EPSV/PORT.
    /// The fake server drops any earlier REST when PASV or PORT arrives, as
    /// FileZilla Server does, so reading a tail fails unless REST lands last.
    #[tokio::test]
    async fn read_range_sends_rest_after_data_channel_setup_in_passive_and_active_modes() {
        let disk = disk(|disk| {
            disk.files
                .insert("/range.txt".into(), b"0123456789".to_vec());
        });
        let port = spawn_server(disk).await;
        for active_mode in [false, true] {
            let map = json!({
                "protocol": "ftp",
                "host": "127.0.0.1",
                "port": port,
                "user": "local",
                "password": "test",
                "activeMode": active_mode
            });
            let cfg = crate::protocol::config::ConnectionConfig::for_test(map.as_object().unwrap())
                .unwrap();
            let mut backend = FtpBackend::new();
            backend.connect(&cfg).await.unwrap();
            let tail = backend.read_range("/range.txt", 4, 6).await.unwrap();
            assert_eq!(tail, b"456789", "active_mode={active_mode}");
            let whole = backend.read_range("/range.txt", 0, 10).await.unwrap();
            assert_eq!(whole, b"0123456789", "active_mode={active_mode}");
            backend.disconnect().await.unwrap();
        }
    }

    /// A live session on a server holding `disk`, reached as a real one is.
    async fn connected(disk: &Shared) -> (Sessions, String) {
        connected_at(config(spawn_server(disk.clone()).await)).await
    }

    async fn connected_at(config: crate::protocol::config::ConnectionConfig) -> (Sessions, String) {
        connected_with_pool(config, PoolSize::Fixed(2)).await
    }

    async fn connected_with_pool(
        config: crate::protocol::config::ConnectionConfig,
        size: PoolSize,
    ) -> (Sessions, String) {
        fn backend(config: &crate::protocol::config::ConnectionConfig) -> BoxBackend {
            if matches!(config, crate::protocol::config::ConnectionConfig::Webdav(_)) {
                Box::new(crate::protocol::webdav::WebDavBackend::new())
            } else {
                Box::new(FtpBackend::new())
            }
        }
        let _ = crate::protocol::tls_crypto_provider().install_default();
        let mut browse = backend(&config);
        browse.connect(&config).await.unwrap();
        let factory_config = config.clone();
        let factory: BackendFactory = Arc::new(move || {
            let config = factory_config.clone();
            Box::pin(async move {
                let mut backend = backend(&config);
                backend.connect(&config).await?;
                Ok(backend)
            })
        });
        let sessions = Sessions::default();
        let connection_id = uuid::Uuid::new_v4().to_string();
        *sessions.slot_for(&connection_id).lock().await = Some(Session {
            browse_client: browse,
            server: config.server(),
            origin_base: String::new(),
            transfer_pool: TransferPool::new(factory, size),
            browse_timeout_ms: 20_000,
            browse_config: Some(config),
        });
        (sessions, connection_id)
    }

    #[tokio::test]
    async fn mkdir_preserves_working_directory_for_reused_connections() {
        let disk = disk(|_| {});
        let mut backend = FtpBackend::new();
        backend
            .connect(&config(spawn_server(disk.clone()).await))
            .await
            .unwrap();
        backend.mkdir("/parent/child").await.unwrap();
        backend.mkdir("sibling").await.unwrap();
        backend.mkdir("/parent/child").await.unwrap();
        backend.mkdir("another").await.unwrap();
        let disk = disk.lock().unwrap();
        for path in ["/parent/child", "/sibling", "/another"] {
            assert!(disk.dirs.contains(path), "{path}");
        }
    }

    #[tokio::test]
    async fn empty_directory_creation_does_not_require_cwd_permission() {
        let disk = disk(|disk| disk.denies_cwd = true);
        let mut backend = FtpBackend::new();
        backend
            .connect(&config(spawn_server(disk.clone()).await))
            .await
            .unwrap();
        backend.mkdir("/Folder").await.unwrap();
        assert!(disk.lock().unwrap().dirs.contains("/Folder"));
        assert!(backend.is_connected());
    }

    /// A refusal that names no reason is explained by listing the parent.
    /// The root has none: asking for the same listing again explains nothing.
    #[tokio::test]
    async fn a_refused_listing_of_the_root_is_not_asked_for_twice() {
        let disk = disk(|disk| {
            disk.offers_mlst = false;
            disk.refuses_listings = true;
        });
        let mut backend = FtpBackend::new();
        backend
            .connect(&config(spawn_server(disk.clone()).await))
            .await
            .unwrap();
        assert!(backend.list("/").await.is_err());
        assert_eq!(disk.lock().unwrap().listings, 1);
    }

    #[tokio::test]
    async fn a_file_in_a_missing_folder_is_not_found_from_a_bare_550() {
        let mut backend = FtpBackend::new();
        backend
            .connect(&config(spawn_server(disk(|_| {})).await))
            .await
            .unwrap();
        let mut sink = Vec::new();
        let error = backend
            .download_to_writer("/missing/file.txt", &mut sink)
            .await
            .unwrap_err();
        // Neither reply says "not found": the parent's listing is refused
        // too, and the grandparent does not list it.
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::NotFound,
            "{error:#}"
        );
    }

    #[tokio::test]
    async fn a_server_refusing_to_replace_on_rename_gets_the_old_file_set_aside() {
        let disk = disk(|disk| {
            disk.refuses_replacing_rename = true;
            disk.files.insert("/staged.part".into(), b"new".to_vec());
            disk.files.insert("/taken.txt".into(), b"old".to_vec());
        });
        let mut backend = FtpBackend::new();
        backend
            .connect(&config(spawn_server(disk.clone()).await))
            .await
            .unwrap();

        backend.rename("/staged.part", "/taken.txt").await.unwrap();
        // The refusal was the server's whole reply, so the same connection
        // set the old file aside, put the new one in and removed the old one.
        assert!(backend.is_connected());
        assert_eq!(
            disk.lock().unwrap().files,
            BTreeMap::from([("/taken.txt".to_owned(), b"new".to_vec())])
        );

        let error = backend
            .rename_no_replace("/free.txt", "/taken.txt")
            .await
            .unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::AlreadyExists
        );
    }

    /// Another client's file lands after the check: the refused RNTO must
    /// not turn into our own replace, which would delete that file.
    #[tokio::test]
    async fn no_replace_never_sets_aside_a_file_that_raced_in() {
        let disk = disk(|disk| {
            disk.refuses_replacing_rename = true;
            disk.files.insert("/staged.part".into(), b"ours".to_vec());
            disk.arrives_on_rnfr = Some(("/taken.txt".into(), b"theirs".to_vec()));
        });
        let mut backend = FtpBackend::new();
        backend
            .connect(&config(spawn_server(disk.clone()).await))
            .await
            .unwrap();

        let error = backend
            .rename_no_replace("/staged.part", "/taken.txt")
            .await
            .unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::AlreadyExists
        );
        assert_eq!(
            disk.lock().unwrap().files,
            BTreeMap::from([
                ("/staged.part".to_owned(), b"ours".to_vec()),
                ("/taken.txt".to_owned(), b"theirs".to_vec()),
            ])
        );
    }

    #[tokio::test]
    async fn shrinking_upload_source_fails_even_when_size_is_unsupported() {
        let disk = disk(|disk| disk.refuses_size = true);
        let mut backend = FtpBackend::new();
        backend
            .connect(&config(spawn_server(disk.clone()).await))
            .await
            .unwrap();
        let root = source_folder();
        let source = root.join("1/File.docx");
        let changing = source.clone();
        let done = Arc::new(AtomicBool::new(false));
        let seen = done.clone();
        let result = backend
            .upload(
                &source,
                "/file",
                false,
                Arc::new(move |event| match event {
                    ProgressInfo::Progress { .. } => {
                        std::fs::OpenOptions::new()
                            .write(true)
                            .open(&changing)
                            .unwrap()
                            .set_len(0)
                            .unwrap();
                    }
                    ProgressInfo::Done => seen.store(true, Ordering::SeqCst),
                    _ => {}
                }),
            )
            .await;
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&result.unwrap_err()).code,
            ErrorCode::IntegrityMismatch
        );
        assert!(!done.load(Ordering::SeqCst));
        std::fs::remove_dir_all(root).unwrap();
    }

    /// A local folder "1" holding a single file.
    fn source_folder() -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("ftpeach-ftp-stop-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("1")).unwrap();
        std::fs::write(root.join("1/File.docx"), vec![7u8; FILE_SIZE]).unwrap();
        root
    }

    fn upload(root: &std::path::Path, connection_id: &str) -> Intent {
        Intent {
            id: uuid::Uuid::new_v4().to_string(),
            source: Endpoint::Local {
                path: root.join("1").to_string_lossy().into_owned(),
            },
            target: Endpoint::Remote {
                path: "/1".into(),
                connection_id: connection_id.to_owned(),
            },
            moving: false,
            overwrite: false,
            skip_existing: false,
            conflict_policy: None,
            resume_from: None,
        }
    }

    async fn run(sessions: &Sessions, intent: Intent) -> Report {
        let progress = ProgressEmitter::for_tests(|_| {});
        recursive_transfer::run(sessions, Some(&progress), intent).await
    }

    /// Uploads the folder and stops it once its file is partway onto the
    /// server, answering with how long the stop took to settle.
    async fn stop_midway(disk: &Shared) -> Duration {
        let (sessions, connection_id) = connected(disk).await;
        let root = source_folder();
        let intent = upload(&root, &connection_id);
        let id = intent.id.clone();
        let walk = tokio::spawn(async move { run(&sessions, intent).await });
        tokio::time::timeout(Duration::from_secs(10), async {
            while !disk
                .lock()
                .unwrap()
                .files
                .iter()
                .any(|(path, bytes)| path.starts_with("/1/") && !bytes.is_empty())
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the upload never reached the server");
        let stopped = std::time::Instant::now();
        recursive_transfer::cancel(&id, CancelIntent::Stop);
        let report = tokio::time::timeout(Duration::from_secs(30), walk)
            .await
            .expect("the stopped walk never settled")
            .unwrap();
        let took = stopped.elapsed();
        let _ = std::fs::remove_dir_all(root);
        assert_eq!(
            report.errors[0].code,
            ErrorCode::Cancelled,
            "{:?}",
            report.errors
        );
        // The user stopped it: what landed stays, and that is not a failure.
        assert!(
            report
                .errors
                .iter()
                .all(|error| error.code != ErrorCode::CleanupIncomplete),
            "{:?}",
            report.errors
        );
        took
    }

    fn assert_nothing_left(disk: &Shared) {
        let disk = disk.lock().unwrap();
        assert!(disk.files.is_empty(), "{:?}", disk.files.keys());
        assert_eq!(disk.dirs.iter().collect::<Vec<_>>(), ["/"]);
    }

    #[tokio::test]
    async fn a_folder_holding_only_hidden_files_is_listed_and_removed_whole() {
        let _ = crate::protocol::tls_crypto_provider().install_default();
        let disk = disk(|disk| {
            disk.dirs.insert("/1".to_string());
            disk.files
                .insert("/1/.hidden".to_string(), b"left".to_vec());
        });
        let mut backend = FtpBackend::new();
        backend
            .connect(&config(spawn_server(disk.clone()).await))
            .await
            .unwrap();
        let names: Vec<String> = backend
            .list("/1")
            .await
            .unwrap()
            .into_iter()
            .map(|entry| entry.name)
            .collect();
        assert_eq!(names, [".hidden"]);
        backend.remove("/1", true).await.unwrap();
        backend.disconnect().await.unwrap();
        assert_nothing_left(&disk);
    }

    /// A folder bigger than the server will list goes all the same, a listing
    /// at a time.
    #[tokio::test]
    async fn a_folder_bigger_than_one_listing_is_removed_whole() {
        let _ = crate::protocol::tls_crypto_provider().install_default();
        let disk = disk(|disk| {
            disk.listing_cap = Some(2);
            disk.dirs.insert("/1".to_string());
            for index in 0..5 {
                disk.files.insert(format!("/1/f{index}"), b"x".to_vec());
            }
        });
        let mut backend = FtpBackend::new();
        backend
            .connect(&config(spawn_server(disk.clone()).await))
            .await
            .unwrap();
        backend.remove("/1", true).await.unwrap();
        backend.disconnect().await.unwrap();
        assert_nothing_left(&disk);
    }

    #[tokio::test]
    async fn a_server_that_turns_mlsd_away_is_listed_by_list() {
        let _ = crate::protocol::tls_crypto_provider().install_default();
        let disk = disk(|disk| {
            disk.refuses_mlsd = true;
            disk.dirs.insert("/1".to_string());
            disk.files
                .insert("/1/visible".to_string(), b"here".to_vec());
        });
        let mut backend = FtpBackend::new();
        backend
            .connect(&config(spawn_server(disk).await))
            .await
            .unwrap();
        for _ in 0..2 {
            let names: Vec<String> = backend
                .list("/1")
                .await
                .unwrap()
                .into_iter()
                .map(|entry| entry.name)
                .collect();
            assert_eq!(names, ["visible"]);
        }
        backend.disconnect().await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_stopped_folder_upload_settles_at_once_and_keeps_what_landed() {
        // Slow enough that the whole file takes seconds to arrive.
        let disk = disk(|disk| disk.pace = Duration::from_millis(50));
        let took = stop_midway(&disk).await;
        // Closed rather than reset, the data connection went on delivering
        // the file, and the server answered QUIT only once all of it was in.
        assert!(took < Duration::from_secs(2), "the stop took {took:?}");
        let disk = disk.lock().unwrap();
        assert!(disk.dirs.contains("/1"));
        assert!(
            !disk.files.keys().any(|path| path.contains(".ftpeach-")),
            "{:?}",
            disk.files.keys()
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn staging_the_server_will_not_delete_does_not_turn_a_stop_into_a_failure() {
        // Every time: a removal refused once is tried again, and goes.
        let disk = disk(|disk| {
            disk.pace = Duration::from_millis(50);
            disk.deletes_to_refuse = usize::MAX;
        });
        // Logged, as a stopped single upload's is; the stop itself went as asked.
        stop_midway(&disk).await;
        let disk = disk.lock().unwrap();
        assert!(disk.dirs.contains("/1"));
        assert!(!disk.files.is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_uninterrupted_folder_upload_lands_whole() {
        let disk = disk(|_| {});
        let (sessions, connection_id) = connected(&disk).await;
        let root = source_folder();
        let report = run(&sessions, upload(&root, &connection_id)).await;
        assert!(report.ok, "{:?}", report.errors);
        let disk = disk.lock().unwrap();
        let landed = &disk.files["/1/File.docx"];
        assert_eq!(landed.len(), FILE_SIZE);
        assert!(landed.iter().all(|&byte| byte == 7));
        assert_eq!(disk.files.len(), 1, "{:?}", disk.files.keys());
        drop(disk);
        let _ = std::fs::remove_dir_all(root);
    }
}

#[test]
fn passive_replies_give_their_port() {
    assert_eq!(
        pasv_port("227 Entering Passive Mode (10,0,0,5,122,105)."),
        Some(122 * 256 + 105)
    );
    assert_eq!(pasv_port("227 =127,0,0,1,4,1"), Some(1025));
    assert_eq!(pasv_port("227 Entering Passive Mode (10,0,0,5,122)"), None);
    assert_eq!(pasv_port("227 Entering Passive Mode (300,0,0,5,1,1)"), None);
    assert_eq!(
        epsv_port("229 Entering Extended Passive Mode (|||31012|)"),
        Some(31012)
    );
    assert_eq!(epsv_port("229 Extended Passive (!!!2121!)"), Some(2121));
    assert_eq!(epsv_port("229 Entering Extended Passive Mode"), None);
}

#[test]
fn only_a_final_refusal_keeps_the_control_connection() {
    let reply = |code: u32| {
        anyhow::Error::from(suppaftp::FtpError::UnexpectedResponse(
            suppaftp::types::Response::new(Status::from(code), format!("{code} x").into_bytes()),
        ))
        .context("RETR failed")
    };
    assert!(refused_by_server(&reply(550)));
    assert!(refused_by_server(&reply(452)));
    // 421 closes the connection; a preliminary reply leaves more to come.
    assert!(!refused_by_server(&reply(421)));
    assert!(!refused_by_server(&reply(150)));
    assert!(!refused_by_server(&anyhow::anyhow!(
        "stalled while reading"
    )));
}
#[tokio::test]
async fn upload_shutdown_error_still_reads_server_disk_full_reply() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    let acceptor = local_integration_tests::flooding_tls();

    let control_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let control_port = control_listener.local_addr().unwrap().port();
    let data_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let data_port = data_listener.local_addr().unwrap().port();
    let (reset_sent_tx, reset_sent_rx) = tokio::sync::oneshot::channel::<()>();

    let server = tokio::spawn(async move {
        let (mut socket, _) = control_listener.accept().await.unwrap();
        socket.write_all(b"220 ready\r\n").await.unwrap();
        let (reader, mut writer) = socket.into_split();
        let mut lines = BufReader::new(reader).lines();
        let mut reset_tx = Some(reset_sent_tx);
        while let Ok(Some(line)) = lines.next_line().await {
            let cmd = line
                .split_whitespace()
                .next()
                .unwrap_or_default()
                .to_ascii_uppercase();
            match cmd.as_str() {
                "USER" => writer.write_all(b"331 Password\r\n").await.unwrap(),
                "PASS" => writer.write_all(b"230 Logged in\r\n").await.unwrap(),
                "SYST" => writer.write_all(b"215 UNIX\r\n").await.unwrap(),
                "FEAT" => writer.write_all(b"211 End\r\n").await.unwrap(),
                "TYPE" | "OPTS" | "NOOP" => writer.write_all(b"200 OK\r\n").await.unwrap(),
                "PASV" => {
                    let reply = format!(
                        "227 Entering Passive Mode (127,0,0,1,{},{})\r\n",
                        data_port / 256,
                        data_port % 256
                    );
                    writer.write_all(reply.as_bytes()).await.unwrap();
                }
                "STOR" => {
                    writer.write_all(b"150 Ok to send data\r\n").await.unwrap();
                    let (data_tcp, _) = data_listener.accept().await.unwrap();
                    let mut data_tls = acceptor.accept(data_tcp).await.unwrap();
                    let mut received = [0u8; 5];
                    tokio::io::AsyncReadExt::read_exact(&mut data_tls, &mut received)
                        .await
                        .unwrap();
                    let (tcp, _) = data_tls.into_inner();
                    let _ = tcp.set_zero_linger();
                    drop(tcp);
                    writer
                        .write_all(b"452 Transfer aborted. No space left on device\r\n")
                        .await
                        .unwrap();
                    if let Some(tx) = reset_tx.take() {
                        let _ = tx.send(());
                    }
                }
                "QUIT" => {
                    writer.write_all(b"221 Bye\r\n").await.unwrap();
                    return;
                }
                other => panic!("unexpected command: {other}"),
            }
        }
    });

    let mut control = AsyncRustlsFtpStream::connect(("127.0.0.1", control_port))
        .await
        .unwrap();
    control.login("user", "pass").await.unwrap();
    let _ = control
        .custom_command("PASV", &[Status::PassiveMode])
        .await
        .unwrap();
    let data_tcp = tokio::net::TcpStream::connect(("127.0.0.1", data_port))
        .await
        .unwrap();
    let client_tls = Arc::new(
        ClientConfig::builder_with_provider(Arc::new(crate::protocol::tls_crypto_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoCertVerification))
            .with_no_client_auth(),
    );
    let connector = tokio_rustls::TlsConnector::from(client_tls);
    let server_name = rustls_pki_types::ServerName::try_from("localhost").unwrap();
    let (reply, tls_stream) = tokio::join!(
        control.custom_command("STOR /full.bin", STORE_OPEN),
        connector.connect(server_name, data_tcp),
    );
    reply.unwrap();
    let mut upload = UploadData(Some(data::Data::Passive(AsyncDataStream::Ssl(Box::new(
        AsyncRustlsStream::from(tls_stream.unwrap()),
    )))));

    upload.stream().write_all(b"chunk").await.unwrap();
    upload.stream().flush().await.unwrap();

    // Wait until the server has aborted the data socket and queued its 452 reply,
    // reproducing the race where write_all buffered everything and only shutdown fails.
    reset_sent_rx.await.unwrap();
    let mut probe = [0u8; 1];
    let _ = upload.stream().read(&mut probe).await;

    let error = upload.finish(&mut control).await.unwrap_err();
    assert!(
        error
            .to_string()
            .contains("closing the upload data connection"),
        "expected shutdown error context, got: {error:#}"
    );
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&error).code,
        ErrorCode::StorageFull,
        "got: {error:#}"
    );
    assert!(
        refused_by_server(&error),
        "control connection should remain reusable: {error:#}"
    );
    control.noop().await.unwrap();
    let _ = control.quit().await;
    server.abort();
}

#[tokio::test]
async fn ftp_control_command_times_out_when_server_stops_answering() {
    use tokio::io::AsyncBufReadExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut reader = tokio::io::BufReader::new(stream);
        reader.get_mut().write_all(b"220 ready\r\n").await.unwrap();
        let mut line = String::new();
        loop {
            line.clear();
            if reader.read_line(&mut line).await.unwrap() == 0 {
                return;
            }
            let cmd = line.trim().to_ascii_uppercase();
            if cmd.starts_with("USER ") {
                reader.get_mut().write_all(b"331 ok\r\n").await.unwrap();
            } else if cmd.starts_with("PASS ") {
                reader.get_mut().write_all(b"230 in\r\n").await.unwrap();
            } else if cmd == "SYST" {
                reader.get_mut().write_all(b"215 UNIX\r\n").await.unwrap();
            } else if cmd == "FEAT" {
                reader.get_mut().write_all(b"211 end\r\n").await.unwrap();
            } else if cmd.starts_with("OPTS ") || cmd.starts_with("TYPE ") {
                reader.get_mut().write_all(b"200 ok\r\n").await.unwrap();
            } else if cmd.starts_with("RNFR ") {
                // Silent NAT drop: never reply.
                std::future::pending::<()>().await;
                return;
            }
        }
    });

    let map = serde_json::json!({
        "protocol": "ftp",
        "host": "127.0.0.1",
        "port": port,
        "user": "u",
        "password": "p",
        "timeout": 250
    })
    .as_object()
    .unwrap()
    .clone();
    let config = crate::protocol::config::ConnectionConfig::for_test(&map).unwrap();
    let mut backend = FtpBackend::new();
    backend.connect(&config).await.unwrap();

    let result = tokio::time::timeout(Duration::from_secs(2), backend.rename("/a", "/b"))
        .await
        .expect("FTP rename must time out instead of hanging forever");
    assert!(result.is_err());
    assert!(!backend.is_connected());

    server.abort();
}

enum RawFtpReply {
    Continue,
    Close,
    Reply(&'static [u8]),
}

/// Spawns a minimal scripted FTP server that handles login/SYST/FEAT/OPTS/TYPE/QUIT
/// and delegates custom commands (DELE, EPSV/PASV, LIST) to `on_command`.
async fn spawn_raw_ftp_server<F, Fut>(
    on_command: F,
) -> (
    u16,
    Arc<std::sync::atomic::AtomicUsize>,
    tokio::task::JoinHandle<()>,
)
where
    F: Fn(usize, String) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = RawFtpReply> + Send,
{
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let connections = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let connections_for_server = connections.clone();
    let handler = Arc::new(on_command);

    let server = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let num = connections_for_server.fetch_add(1, Ordering::SeqCst) + 1;
            let handler = handler.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(socket);
                let _ = reader.get_mut().write_all(b"220 ready\r\n").await;
                let mut line = String::new();
                let mut data_listener: Option<tokio::net::TcpListener> = None;
                loop {
                    line.clear();
                    if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                        return;
                    }
                    let trimmed = line.trim().to_owned();
                    let upper = trimmed.to_ascii_uppercase();
                    if upper.starts_with("USER ") {
                        let _ = reader.get_mut().write_all(b"331 ok\r\n").await;
                    } else if upper.starts_with("PASS ") {
                        let _ = reader.get_mut().write_all(b"230 in\r\n").await;
                    } else if upper == "SYST" {
                        let _ = reader.get_mut().write_all(b"215 UNIX\r\n").await;
                    } else if upper == "FEAT" {
                        let _ = reader.get_mut().write_all(b"211 end\r\n").await;
                    } else if upper.starts_with("OPTS ") || upper.starts_with("TYPE ") {
                        let _ = reader.get_mut().write_all(b"200 ok\r\n").await;
                    } else if upper == "QUIT" {
                        let _ = reader.get_mut().write_all(b"221 bye\r\n").await;
                        return;
                    } else {
                        match handler(num, trimmed).await {
                            RawFtpReply::Close => return,
                            RawFtpReply::Reply(bytes) => {
                                let _ = reader.get_mut().write_all(bytes).await;
                            }
                            RawFtpReply::Continue if upper == "EPSV" || upper == "PASV" => {
                                let dl =
                                    tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                                let dp = dl.local_addr().unwrap().port();
                                data_listener = Some(dl);
                                let reply = if upper == "EPSV" {
                                    format!("229 Entering Extended Passive Mode (|||{dp}|)\r\n")
                                } else {
                                    format!(
                                        "227 Entering Passive Mode (127,0,0,1,{},{})\r\n",
                                        dp >> 8,
                                        dp & 0xff
                                    )
                                };
                                let _ = reader.get_mut().write_all(reply.as_bytes()).await;
                            }
                            RawFtpReply::Continue if upper.starts_with("LIST") => {
                                let _ = reader.get_mut().write_all(b"150 opening\r\n").await;
                                if let Some(dl) = data_listener.take()
                                    && let Ok((mut data, _)) = dl.accept().await
                                {
                                    let _ = data
                                        .write_all(
                                            b"-rw-r--r-- 1 u g 42 Jan 01 00:00 hello.txt\r\n",
                                        )
                                        .await;
                                    let _ = data.shutdown().await;
                                }
                                let _ = reader.get_mut().write_all(b"226 done\r\n").await;
                            }
                            RawFtpReply::Continue => {
                                let _ = reader.get_mut().write_all(b"200 ok\r\n").await;
                            }
                        }
                    }
                }
            });
        }
    });
    (port, connections, server)
}

async fn ftp_test_session(
    port: u16,
    browse_timeout_ms: u64,
) -> (
    crate::protocol::config::ConnectionConfig,
    crate::session::Sessions,
    String,
    crate::transfer::transfer_pool::TransferPool,
) {
    let map = serde_json::json!({
        "protocol": "ftp",
        "host": "127.0.0.1",
        "port": port,
        "user": "u",
        "password": "p",
        "timeout": 2000
    })
    .as_object()
    .unwrap()
    .clone();
    let config = crate::protocol::config::ConnectionConfig::for_test(&map).unwrap();
    let mut browse = FtpBackend::new();
    browse.connect(&config).await.unwrap();
    let factory_config = config.clone();
    let pool = crate::transfer::transfer_pool::TransferPool::new(
        Arc::new(move || {
            let config = factory_config.clone();
            Box::pin(async move {
                let mut backend = FtpBackend::new();
                backend.connect(&config).await?;
                Ok(Box::new(backend) as crate::transfer::transfer_pool::BoxBackend)
            })
        }),
        crate::transfer::transfer_pool::PoolSize::Fixed(1),
    );
    let sessions = crate::session::Sessions::default();
    let connection_id = uuid::Uuid::new_v4().to_string();
    let slot = sessions.slot_for(&connection_id);
    assert!(sessions.register_pool(&connection_id, &slot, pool.clone()));
    *slot.lock().await = Some(crate::session::Session {
        browse_client: Box::new(browse),
        server: config.server(),
        origin_base: String::new(),
        transfer_pool: pool.clone(),
        browse_timeout_ms,
        browse_config: Some(config.clone()),
    });
    (config, sessions, connection_id, pool)
}

#[tokio::test]
async fn ftp_staging_cleanup_falls_back_to_transfer_connection_after_real_tcp_drop() {
    let deleted = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let deleted_for_server = deleted.clone();
    let (port, _, server) = spawn_raw_ftp_server(move |num, line| {
        let deleted = deleted_for_server.clone();
        async move {
            if let Some(path) = line.strip_prefix("DELE ") {
                if num == 1 {
                    return RawFtpReply::Close;
                }
                deleted.lock().unwrap().push(path.to_owned());
                return RawFtpReply::Reply(b"250 deleted\r\n");
            }
            RawFtpReply::Continue
        }
    })
    .await;

    let (config, sessions, connection_id, pool) = ftp_test_session(port, 2000).await;
    let partial = format!("/in/.ftpeach-{}.part", uuid::Uuid::new_v4());
    let outcome = crate::application::staging_cleanup::cleanup_remote_partial(
        &sessions,
        &connection_id,
        &config.server(),
        &partial,
    )
    .await;
    assert_eq!(outcome, crate::application::staging_cleanup::Cleanup::Done);
    assert_eq!(deleted.lock().unwrap().as_slice(), [partial.as_str()]);
    let slot = sessions.lookup_slot(&connection_id);
    assert!(
        !slot
            .lock()
            .await
            .as_ref()
            .unwrap()
            .browse_client
            .is_connected()
    );

    pool.destroy().await;
    server.abort();
}

#[tokio::test]
async fn browse_list_silently_reconnects_after_idle_drop_and_reports_when_server_is_gone() {
    let conn2_pasv = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let conn2_pasv_for_server = conn2_pasv.clone();
    let (port, connections, server) = spawn_raw_ftp_server(move |num, line| {
        let conn2_pasv = conn2_pasv_for_server.clone();
        async move {
            let upper = line.to_ascii_uppercase();
            if (upper == "EPSV" || upper == "PASV")
                && num == 2
                && conn2_pasv.fetch_add(1, Ordering::SeqCst) == 1
            {
                // Drop connection #2 on its second listing to exercise the live-socket retry path.
                return RawFtpReply::Close;
            }
            RawFtpReply::Continue
        }
    })
    .await;

    let (_config, sessions, connection_id, pool) = ftp_test_session(port, 2000).await;
    let connecting = crate::session::ConnectingClients::default();
    let terminals = crate::terminal::Terminals::default();

    // Simulate silent NOOP drop without tearing down Session.
    {
        let slot = sessions.lookup_slot(&connection_id);
        let mut guard = slot.lock().await;
        let browse = &mut guard.as_mut().unwrap().browse_client;
        browse.disconnect().await.unwrap();
        assert!(!browse.is_connected());
    }

    // 1) After silent disconnect (!is_connected), list_in_session reconnects (#2) and succeeds.
    // 2) While is_connected() is still true, server drops #2 mid-LIST; fallback reconnects (#3).
    for expected_connections in [2usize, 3] {
        let entries = crate::commands::session::browse::list_in_session(
            &sessions,
            &connecting,
            &terminals,
            &connection_id,
            Some("/"),
        )
        .await
        .unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "hello.txt");
        assert_eq!(connections.load(Ordering::SeqCst), expected_connections);
    }

    // 3) Now stop the server and drop browse: list_in_session fails honestly.
    server.abort();
    {
        let slot = sessions.lookup_slot(&connection_id);
        let mut guard = slot.lock().await;
        guard
            .as_mut()
            .unwrap()
            .browse_client
            .disconnect()
            .await
            .unwrap();
    }
    let err = crate::commands::session::browse::list_in_session(
        &sessions,
        &connecting,
        &terminals,
        &connection_id,
        Some("/"),
    )
    .await
    .err()
    .expect("expected browse error when server is gone");
    assert!(
        matches!(
            err.code,
            crate::ipc::ErrorCode::ConnectionLost
                | crate::ipc::ErrorCode::ConnectionRefused
                | crate::ipc::ErrorCode::TimedOut
        ),
        "expected connection-loss error, got {:?}",
        err.code
    );

    pool.destroy().await;
}

#[tokio::test]
async fn browse_timeout_does_not_destroy_transfer_pool() {
    let (port, _, server) = spawn_raw_ftp_server(|num, line| async move {
        let upper = line.to_ascii_uppercase();
        if (upper == "EPSV" || upper == "PASV") && num == 1 {
            // Stall the browse connection forever so browse_timeout triggers.
            tokio::time::sleep(Duration::from_secs(60)).await;
            return RawFtpReply::Close;
        }
        RawFtpReply::Continue
    })
    .await;

    let (_config, sessions, connection_id, pool) = ftp_test_session(port, 250).await;
    let connecting = crate::session::ConnectingClients::default();
    let terminals = crate::terminal::Terminals::default();

    let err = crate::commands::session::browse::list_in_session(
        &sessions,
        &connecting,
        &terminals,
        &connection_id,
        Some("/"),
    )
    .await
    .err()
    .expect("expected browse error when server is gone");
    assert_eq!(err.code, crate::ipc::ErrorCode::TimedOut);

    // Transfer pool must still be alive and able to run a task after browse timed out.
    let pool_ok = pool
        .run(
            "after-browse-timeout".into(),
            Box::new(|backend| {
                Box::pin(async move {
                    assert!(backend.is_connected());
                    Ok(())
                })
            }),
        )
        .await;
    assert!(
        pool_ok.is_ok(),
        "transfer pool was destroyed by browse timeout: {pool_ok:?}"
    );

    pool.destroy().await;
    server.abort();
}

#[test]
fn feat_mfmt_and_timestamp_formatting_cover_utc_and_bounds() {
    assert!(feat_offers_mfmt(
        "211-Features:\r\n MFMT\r\n UTF8\r\n211 End"
    ));
    assert!(feat_offers_mfmt("211-Features:\r\n mfmt\r\n211 End"));
    assert!(!feat_offers_mfmt(
        "211-Features:\r\n MDTM\r\n MLST type*;size*;\r\n211 End"
    ));

    let ts: Timestamp = "2024-03-15T10:20:30Z".parse().unwrap();
    assert_eq!(format_mfmt_timestamp(ts).as_deref(), Some("20240315102030"));
    let pre_epoch: Timestamp = "1969-12-31T23:59:59Z".parse().unwrap();
    assert_eq!(format_mfmt_timestamp(pre_epoch), None);
}

#[tokio::test]
async fn ftp_precision_mdtm_download_and_mfmt_upload_and_unsupported_log_once() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    async fn spawn_mtime_ftp_server(
        offer_mlsd_and_mfmt: bool,
    ) -> (
        u16,
        Arc<std::sync::Mutex<Vec<String>>>,
        tokio::task::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mfmt_commands: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
        let recorded = mfmt_commands.clone();
        let server = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let recorded = recorded.clone();
                tokio::spawn(async move {
                    let (reader, mut writer) = socket.into_split();
                    let mut lines = BufReader::new(reader).lines();
                    let _ = writer.write_all(b"220 ready\r\n").await;
                    let mut data_listener: Option<TcpListener> = None;
                    while let Ok(Some(line)) = lines.next_line().await {
                        let cmd = line
                            .split_whitespace()
                            .next()
                            .unwrap_or_default()
                            .to_ascii_uppercase();
                        match cmd.as_str() {
                            "USER" => {
                                let _ = writer.write_all(b"331 pass\r\n").await;
                            }
                            "PASS" => {
                                let _ = writer.write_all(b"230 ok\r\n").await;
                            }
                            "SYST" => {
                                let _ = writer.write_all(b"215 UNIX\r\n").await;
                            }
                            "FEAT" => {
                                let body = if offer_mlsd_and_mfmt {
                                    b"211-Features\r\n MLST type*;size*;modify*;\r\n MFMT\r\n MDTM\r\n UTF8\r\n211 End\r\n".as_slice()
                                } else {
                                    b"211-Features\r\n UTF8\r\n211 End\r\n".as_slice()
                                };
                                let _ = writer.write_all(body).await;
                            }
                            "OPTS" | "TYPE" | "NOOP" => {
                                let _ = writer.write_all(b"200 ok\r\n").await;
                            }
                            "EPSV" => {
                                let dl = TcpListener::bind("127.0.0.1:0").await.unwrap();
                                let dp = dl.local_addr().unwrap().port();
                                data_listener = Some(dl);
                                let _ = writer
                                    .write_all(
                                        format!("229 Extended Passive (|||{dp}|)\r\n").as_bytes(),
                                    )
                                    .await;
                            }
                            "PASV" => {
                                let dl = TcpListener::bind("127.0.0.1:0").await.unwrap();
                                let dp = dl.local_addr().unwrap().port();
                                data_listener = Some(dl);
                                let _ = writer
                                    .write_all(
                                        format!(
                                            "227 Passive (127,0,0,1,{},{})\r\n",
                                            dp / 256,
                                            dp % 256
                                        )
                                        .as_bytes(),
                                    )
                                    .await;
                            }
                            "MLSD" => {
                                let dl = data_listener.take().unwrap();
                                let _ = writer.write_all(b"150 opening\r\n").await;
                                if let Ok((mut ds, _)) = dl.accept().await {
                                    let _ = ds
                                        .write_all(
                                            b"type=file;size=5;modify=20240315102030; a.txt\r\n",
                                        )
                                        .await;
                                }
                                let _ = writer.write_all(b"226 done\r\n").await;
                            }
                            "LIST" => {
                                let dl = data_listener.take().unwrap();
                                let _ = writer.write_all(b"150 opening\r\n").await;
                                if let Ok((mut ds, _)) = dl.accept().await {
                                    let _ = ds
                                        .write_all(b"-rw-r--r-- 1 u g 5 Mar 15 2024 a.txt\r\n")
                                        .await;
                                }
                                let _ = writer.write_all(b"226 done\r\n").await;
                            }
                            "SIZE" => {
                                let _ = writer.write_all(b"213 5\r\n").await;
                            }
                            "MDTM" => {
                                let _ = writer.write_all(b"213 20240315102030\r\n").await;
                            }
                            "RETR" => {
                                let dl = data_listener.take().unwrap();
                                let _ = writer.write_all(b"150 opening\r\n").await;
                                if let Ok((mut ds, _)) = dl.accept().await {
                                    let _ = ds.write_all(b"hello").await;
                                }
                                let _ = writer.write_all(b"226 done\r\n").await;
                            }
                            "MFMT" => {
                                recorded.lock().unwrap().push(line.clone());
                                if offer_mlsd_and_mfmt {
                                    let _ = writer
                                        .write_all(b"213 Modify=20240315102030; /a.txt\r\n")
                                        .await;
                                } else {
                                    let _ =
                                        writer.write_all(b"502 Command not implemented\r\n").await;
                                }
                            }
                            "QUIT" => {
                                let _ = writer.write_all(b"221 bye\r\n").await;
                                return;
                            }
                            _ => {
                                let _ = writer.write_all(b"500 unknown\r\n").await;
                            }
                        }
                    }
                });
            }
        });
        (port, mfmt_commands, server)
    }

    let expected: Timestamp = "2024-03-15T10:20:30Z".parse().unwrap();
    let ftp_cfg = |port: u16| {
        crate::protocol::config::ConnectionConfig::for_test(
            serde_json::json!({
                "protocol": "ftp",
                "host": "127.0.0.1",
                "port": port,
                "user": "u",
                "password": "p",
            })
            .as_object()
            .unwrap(),
        )
        .unwrap()
    };

    // 1. Server with MLSD + MFMT + MDTM
    let (port, mfmt_commands, server) = spawn_mtime_ftp_server(true).await;
    let cfg = ftp_cfg(port);
    let mut backend = FtpBackend::new();
    backend.connect(&cfg).await.unwrap();
    let entries = backend.list("/").await.unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(
        entries[0].modified_at_precision,
        Some(crate::protocol::TimestampPrecision::Exact)
    );
    assert_eq!(backend.modified_time("/a.txt").await, Some(expected));

    let root = std::env::temp_dir().join(format!("ftpeach-ftp-mtime-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let dest = root.join("a.txt");
    crate::protocol::PRESERVE_TIMESTAMPS_OVERRIDE
        .scope(
            true,
            backend.download("/a.txt", &dest, false, Arc::new(|_| {})),
        )
        .await
        .unwrap();
    let actual =
        Timestamp::try_from(std::fs::metadata(&dest).unwrap().modified().unwrap()).unwrap();
    assert!((actual.as_second() - expected.as_second()).abs() <= 1);

    backend.set_modified_time("/a.txt", expected).await;
    assert_eq!(
        mfmt_commands.lock().unwrap().as_slice(),
        &["MFMT 20240315102030 /a.txt"]
    );
    backend.disconnect().await.unwrap();
    std::fs::remove_dir_all(root).unwrap();
    server.abort();

    // 2. Server without MLSD or MFMT: coarse LIST precision, mfmtUnsupported logged strictly once per session.
    let (port, _, server) = spawn_mtime_ftp_server(false).await;
    let cfg = ftp_cfg(port);
    let shared = SharedFtpSession::default();
    let logged_keys: Arc<std::sync::Mutex<Vec<&'static str>>> = Arc::default();
    let sink_keys = logged_keys.clone();
    let sink: LogSink = Arc::new(move |text, _| {
        if let LogText::Key { key, .. } = text {
            sink_keys.lock().unwrap().push(key);
        }
    });
    let mut worker_a = FtpBackend::with_shared_session(shared.clone());
    worker_a.set_log_sink(Some(sink.clone()));
    worker_a.connect(&cfg).await.unwrap();
    let mut worker_b = FtpBackend::with_shared_session(shared);
    worker_b.set_log_sink(Some(sink));
    worker_b.connect(&cfg).await.unwrap();

    let entries = worker_a.list("/").await.unwrap();
    assert_eq!(
        entries[0].modified_at_precision,
        Some(crate::protocol::TimestampPrecision::Coarse)
    );
    worker_a.set_modified_time("/a.txt", expected).await;
    worker_b.set_modified_time("/b.txt", expected).await;
    let unsupported_count = logged_keys
        .lock()
        .unwrap()
        .iter()
        .filter(|&&k| k == "mfmtUnsupported")
        .count();
    assert_eq!(unsupported_count, 1);

    worker_a.disconnect().await.unwrap();
    worker_b.disconnect().await.unwrap();
    server.abort();
}
