use super::*;
use crate::protocol::LogText;
use std::sync::Arc;

/// A client that dials the loopback test server itself. reqwest's default
/// follows the system proxy, which on Windows ignores the `127.*` bypass, so
/// with a local proxy running these tests would wait on it and fail.
fn test_client() -> Client {
    Client::builder().no_proxy().build().unwrap()
}

#[tokio::test]
async fn relay_rejects_unsolicited_partial_and_bodyless_success_before_writing() {
    for status in ["206 Partial Content", "204 No Content", "205 Reset Content"] {
        let (mut backend, server) = single_response(status, "").await;
        let mut bytes = Vec::new();
        let error = backend
            .download_to_writer("/file", &mut bytes)
            .await
            .unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::IntegrityMismatch
        );
        assert!(bytes.is_empty());
        server.await.unwrap();
    }
}

#[test]
fn resumed_range_must_reach_eof_even_when_metadata_size_is_unknown() {
    assert!(validate_content_range(Some("bytes 5-7/10"), 5, None).is_err());
    assert!(validate_content_range(Some("bytes 5-9/10"), 5, None).is_ok());
    assert!(validate_content_range(Some("bytes 5-10/10"), 5, None).is_err());
}

#[tokio::test]
async fn oversized_chunked_download_stops_before_eof_and_preserves_destination() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        // Fresh chunked GET has no Content-Length, so it queries PROPFIND for
        // size; a read of the wrong length then asks again via HEAD -> PROPFIND.
        for method in ["GET", "PROPFIND", "HEAD", "PROPFIND"] {
            let (mut socket, _) = listener.accept().await.unwrap();
            assert!(read_request(&mut socket).await.starts_with(method));
            match method {
                "PROPFIND" => {
                    let body = "<multistatus><response><href>/file</href><propstat><prop><getcontentlength>3</getcontentlength></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>";
                    socket.write_all(format!("HTTP/1.1 207 Multi-Status\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
                }
                "HEAD" => socket.write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap(),
                _ => {
                    socket.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nabcd\r\n").await.unwrap();
                    // Never ends the body: the excess alone must stop the read.
                    tokio::spawn(async move {
                        let _socket = socket;
                        std::future::pending::<()>().await;
                    });
                }
            }
        }
    });
    let mut backend = backend_at(address);
    let root = std::env::temp_dir().join(format!("webdav-oversize-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&root).await.unwrap();
    let target = root.join("target");
    tokio::fs::write(&target, b"original").await.unwrap();
    let result = tokio::time::timeout(
        Duration::from_secs(2),
        backend.download("/file", &target, false, Arc::new(|_| {})),
    )
    .await;
    server.abort();
    let error = result
        .expect("must reject excess bytes without waiting for EOF")
        .unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&error).code,
        ErrorCode::IntegrityMismatch
    );
    assert_eq!(tokio::fs::read(&target).await.unwrap(), b"original");
    tokio::fs::remove_dir_all(root).await.unwrap();
}

/// Reads one request's header, up to the blank line.
async fn read_head(socket: &mut tokio::net::TcpStream) -> Vec<u8> {
    let mut header = Vec::new();
    while !header.ends_with(b"\r\n\r\n") {
        header.push(socket.read_u8().await.unwrap());
    }
    header
}

/// A backend that sends every request to the test server at `address`.
fn backend_at(address: std::net::SocketAddr) -> WebDavBackend {
    WebDavBackend {
        client: Some(test_client()),
        base_url: format!("http://{address}"),
        ..Default::default()
    }
}

/// Reads one request, body included, and returns its header.
async fn read_request(socket: &mut tokio::net::TcpStream) -> String {
    let header = String::from_utf8(read_head(socket).await).unwrap();
    let length = header
        .lines()
        .find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().unwrap())
        })
        .unwrap_or(0);
    socket.read_exact(&mut vec![0; length]).await.unwrap();
    header
}

async fn single_response(status: &str, body: &str) -> (WebDavBackend, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let task = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request(&mut socket).await;
        socket.write_all(response.as_bytes()).await.unwrap();
    });
    (
        WebDavBackend {
            client: Some(test_client()),
            base_url: format!("http://{address}/encoded%20base"),
            ..Default::default()
        },
        task,
    )
}

/// A cleartext server that records what every request carried, so a test
/// can assert on the absence of a header rather than on a happy path.
async fn recording_http_server(
    reply: &'static str,
) -> (String, Arc<tokio::sync::Mutex<Vec<String>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let seen = Arc::new(tokio::sync::Mutex::new(Vec::new()));
    let recorded = Arc::clone(&seen);
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let mut header = Vec::new();
            while !header.ends_with(b"\r\n\r\n") {
                match socket.read_u8().await {
                    Ok(byte) => header.push(byte),
                    Err(_) => break,
                }
            }
            let request = String::from_utf8_lossy(&header).into_owned();
            let length = request
                .lines()
                .find_map(|line| {
                    let (key, value) = line.split_once(':')?;
                    key.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().unwrap_or(0))
                })
                .unwrap_or(0);
            let _ = socket.read_exact(&mut vec![0; length]).await;
            recorded.lock().await.push(request);
            let _ = socket.write_all(reply.as_bytes()).await;
        }
    });
    (format!("http://{address}/dav"), seen)
}

fn webdav_config(url: &str, extra: serde_json::Value) -> crate::protocol::config::ConnectionConfig {
    let mut map = serde_json::json!({ "protocol": "webdav", "webdavUrl": url })
        .as_object()
        .unwrap()
        .clone();
    for (key, value) in extra.as_object().unwrap() {
        map.insert(key.clone(), value.clone());
    }
    crate::protocol::config::ConnectionConfig::for_test(&map).unwrap()
}

async fn carried_authorization(seen: &Arc<tokio::sync::Mutex<Vec<String>>>) -> bool {
    seen.lock()
        .await
        .iter()
        .any(|request| request.to_ascii_lowercase().contains("authorization:"))
}

const COLLECTION_REPLY: &str = "HTTP/1.1 207 Multi-Status\r\nContent-Length: 174\r\nConnection: close\r\n\r\n<multistatus><response><href>/dav/</href><propstat><prop><resourcetype><collection/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>";

#[tokio::test]
async fn basic_login_succeeds_but_a_digest_only_server_is_refused() {
    for (reply, succeeds) in [
        (COLLECTION_REPLY, true),
        (
            "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Digest realm=\"dav\", nonce=\"test\", qop=\"auth\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            false,
        ),
    ] {
        let (url, seen) = recording_http_server(reply).await;
        let config = webdav_config(
            &url,
            serde_json::json!({
                "user": "local", "password": "test", "allowCleartextAuth": true
            }),
        );
        let mut backend = WebDavBackend::new();
        let result = backend.connect(&config).await;
        if succeeds {
            result.unwrap();
            backend.disconnect().await.unwrap();
        } else {
            assert_eq!(
                crate::ipc::CommandError::from_anyhow(&result.unwrap_err()).code,
                ErrorCode::AuthFailed
            );
            assert!(!backend.is_connected());
        }
        let requests = seen.lock().await;
        assert!(requests.iter().any(|request| {
            request
                .to_ascii_lowercase()
                .contains("authorization: basic ")
        }));
        assert!(!requests.iter().any(|request| {
            request
                .to_ascii_lowercase()
                .contains("authorization: digest ")
        }));
    }
}

/// The redirect that would make the connection safe arrives in the reply to
/// a request that has already gone out, so a password sent with the first
/// PROPFIND is on the wire whatever the server answers.
#[tokio::test]
async fn an_unencrypted_server_never_sees_the_password() {
    for reply in [
        "HTTP/1.1 301 Moved Permanently\r\nLocation: https://elsewhere.example/dav/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        "HTTP/1.1 302 Found\r\nLocation: https://elsewhere.example/dav/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        "HTTP/1.1 307 Temporary Redirect\r\nLocation: https://elsewhere.example/dav/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        "HTTP/1.1 308 Permanent Redirect\r\nLocation: https://elsewhere.example/dav/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    ] {
        let (url, seen) = recording_http_server(reply).await;
        let config = webdav_config(
            &url,
            serde_json::json!({ "user": "u", "password": "hunter2" }),
        );
        let mut backend = WebDavBackend::new();
        assert!(backend.connect(&config).await.is_err(), "{reply}");
        assert!(!backend.is_connected());
        assert!(
            !carried_authorization(&seen).await,
            "the password was sent for {reply}"
        );
        for request in seen.lock().await.iter() {
            assert!(
                !request.contains("hunter2"),
                "password appeared in {request}"
            );
        }
    }
}

/// Refusing has to say so rather than quietly connecting without the
/// password or falling back to an anonymous session.
#[tokio::test]
async fn cleartext_login_is_refused_until_the_user_allows_it() {
    let reply = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    let (url, seen) = recording_http_server(reply).await;
    let config = webdav_config(
        &url,
        serde_json::json!({ "user": "u", "password": "hunter2" }),
    );
    let error = WebDavBackend::new().connect(&config).await.unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&error).code,
        ErrorCode::CleartextSignIn
    );
    assert!(!carried_authorization(&seen).await);

    let (url, seen) = recording_http_server(reply).await;
    let allowed = webdav_config(
        &url,
        serde_json::json!({ "user": "u", "password": "hunter2", "allowCleartextAuth": true }),
    );
    let error = WebDavBackend::new().connect(&allowed).await.unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&error).code,
        ErrorCode::AuthFailed
    );
    assert!(carried_authorization(&seen).await);
}

/// A server that wants no password is still browsable over plain HTTP.
#[tokio::test]
async fn an_unencrypted_server_without_a_login_still_connects() {
    let (url, seen) = recording_http_server(COLLECTION_REPLY).await;
    let mut backend = WebDavBackend::new();
    backend
        .connect(&webdav_config(&url, serde_json::json!({})))
        .await
        .expect("anonymous connect");
    assert!(backend.is_connected());
    assert!(!carried_authorization(&seen).await);
}

/// The warning is about a certificate nobody checks, so an address without
/// TLS gets none, and one connect says it once although it builds two clients.
#[tokio::test]
async fn an_unchecked_certificate_is_warned_about_once_and_only_over_tls() {
    let (url, _seen) = recording_http_server(COLLECTION_REPLY).await;
    let warnings_for = |url: String| async move {
        let lines = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = lines.clone();
        let mut backend = WebDavBackend::new();
        backend.set_log_sink(Some(Arc::new(move |text, _kind| {
            if let LogText::Raw(line) = text {
                sink.lock().unwrap().push(line);
            }
        })));
        let config = webdav_config(&url, serde_json::json!({ "allowInvalidCert": true }));
        let _ = backend.connect(&config).await;
        let lines = lines.lock().unwrap();
        lines
            .iter()
            .filter(|line| line.contains("certificate verification is disabled"))
            .count()
    };
    assert_eq!(warnings_for(url.clone()).await, 0);
    // The handshake with a plain HTTP server fails; the warning comes first.
    assert_eq!(
        warnings_for(url.replacen("http://", "https://", 1)).await,
        1
    );
}

/// A password in the address is a second, silent place to keep one: it would
/// be logged with the address, exported with the bookmark, and sent before
/// anything decided it was safe to send.
#[test]
fn a_webdav_address_may_not_carry_credentials_or_a_query() {
    for url in [
        "https://user:hunter2@example.com/dav",
        "https://user@example.com/dav",
        "https://example.com/dav?token=hunter2",
        "https://example.com/dav#hunter2",
    ] {
        let map = serde_json::json!({ "protocol": "webdav", "webdavUrl": url })
            .as_object()
            .unwrap()
            .clone();
        assert!(
            crate::protocol::config::ConnectionConfig::for_test(&map).is_err(),
            "{url} was accepted"
        );
    }
    let map = serde_json::json!({ "protocol": "webdav", "webdavUrl": "https://example.com/dav" })
        .as_object()
        .unwrap()
        .clone();
    assert!(crate::protocol::config::ConnectionConfig::for_test(&map).is_ok());
}

/// The upgrade exists to move credentials onto TLS, so it must never run the
/// other way or off the host the user chose.
#[test]
fn the_address_is_only_ever_upgraded_never_downgraded() {
    assert_eq!(
        https_upgrade("http://example.com/dav", "https://example.com/dav/"),
        Some("https://example.com/dav".to_string())
    );
    for (base, location) in [
        ("https://example.com/dav", "http://example.com/dav/"),
        ("http://example.com/dav", "https://elsewhere.example/dav/"),
        ("http://example.com/dav", "https://example.com/other/"),
        ("http://example.com/dav", "https://example.com/dav/?token=x"),
        ("http://example.com/dav", "http://example.com/dav/"),
    ] {
        assert_eq!(https_upgrade(base, location), None, "{base} -> {location}");
    }
}

/// A same-size overwrite in the second nginx dated its reply keeps the ETag,
/// so a version from that second must not let a resume splice old onto new.
#[test]
fn a_version_from_the_second_the_file_changed_is_not_trusted() {
    let headers = |pairs: &[(&'static str, &'static str)]| {
        let mut map = reqwest::header::HeaderMap::new();
        for (name, value) in pairs {
            map.insert(*name, reqwest::header::HeaderValue::from_static(value));
        }
        map
    };
    let modified = ("last-modified", "Thu, 24 Sep 2026 10:00:00 GMT");
    let etag = ("etag", "\"66f28e20-2000000\"");
    assert_eq!(
        resume_version(&headers(&[
            etag,
            modified,
            ("date", "Thu, 24 Sep 2026 10:00:01 GMT")
        ])),
        Some("\"66f28e20-2000000\"".to_string())
    );
    assert_eq!(
        resume_version(&headers(&[
            etag,
            modified,
            ("date", "Thu, 24 Sep 2026 10:00:00 GMT")
        ])),
        None
    );
    assert_eq!(
        resume_version(&headers(&[
            modified,
            ("date", "Thu, 24 Sep 2026 10:05:00 GMT")
        ])),
        Some(modified.1.to_string())
    );
    assert_eq!(resume_version(&headers(&[etag])), Some(etag.1.to_string()));
    assert_eq!(resume_version(&headers(&[("etag", "W/\"weak\"")])), None);
}

/// A backend outlives its session: it sits in a pool slot, and until
/// something drops it a password it no longer needs is still in the struct.
#[tokio::test]
async fn disconnect_forgets_its_credentials() {
    let (url, _seen) = recording_http_server(COLLECTION_REPLY).await;
    let config = webdav_config(
        &url,
        serde_json::json!({ "user": "u", "password": "hunter2", "allowCleartextAuth": true }),
    );
    let mut backend = WebDavBackend::new();
    backend.connect(&config).await.expect("connect");
    assert_eq!(backend.password.expose(), "hunter2");
    backend.disconnect().await.expect("disconnect");
    assert!(backend.password.expose().is_empty());
    assert!(backend.user.is_empty());
    assert!(!backend.send_credentials);
}

#[tokio::test]
async fn connect_rejects_a_successful_html_login_page() {
    let (mut backend, server) = single_response("200 OK", "<html>Sign in</html>").await;
    let map = serde_json::json!({"protocol": "webdav", "webdavUrl": backend.base_url})
        .as_object()
        .unwrap()
        .clone();
    let config = crate::protocol::config::ConnectionConfig::for_test(&map).unwrap();
    assert!(backend.connect(&config).await.is_err());
    assert!(!backend.is_connected());
    server.await.unwrap();
}

#[tokio::test]
async fn a_401_is_a_rejected_login_at_connect_and_a_denied_resource_after() {
    let (mut backend, server) = single_response("401 Unauthorized", "").await;
    let map = serde_json::json!({"protocol": "webdav", "webdavUrl": backend.base_url})
        .as_object()
        .unwrap()
        .clone();
    let config = crate::protocol::config::ConnectionConfig::for_test(&map).unwrap();
    let error = backend.connect(&config).await.unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&error).code,
        ErrorCode::AuthFailed
    );
    server.await.unwrap();

    let (mut backend, server) = single_response("401 Unauthorized", "").await;
    backend.connected = true;
    let Err(error) = backend.list("/no-read-dir").await else {
        panic!("listing a refused folder succeeded");
    };
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&error).code,
        ErrorCode::PermissionDenied
    );
    server.await.unwrap();
}

#[tokio::test]
async fn mkdir_accepts_405_only_for_an_existing_collection() {
    for collection in [false, true] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for method in ["MKCOL", "PROPFIND"] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let header = read_head(&mut socket).await;
                let header = String::from_utf8(header).unwrap();
                assert!(header.starts_with(method));
                // Cleartext sign-in is not allowed, so neither request may name the user.
                assert!(
                    !header.to_ascii_lowercase().contains("authorization:"),
                    "{header}"
                );
                let length = header
                    .lines()
                    .find_map(|line| {
                        let (key, value) = line.split_once(':')?;
                        key.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap_or(0);
                socket.read_exact(&mut vec![0; length]).await.unwrap();
                let (status, body) = if method == "MKCOL" {
                    ("405 Method Not Allowed", String::new())
                } else {
                    (
                        "207 Multi-Status",
                        format!(
                            "<multistatus><response><href>/folder</href><propstat><prop><resourcetype>{}</resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>",
                            if collection { "<collection/>" } else { "" }
                        ),
                    )
                };
                socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            }
        });
        let mut backend = WebDavBackend {
            user: "u".into(),
            ..backend_at(address)
        };
        assert_eq!(backend.mkdir("/folder").await.is_ok(), collection);
        server.await.unwrap();
    }
}

#[tokio::test]
async fn mkdir_makes_the_folder_in_one_request_and_walks_only_for_a_missing_parent() {
    // `/a` is missing on the second run: the server answers 409 Conflict until it is made.
    for parent_missing in [false, true] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut made = std::collections::HashSet::from(["/a".to_string(), "/a/b".to_string()]);
            if parent_missing {
                made.clear();
            }
            let mut seen = Vec::new();
            let expected = if parent_missing { 4 } else { 1 };
            for _ in 0..expected {
                let (mut socket, _) = listener.accept().await.unwrap();
                let header = read_head(&mut socket).await;
                let line = String::from_utf8(header).unwrap();
                let path = line
                    .split_whitespace()
                    .nth(1)
                    .unwrap()
                    .trim_end_matches('/');
                let parent = path.rsplit_once('/').unwrap().0;
                let status = if parent.is_empty() || made.contains(parent) {
                    made.insert(path.to_string());
                    "201 Created"
                } else {
                    "409 Conflict"
                };
                seen.push(path.to_string());
                socket
                    .write_all(
                        format!(
                            "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
            }
            seen
        });
        let mut backend = backend_at(address);
        backend.mkdir("/a/b/c").await.unwrap();
        let seen = server.await.unwrap();
        if parent_missing {
            assert_eq!(seen, ["/a/b/c", "/a", "/a/b", "/a/b/c"]);
        } else {
            assert_eq!(seen, ["/a/b/c"]);
        }
    }
}

#[tokio::test]
async fn listing_excludes_encoded_self_siblings_and_nested_descendants() {
    let body = r#"<multistatus>
        <response><href>/encoded%20base/dir/</href></response>
        <response><href>/encoded%20base/dir/file%20name</href></response>
        <response><href>/encoded%20base/dir/nested/file</href></response>
        <response><href>/encoded%20base/dir-other/wrong</href></response>
        </multistatus>"#;
    let (mut backend, server) = single_response("207 Multi-Status", body).await;
    let entries = backend.list("/dir").await.unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "file name");
    server.await.unwrap();
}

#[tokio::test]
async fn multistatus_delete_and_move_surface_child_failures() {
    for operation in 0..3 {
        let body = r#"<multistatus><response><href>/locked</href><status>HTTP/1.1 403 Forbidden</status></response></multistatus>"#;
        let (mut backend, server) = single_response("207 Multi-Status", body).await;
        let result = match operation {
            0 => backend.remove("/folder", true).await,
            1 => backend.rename("/folder", "/new").await,
            _ => backend.rename_no_replace("/folder", "/new").await,
        };
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&result.unwrap_err()).code,
            ErrorCode::PermissionDenied
        );
        server.await.unwrap();
    }
}

#[tokio::test]
async fn no_replace_move_onto_a_taken_destination_says_it_exists() {
    let (mut backend, server) = single_response("412 Precondition Failed", "").await;
    let error = backend
        .rename_no_replace("/staged.part", "/taken.txt")
        .await
        .unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&error).code,
        ErrorCode::AlreadyExists
    );
    server.await.unwrap();
}

#[tokio::test]
async fn rejected_put_does_not_wait_for_a_stalled_source() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_head(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
            .await
            .unwrap();
        std::future::pending::<()>().await;
    });
    let backend = WebDavBackend {
        idle_timeout: Duration::from_secs(60),
        ..backend_at(address)
    };
    let (_producer, mut reader) = tokio::io::duplex(1);
    let result = tokio::time::timeout(
        Duration::from_secs(2),
        backend.send_upload("/file", &mut reader, Some(1024), Arc::new(|_| {})),
    )
    .await
    .unwrap();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&result.unwrap_err()).code,
        ErrorCode::PermissionDenied
    );
    server.abort();
}

#[tokio::test]
async fn propfind_status_is_preserved_when_error_body_stalls() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_head(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 100\r\n\r\n")
            .await
            .unwrap();
        std::future::pending::<()>().await;
    });
    let result = tokio::time::timeout(
        Duration::from_secs(2),
        WebDavBackend::propfind(&test_client(), format!("http://{address}"), 0, "", ""),
    )
    .await
    .unwrap();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&result.unwrap_err()).code,
        ErrorCode::PermissionDenied
    );
    server.abort();
}

#[test]
fn propfind_rejects_truncated_wrong_root_and_over_budget_documents() {
    for xml in [
        "",
        "<html>not DAV</html>",
        "<multistatus><response><href>/file</href>",
        "<multistatus/><multistatus/>",
    ] {
        assert!(parse_propfind(xml).is_err(), "{xml}");
    }
    let xml = format!(
        "<multistatus>{}</multistatus>",
        "<response><href>/file</href></response>"
            .repeat(crate::protocol::MAX_RAW_DIRECTORY_ENTRIES + 1)
    );
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&parse_propfind(&xml).err().unwrap()).code,
        ErrorCode::ResourceLimit
    );
}

#[test]
fn entity_references_stay_in_hrefs() {
    let entries = parse_propfind(
        "<multistatus><response><href>/a&amp;b &#38; c&#x26;d&lt;</href></response></multistatus>",
    )
    .unwrap();
    assert_eq!(entries[0].href, "/a&b & c&d<");
    assert!(
        parse_propfind("<multistatus><response><href>/&nbsp;</href></response></multistatus>")
            .is_err()
    );
}

#[test]
fn propstat_status_controls_which_metadata_is_trusted() {
    let entries = parse_propfind(r#"<multistatus><response><href>/file</href>
      <propstat><prop><getcontentlength>0</getcontentlength></prop><status>HTTP/1.1 200 OK</status></propstat>
      <propstat><prop><getcontentlength>999</getcontentlength><resourcetype><collection/></resourcetype></prop><status>HTTP/1.1 404 Not Found</status></propstat>
      </response></multistatus>"#).unwrap();
    assert_eq!(entries[0].size, Some(0));
    assert!(!entries[0].is_dir);
    let unknown = parse_propfind(r#"<multistatus><response><href>/file</href><propstat><prop><getcontentlength>0</getcontentlength></prop><status>HTTP/1.1 404 Not Found</status></propstat></response></multistatus>"#).unwrap();
    assert_eq!(unknown[0].size, None);
    assert!(parse_propfind(r#"<multistatus><response><href>/file</href><status>HTTP/1.1 403 Forbidden</status></response></multistatus>"#).is_err());
}

#[tokio::test]
async fn upload_bytes_are_paced_across_http_time_windows() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let length = 64 * 1024;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_head(&mut socket).await;
        let start = std::time::Instant::now();
        let mut windows = std::collections::BTreeMap::<u128, usize>::new();
        let mut received = 0;
        let mut buffer = [0; 4096];
        while received < length {
            let n = socket.read(&mut buffer).await.unwrap();
            assert!(n > 0);
            received += n;
            *windows
                .entry(start.elapsed().as_millis() / 250)
                .or_default() += n;
        }
        socket
            .write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        windows
    });
    let backend = WebDavBackend {
        upload_client: Some(test_client()),
        idle_timeout: Duration::from_secs(5),
        ..backend_at(address)
    };
    let limiter = crate::transfer::rate_limiter::RateLimiter::new(length as u64);
    // Exclude the intentional one-second startup token bucket from steady-state pacing.
    limiter.acquire(length as u64).await;
    let observed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let progress = observed.clone();
    let start = std::time::Instant::now();
    backend
        .send_upload_with_limiter(
            "/paced",
            &mut std::io::Cursor::new(vec![7; length]),
            Some(length as u64),
            Arc::new(move |info| {
                if let ProgressInfo::Progress { bytes, .. } = info {
                    progress.lock().unwrap().push(bytes);
                }
            }),
            &limiter,
        )
        .await
        .unwrap();
    assert!(start.elapsed() >= Duration::from_millis(850));
    let windows = server.await.unwrap();
    assert!(windows.len() >= 3, "upload arrived in a burst: {windows:?}");
    assert!(
        windows.values().all(|bytes| *bytes <= length / 2),
        "upload exceeded a time window: {windows:?}"
    );
    let progress = observed.lock().unwrap();
    assert!(progress.len() >= 6);
    assert!(progress.windows(2).all(|pair| pair[1] > pair[0]));
    assert_eq!(progress.last(), Some(&(length as u64)));
}

#[tokio::test]
async fn concurrent_gigabyte_uploads_admit_only_sixteen_bounded_readers() {
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use tokio::io::{AsyncRead, ReadBuf};
    struct Source {
        started: bool,
        seen: tokio::sync::mpsc::UnboundedSender<usize>,
    }
    impl AsyncRead for Source {
        fn poll_read(
            mut self: Pin<&mut Self>,
            _: &mut Context<'_>,
            buffer: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            if self.started {
                return Poll::Pending;
            }
            self.started = true;
            self.seen.send(buffer.remaining()).unwrap();
            let capacity = buffer.remaining();
            buffer.initialize_unfilled().fill(7);
            buffer.advance(capacity);
            Poll::Ready(Ok(()))
        }
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let mut connections = Vec::new();
        while let Ok((socket, _)) = listener.accept().await {
            connections.push(socket);
        }
    });
    let backend = Arc::new(WebDavBackend {
        upload_client: Some(test_client()),
        idle_timeout: Duration::from_secs(30),
        ..backend_at(address)
    });
    let (seen, mut reads) = tokio::sync::mpsc::unbounded_channel();
    let mut uploads = tokio::task::JoinSet::new();
    for _ in 0..17 {
        let backend = backend.clone();
        let seen = seen.clone();
        uploads.spawn(async move {
            backend
                .send_upload(
                    "/large",
                    &mut Source {
                        started: false,
                        seen,
                    },
                    Some(1 << 30),
                    Arc::new(|_| {}),
                )
                .await
        });
    }
    for _ in 0..16 {
        let capacity = tokio::time::timeout(Duration::from_secs(5), reads.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(capacity <= 64 * 1024);
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(100), reads.recv())
            .await
            .is_err()
    );
    uploads.abort_all();
    while uploads.join_next().await.is_some() {}
    server.abort();
}

#[tokio::test]
async fn streaming_body_is_length_bounded_and_reports_incremental_progress() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let length = 256 * 1024;
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let header = read_head(&mut socket).await;
        assert!(
            String::from_utf8(header)
                .unwrap()
                .to_ascii_lowercase()
                .contains(&format!("content-length: {length}"))
        );
        let mut data = vec![0; length];
        socket.read_exact(&mut data).await.unwrap();
        assert!(data.iter().all(|byte| *byte == 7));
        socket
            .write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
    });
    let backend = WebDavBackend {
        upload_client: Some(test_client()),
        idle_timeout: Duration::from_secs(5),
        ..backend_at(address)
    };
    let progress = Arc::new(std::sync::Mutex::new(Vec::new()));
    let observed = progress.clone();
    // Extra data models a growing source: only the announced length is read.
    let mut reader = std::io::Cursor::new(vec![7; length + 123]);
    backend
        .send_upload(
            "/file",
            &mut reader,
            Some(length as u64),
            Arc::new(move |info| {
                if let ProgressInfo::Progress { bytes, .. } = info {
                    observed.lock().unwrap().push(bytes);
                }
            }),
        )
        .await
        .unwrap();
    server.await.unwrap();
    assert_eq!(reader.position(), length as u64);
    let progress = progress.lock().unwrap();
    assert!(progress.len() >= 4);
    assert_eq!(progress.last(), Some(&(length as u64)));
}

#[tokio::test]
async fn stalled_get_body_and_put_response_return_typed_timeouts() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    for method in ["GET", "PUT"] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            let n = socket.read(&mut request).await.unwrap();
            assert!(n > 0);
            if method == "GET" {
                socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nx")
                    .await
                    .unwrap();
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        });
        let mut backend = WebDavBackend {
            client: Some(
                Client::builder()
                    .read_timeout(Duration::from_millis(40))
                    .build()
                    .unwrap(),
            ),
            upload_client: Some(test_client()),
            idle_timeout: Duration::from_millis(40),
            base_url: format!("http://{address}"),
            connected: true,
            ..Default::default()
        };
        let result = if method == "GET" {
            backend
                .download_to_writer("/file", &mut tokio::io::sink())
                .await
        } else {
            backend
                .send_upload(
                    "/file",
                    &mut std::io::Cursor::new(b"bytes"),
                    Some(5),
                    Arc::new(|_| {}),
                )
                .await
                .map(|_| ())
        };
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&result.unwrap_err()).code,
            ErrorCode::TimedOut
        );
        server.abort();
    }
}

#[tokio::test]
async fn failed_propfind_never_attempts_empty_put() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    for status in [403, 500] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let puts = Arc::new(AtomicUsize::new(0));
        let requests = puts.clone();
        let server = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0; 4096];
                let n = socket.read(&mut request).await.unwrap();
                if request[..n].starts_with(b"PUT ") {
                    requests.fetch_add(1, Ordering::SeqCst);
                }
                socket.write_all(format!("HTTP/1.1 {status} Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
            }
        });
        let mut backend = backend_at(address);
        assert!(backend.create_file("/existing").await.is_err());
        assert_eq!(puts.load(Ordering::SeqCst), 0);
        server.abort();
    }
}

#[tokio::test]
async fn a_file_arriving_before_the_empty_put_is_reported_as_existing() {
    use tokio::io::AsyncWriteExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let mut put = String::new();
        // The PROPFIND finds nothing; by the PUT another client has created the file.
        for status in ["404 Not Found", "412 Precondition Failed"] {
            let (mut socket, _) = listener.accept().await.unwrap();
            put = read_request(&mut socket).await.to_ascii_lowercase();
            socket
                .write_all(
                    format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .as_bytes(),
                )
                .await
                .unwrap();
        }
        put
    });
    let mut backend = WebDavBackend {
        idle_timeout: Duration::from_secs(60),
        ..backend_at(address)
    };
    let error = backend.create_file("/new.txt").await.unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&error).code,
        ErrorCode::AlreadyExists
    );
    let put = server.await.unwrap();
    assert!(
        put.starts_with("put ") && put.contains("if-none-match: *"),
        "{put}"
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proxy(
        host: &str,
        user: Option<&str>,
        password: Option<&str>,
    ) -> crate::protocol::transport::ProxyConfig {
        crate::protocol::transport::ProxyConfig::new(
            Some("http"),
            host,
            8080,
            user,
            password.map(Into::into),
        )
        .unwrap()
    }

    #[test]
    fn proxy_url_brackets_ipv6_and_encodes_credentials() {
        for (host, expected) in [
            ("10.0.0.1", "http://10.0.0.1:8080/"),
            ("proxy.example", "http://proxy.example:8080/"),
            ("::1", "http://[::1]:8080/"),
            ("[::1]", "http://[::1]:8080/"),
            (" [2001:db8::1] ", "http://[2001:db8::1]:8080/"),
        ] {
            let url = WebDavBackend::proxy_url(&proxy(host, None, None)).unwrap();
            assert_eq!(url.as_str(), expected, "{host}");
        }

        let user = r"dom\al:ice@x";
        let password = "p@ss:w/rd#?%20 \u{e9}";
        let url = WebDavBackend::proxy_url(&proxy("::1", Some(user), Some(password))).unwrap();
        assert_eq!(url.host_str(), Some("[::1]"));
        assert_eq!(url.port(), Some(8080));
        let decode = |raw: &str| {
            percent_encoding::percent_decode_str(raw)
                .decode_utf8()
                .unwrap()
                .into_owned()
        };
        assert_eq!(decode(url.username()), user);
        assert_eq!(decode(url.password().unwrap()), password);
        assert!(WebDavBackend::build_proxy(&proxy("::1", Some(user), Some(password))).is_ok());

        // A password without a user name is not sent, as before.
        let url = WebDavBackend::proxy_url(&proxy("proxy.example", None, Some("secret"))).unwrap();
        assert_eq!(url.password(), None);

        // SOCKS4 maps to socks4a:// (proxy-side DNS) and keeps credentials out of the URL.
        let socks4 = crate::protocol::transport::ProxyConfig::new(
            Some("socks4"),
            "::1",
            1080,
            Some("alice"),
            Some("secret".into()),
        )
        .unwrap();
        let socks4_url = WebDavBackend::proxy_url(&socks4).unwrap();
        assert_eq!(socks4_url.as_str(), "socks4a://[::1]:1080");
        assert!(WebDavBackend::build_proxy(&socks4).is_ok());
    }

    #[tokio::test]
    async fn webdav_connects_directly_through_socks4a_proxy() {
        for (url, expected_len, expect_domain) in [
            (
                "http://dav.internal/dav",
                8 + 1 + "dav.internal".len() + 1,
                Some("dav.internal"),
            ),
            ("http://10.0.0.1:8080/dav", 9, None),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let proxy = tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut req = vec![0u8; expected_len];
                stream.read_exact(&mut req).await.unwrap();
                stream
                    .write_all(&[0, 0x5a, 0, 0, 0, 0, 0, 0])
                    .await
                    .unwrap();
                let http_req = read_request(&mut stream).await;
                stream.write_all(COLLECTION_REPLY.as_bytes()).await.unwrap();
                (req, http_req)
            });

            let config = webdav_config(
                url,
                serde_json::json!({
                    "proxyEnabled": true,
                    "proxyType": "socks4",
                    "proxyHost": "127.0.0.1",
                    "proxyPort": port,
                    "proxyUsername": "alice",
                    "proxyPassword": "secret",
                }),
            );
            let mut backend = WebDavBackend::new();
            backend.connect(&config).await.unwrap();
            assert!(backend.is_connected());
            backend.disconnect().await.unwrap();

            let (req, http_req) = proxy.await.unwrap();
            assert_eq!(&req[..2], &[4, 1], "{url}: {req:?}");
            assert_eq!(
                req[8], 0,
                "expected single NUL terminating empty USERID: {req:?}"
            );
            if let Some(domain) = expect_domain {
                assert_eq!(&req[2..4], &80u16.to_be_bytes());
                assert_eq!(&req[4..7], &[0, 0, 0]);
                assert_ne!(req[7], 0, "SOCKS4a sentinel requires non-zero last octet");
                let mut tail = domain.as_bytes().to_vec();
                tail.push(0);
                assert_eq!(&req[9..], tail.as_slice());
            } else {
                assert_eq!(&req[2..8], &[0x1f, 0x90, 10, 0, 0, 1]);
            }
            assert!(
                http_req.starts_with("PROPFIND /dav/ "),
                "stray byte before HTTP request (hyper-util#307): {http_req:?}"
            );
        }
    }

    #[tokio::test]
    async fn webdav_socks4_rejection_and_ipv6_target_surface_as_proxy_failed() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let proxy = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut req = [0u8; 9];
                let _ = stream.read_exact(&mut req).await;
                let _ = stream.write_all(&[0, 0x5b, 0, 0, 0, 0, 0, 0]).await;
            }
        });

        for url in ["http://10.0.0.1/dav", "http://[::1]:8080/dav"] {
            let config = webdav_config(
                url,
                serde_json::json!({
                    "proxyEnabled": true,
                    "proxyType": "socks4",
                    "proxyHost": "127.0.0.1",
                    "proxyPort": port,
                }),
            );
            let error = WebDavBackend::new().connect(&config).await.unwrap_err();
            assert_eq!(
                crate::ipc::CommandError::from_anyhow(&error).code,
                ErrorCode::ProxyFailed,
                "{url}: {error:#}"
            );
        }
        proxy.abort();
    }

    /// A failure's `details` cross IPC to the renderer. A proxy password is
    /// in the URL reqwest is handed, and must not come back in the error that
    /// a refused or rejecting proxy produces.
    #[tokio::test]
    async fn a_failing_proxy_keeps_its_password_out_of_the_error() {
        use base64::Engine;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        const MARKER: &str = "proxy-secret-7f3a";
        let encoded = base64::engine::general_purpose::STANDARD.encode(format!("u:{MARKER}"));

        let refused = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let refused_port = refused.local_addr().unwrap().port();
        drop(refused);
        let rejecting = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let rejecting_port = rejecting.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = rejecting.accept().await.unwrap();
            let mut request = [0; 4096];
            let _ = socket.read(&mut request).await;
            let _ = socket
                .write_all(
                    b"HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n",
                )
                .await;
        });

        for port in [refused_port, rejecting_port] {
            let map = serde_json::json!({
                "protocol": "webdav",
                "webdavUrl": "https://webdav.invalid/dav/",
                "user": "user",
                "password": "server-password",
                "timeout": 5,
                "proxyEnabled": true,
                "proxyType": "http",
                "proxyHost": "127.0.0.1",
                "proxyPort": port,
                "proxyUsername": "u",
                "proxyPassword": MARKER,
            });
            let config =
                crate::protocol::config::ConnectionConfig::for_test(map.as_object().unwrap())
                    .unwrap();
            let error = WebDavBackend::new().connect(&config).await.unwrap_err();
            let error = crate::ipc::CommandError::from_anyhow(&error);
            // Both went out to the proxy: neither stopped at the configuration.
            assert_ne!(error.code, ErrorCode::InvalidInput, "{port}: {error:?}");
            let text = format!("{} {}", error.message, error.details.unwrap_or_default());
            assert!(!text.contains(MARKER), "{port}: {text}");
            assert!(!text.contains(&encoded), "{port}: {text}");
        }
        server.await.unwrap();
    }

    #[test]
    fn content_range_must_match_resume_offset_and_total() {
        assert!(validate_content_range(Some("bytes 5-9/10"), 5, Some(10)).is_ok());
        assert!(validate_content_range(Some("bytes 4-9/10"), 5, Some(10)).is_err());
        assert!(validate_content_range(Some("bytes 5-9/11"), 5, Some(10)).is_err());
        assert!(validate_content_range(None, 5, Some(10)).is_err());
        assert!(validate_content_range(Some("bytes 5-10/10"), 5, None).is_err());
    }

    #[test]
    fn resume_restarts_when_range_is_ignored_and_rejects_416() {
        assert_eq!(resumed_response_start(StatusCode::OK, 5).unwrap(), 0);
        assert_eq!(
            resumed_response_start(StatusCode::PARTIAL_CONTENT, 5).unwrap(),
            5
        );
        assert!(resumed_response_start(StatusCode::RANGE_NOT_SATISFIABLE, 5).is_err());
    }

    const SAMPLE_MULTISTATUS: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/dav/Folder/</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype><D:collection/></D:resourcetype>
        <D:getlastmodified>Sat, 15 Aug 2026 10:00:00 GMT</D:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/dav/Folder/Sub%20dir/</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype><D:collection/></D:resourcetype>
        <D:getlastmodified>Sat, 15 Aug 2026 09:00:00 GMT</D:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/dav/Folder/report.txt</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype/>
        <D:getcontentlength>1234</D:getcontentlength>
        <D:getlastmodified>Sat, 15 Aug 2026 08:30:00 GMT</D:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>"#;

    #[test]
    fn parses_multistatus_into_raw_entries() {
        let entries = parse_propfind(SAMPLE_MULTISTATUS).unwrap();
        assert_eq!(entries.len(), 3);

        assert_eq!(entries[0].href, "/dav/Folder/");
        assert!(entries[0].is_dir);

        assert_eq!(entries[1].href, "/dav/Folder/Sub%20dir/");
        assert!(entries[1].is_dir);

        assert_eq!(entries[2].href, "/dav/Folder/report.txt");
        assert!(!entries[2].is_dir);
        assert_eq!(entries[2].size, Some(1234));
        assert_eq!(
            entries[2]
                .last_modified
                .as_deref()
                .and_then(parse_http_date)
                .map(|d| d.to_string()),
            Some("2026-08-15T08:30:00Z".to_string())
        );
    }

    #[test]
    fn decode_href_percent_decodes_and_strips_host() {
        assert_eq!(
            decode_href("/dav/Folder/Sub%20dir/"),
            "/dav/Folder/Sub dir/"
        );
        assert_eq!(
            decode_href("https://example.com/dav/Folder/"),
            "/dav/Folder/"
        );
    }

    #[test]
    fn href_basename_takes_last_segment() {
        assert_eq!(href_basename("/dav/Folder/Sub dir/"), "Sub dir");
        assert_eq!(href_basename("/dav/Folder/report.txt"), "report.txt");
    }

    #[test]
    fn list_skips_self_entry_and_unsafe_names() {
        let self_path = "/dav/Folder";
        let malicious_href = "/dav/Folder/..";
        let decoded = decode_href(malicious_href);
        assert_ne!(decoded.trim_end_matches('/'), self_path);
        assert!(!is_safe_path_segment(&href_basename(&decoded)));

        let entries = parse_propfind(SAMPLE_MULTISTATUS).unwrap();
        let self_entry_decoded = decode_href(&entries[0].href);
        assert_eq!(self_entry_decoded.trim_end_matches('/'), self_path);

        for href in [
            "/dav/Folder/%2e%2e",
            "/dav/Folder/%2E",
            "/dav/Folder/%2e%2e%5cescape",
        ] {
            let name = href_basename(&decode_href(href));
            assert!(
                !is_safe_path_segment(&name),
                "unsafe WebDAV href accepted: {href} -> {name}"
            );
        }
    }

    #[test]
    fn build_url_percent_encodes_segments() {
        let mut backend = WebDavBackend::new();
        backend.base_url = "https://example.com/dav".to_string();
        assert_eq!(
            backend.build_url("/Folder/Sub dir/report.txt"),
            "https://example.com/dav/Folder/Sub%20dir/report.txt"
        );
        assert_eq!(backend.build_url("/"), "https://example.com/dav/");
    }
}

#[cfg(test)]
mod local_integration_tests {
    use super::*;
    use serde_json::json;
    use std::collections::{HashMap, HashSet};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[derive(Default)]
    struct DavState {
        directories: HashSet<String>,
        files: HashMap<String, Vec<u8>>,
        /// A MOVE onto an existing file is refused even under `Overwrite: T`.
        refuses_overwrite: bool,
    }

    fn propfind_body(state: &DavState, path: &str, depth: u8) -> Option<String> {
        let is_directory = state.directories.contains(path);
        let file = state.files.get(path);
        if !is_directory && file.is_none() {
            return None;
        }
        let mut resources = Vec::new();
        if is_directory {
            resources.push(format!(
                "<D:response><D:href>{path}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
            ));
            if depth == 1 {
                let prefix = format!("{path}/");
                for directory in state.directories.iter().filter(|candidate| {
                    candidate.starts_with(&prefix) && !candidate[prefix.len()..].contains('/')
                }) {
                    resources.push(format!(
                        "<D:response><D:href>{directory}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
                    ));
                }
                for (file_path, contents) in state.files.iter().filter(|(candidate, _)| {
                    candidate.starts_with(&prefix) && !candidate[prefix.len()..].contains('/')
                }) {
                    resources.push(format!(
                        "<D:response><D:href>{file_path}</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>{}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>",
                        contents.len()
                    ));
                }
            }
        } else if let Some(contents) = file {
            resources.push(format!(
                "<D:response><D:href>{path}</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>{}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>",
                contents.len()
            ));
        }
        Some(format!(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?><D:multistatus xmlns:D=\"DAV:\">{}</D:multistatus>",
            resources.join("")
        ))
    }

    /// One whole request from a test client: its header and its body, or
    /// `None` once the client has gone.
    async fn read_whole_request(socket: &mut tokio::net::TcpStream) -> Option<(String, Vec<u8>)> {
        let mut request = Vec::new();
        let mut chunk = [0_u8; 4096];
        let header_end = loop {
            let read = socket
                .read(&mut chunk)
                .await
                .ok()
                .filter(|read| *read > 0)?;
            request.extend_from_slice(&chunk[..read]);
            if let Some(index) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                break index + 4;
            }
        };
        let headers = String::from_utf8_lossy(&request[..header_end]).into_owned();
        let content_length = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        while request.len() < header_end + content_length {
            let read = socket
                .read(&mut chunk)
                .await
                .ok()
                .filter(|read| *read > 0)?;
            request.extend_from_slice(&chunk[..read]);
        }
        let body = request[header_end..header_end + content_length].to_vec();
        Some((headers, body))
    }

    async fn spawn_stateful_webdav_server() -> (String, tokio::task::JoinHandle<()>) {
        spawn_stateful_webdav_server_with(false).await
    }

    async fn spawn_stateful_webdav_server_with(
        refuses_overwrite: bool,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let state = Arc::new(Mutex::new(DavState {
            directories: HashSet::from(["/dav".to_string()]),
            files: HashMap::new(),
            refuses_overwrite,
        }));
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let state = state.clone();
                tokio::spawn(async move {
                    let Some((headers, body)) = read_whole_request(&mut socket).await else {
                        return;
                    };
                    let mut request_parts = headers
                        .lines()
                        .next()
                        .unwrap_or_default()
                        .split_whitespace();
                    let method = request_parts.next().unwrap_or_default();
                    let path = request_parts
                        .next()
                        .unwrap_or_default()
                        .trim_end_matches('/');
                    let header = |wanted: &str| {
                        headers.lines().find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case(wanted)
                                .then(|| value.trim().to_string())
                        })
                    };
                    let body = &body[..];
                    let slow_response = method == "GET" && path.ends_with("/slow.bin");

                    let (status, extra_headers, response_body) = {
                        let mut state = state.lock().unwrap();
                        match method {
                            "PROPFIND" => {
                                let depth =
                                    header("depth").and_then(|v| v.parse().ok()).unwrap_or(0);
                                match propfind_body(&state, path, depth) {
                                    Some(xml) => (
                                        "207 Multi-Status",
                                        "Content-Type: application/xml\r\n".to_string(),
                                        xml.into_bytes(),
                                    ),
                                    None => ("404 Not Found", String::new(), Vec::new()),
                                }
                            }
                            "MKCOL" => {
                                state.directories.insert(path.to_string());
                                ("201 Created", String::new(), Vec::new())
                            }
                            "PUT" => {
                                state.files.insert(path.to_string(), body.to_vec());
                                ("201 Created", String::new(), Vec::new())
                            }
                            "GET" => match state.files.get(path) {
                                Some(contents) => {
                                    let start = header("range")
                                        .and_then(|value| {
                                            value.strip_prefix("bytes=").map(str::to_string)
                                        })
                                        .and_then(|value| {
                                            value.trim_end_matches('-').parse::<usize>().ok()
                                        })
                                        .unwrap_or(0);
                                    if start > 0 {
                                        let end = contents.len() - 1;
                                        (
                                            "206 Partial Content",
                                            format!(
                                                "Content-Range: bytes {start}-{end}/{}\r\n",
                                                contents.len()
                                            ),
                                            contents[start..].to_vec(),
                                        )
                                    } else {
                                        ("200 OK", String::new(), contents.clone())
                                    }
                                }
                                None => ("404 Not Found", String::new(), Vec::new()),
                            },
                            "MOVE"
                                if header("destination")
                                    .and_then(|value| reqwest::Url::parse(&value).ok())
                                    .is_some_and(|url| {
                                        state.files.contains_key(url.path().trim_end_matches('/'))
                                    })
                                    && (state.refuses_overwrite
                                        || header("overwrite").as_deref() == Some("F")) =>
                            {
                                ("412 Precondition Failed", String::new(), Vec::new())
                            }
                            "MOVE" => {
                                let destination = header("destination")
                                    .and_then(|value| reqwest::Url::parse(&value).ok())
                                    .map(|url| url.path().trim_end_matches('/').to_string());
                                match (state.files.remove(path), destination) {
                                    (Some(contents), Some(destination)) => {
                                        state.files.insert(destination, contents);
                                        ("201 Created", String::new(), Vec::new())
                                    }
                                    _ => ("404 Not Found", String::new(), Vec::new()),
                                }
                            }
                            "DELETE" => {
                                state.files.remove(path);
                                state.directories.remove(path);
                                let prefix = format!("{path}/");
                                state
                                    .files
                                    .retain(|candidate, _| !candidate.starts_with(&prefix));
                                state
                                    .directories
                                    .retain(|candidate| !candidate.starts_with(&prefix));
                                ("204 No Content", String::new(), Vec::new())
                            }
                            _ => ("405 Method Not Allowed", String::new(), Vec::new()),
                        }
                    };
                    // Saved again, longer, once its bytes are on their way.
                    if method == "GET"
                        && path.ends_with("/grows.bin")
                        && let Some(contents) = state.lock().unwrap().files.get_mut(path)
                    {
                        contents.push(b'!');
                    }
                    let response = format!(
                        "HTTP/1.1 {status}\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
                        response_body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                    if slow_response {
                        for chunk in response_body.chunks(1024) {
                            if socket.write_all(chunk).await.is_err() {
                                return;
                            }
                            tokio::time::sleep(Duration::from_millis(15)).await;
                        }
                    } else {
                        let _ = socket.write_all(&response_body).await;
                    }
                });
            }
        });
        (format!("http://{address}/dav"), handle)
    }

    async fn spawn_webdav_server() -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let Some((headers, _)) = read_whole_request(&mut socket).await else {
                        return;
                    };
                    let request_line = headers.lines().next().unwrap_or_default();
                    if !request_line.starts_with("PROPFIND /dav/") {
                        let _ = socket
                            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                            .await;
                        return;
                    }
                    let body = r#"<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response><D:href>/dav/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
  <D:response><D:href>/dav/hello.txt</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>5</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
</D:multistatus>"#;
                    let response = format!(
                        "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        (format!("http://{address}/dav"), handle)
    }

    #[tokio::test]
    async fn local_server_supports_connect_list_disconnect_and_reconnect() {
        let (url, server) = spawn_webdav_server().await;
        let config =
            json!({ "protocol": "webdav", "webdavUrl": url, "user": "local", "password": "test" })
                .as_object()
                .unwrap()
                .clone();
        let config = crate::protocol::config::ConnectionConfig::for_test(&config).unwrap();
        let mut backend = WebDavBackend::new();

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
    async fn local_server_round_trips_file_operations_and_resumed_download() {
        let (url, server) = spawn_stateful_webdav_server().await;
        let config = json!({ "protocol": "webdav", "webdavUrl": url })
            .as_object()
            .unwrap()
            .clone();
        let config = crate::protocol::config::ConnectionConfig::for_test(&config).unwrap();
        let mut backend = WebDavBackend::new();
        let temp_dir =
            std::env::temp_dir().join(format!("ftpeach-webdav-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir(&temp_dir).await.unwrap();
        let source = temp_dir.join("source.txt");
        let downloaded = temp_dir.join("downloaded.txt");
        let resumed = temp_dir.join("resumed.txt");
        let contents = b"hello from the local WebDAV integration server";
        tokio::fs::write(&source, contents).await.unwrap();
        let progress: ProgressSink = Arc::new(|_| {});

        backend.connect(&config).await.unwrap();
        backend.mkdir("/work/nested").await.unwrap();
        backend
            .upload(&source, "/work/nested/file.txt", false, progress.clone())
            .await
            .unwrap();
        let entries = backend.list("/work/nested").await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "file.txt");
        assert_eq!(entries[0].size, contents.len() as u64);

        backend
            .download(
                "/work/nested/file.txt",
                &downloaded,
                false,
                progress.clone(),
            )
            .await
            .unwrap();
        assert_eq!(tokio::fs::read(&downloaded).await.unwrap(), contents);

        let partial = transfer_file::partial_path(&resumed);
        tokio::fs::write(&partial, &contents[..12]).await.unwrap();
        backend
            .download("/work/nested/file.txt", &resumed, true, progress.clone())
            .await
            .unwrap();
        assert_eq!(tokio::fs::read(&resumed).await.unwrap(), contents);

        backend
            .rename("/work/nested/file.txt", "/work/nested/renamed.txt")
            .await
            .unwrap();
        let entries = backend.list("/work/nested").await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "renamed.txt");
        backend.remove("/work", true).await.unwrap();
        assert!(backend.list("/work").await.is_err());
        backend.disconnect().await.unwrap();

        tokio::fs::remove_dir_all(&temp_dir).await.unwrap();
        server.abort();
    }

    /// This server gives no version, so the size alone shows the save made
    /// while the file was read; the local file stays as it was.
    #[tokio::test]
    async fn a_file_saved_on_the_server_during_the_download_is_not_put_in_place() {
        let (url, server) = spawn_stateful_webdav_server().await;
        let config = json!({ "protocol": "webdav", "webdavUrl": url })
            .as_object()
            .unwrap()
            .clone();
        let config = crate::protocol::config::ConnectionConfig::for_test(&config).unwrap();
        let mut backend = WebDavBackend::new();
        let root = std::env::temp_dir().join(format!("ftpeach-webdav-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir(&root).await.unwrap();
        let source = root.join("source");
        tokio::fs::write(&source, b"first version").await.unwrap();
        let target = root.join("target");
        tokio::fs::write(&target, b"original").await.unwrap();
        backend.connect(&config).await.unwrap();
        backend
            .upload(&source, "/grows.bin", false, Arc::new(|_| {}))
            .await
            .unwrap();
        // Allowed to replace it, so only the check keeps the old file.
        let error = crate::protocol::ALLOW_OVERWRITE
            .scope(
                true,
                backend.download("/grows.bin", &target, true, Arc::new(|_| {})),
            )
            .await
            .unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::RemoteChanged
        );
        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"original");
        // Nothing to resume from: the partial and its record are gone.
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2);
        backend.disconnect().await.unwrap();
        tokio::fs::remove_dir_all(&root).await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn a_server_refusing_to_overwrite_on_move_gets_the_old_file_set_aside() {
        let (url, server) = spawn_stateful_webdav_server_with(true).await;
        let config = json!({ "protocol": "webdav", "webdavUrl": url })
            .as_object()
            .unwrap()
            .clone();
        let config = crate::protocol::config::ConnectionConfig::for_test(&config).unwrap();
        let mut backend = WebDavBackend::new();
        let temp_dir =
            std::env::temp_dir().join(format!("ftpeach-webdav-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir(&temp_dir).await.unwrap();
        let (old, new) = (temp_dir.join("old.txt"), temp_dir.join("new.txt"));
        tokio::fs::write(&old, b"old").await.unwrap();
        tokio::fs::write(&new, b"new").await.unwrap();
        let progress: ProgressSink = Arc::new(|_| {});

        backend.connect(&config).await.unwrap();
        backend.mkdir("/work").await.unwrap();
        backend
            .upload(&old, "/work/taken.txt", false, progress.clone())
            .await
            .unwrap();
        backend
            .upload(&new, "/work/staged.part", false, progress.clone())
            .await
            .unwrap();
        backend
            .rename("/work/staged.part", "/work/taken.txt")
            .await
            .unwrap();
        let names: Vec<String> = backend
            .list("/work")
            .await
            .unwrap()
            .into_iter()
            .map(|entry| entry.name)
            .collect();
        assert_eq!(names, ["taken.txt"]);
        let mut replaced = Vec::new();
        backend
            .download_to_writer("/work/taken.txt", &mut replaced)
            .await
            .unwrap();
        assert_eq!(replaced, b"new");

        backend
            .upload(&new, "/work/staged.part", false, progress)
            .await
            .unwrap();
        let error = backend
            .rename_no_replace("/work/staged.part", "/work/taken.txt")
            .await
            .unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            ErrorCode::AlreadyExists
        );
        backend.disconnect().await.unwrap();
        tokio::fs::remove_dir_all(&temp_dir).await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn local_server_download_can_be_cancelled_without_committing_partial_file() {
        use crate::transfer::transfer_pool::{BackendFactory, PoolSize, TaskFn, TransferPool};

        let (url, server) = spawn_stateful_webdav_server().await;
        let config = json!({ "protocol": "webdav", "webdavUrl": url })
            .as_object()
            .unwrap()
            .clone();
        let config = crate::protocol::config::ConnectionConfig::for_test(&config).unwrap();
        let temp_dir =
            std::env::temp_dir().join(format!("ftpeach-webdav-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir(&temp_dir).await.unwrap();
        let source = temp_dir.join("slow-source.bin");
        let destination = temp_dir.join("cancelled.bin");
        let contents = vec![b'x'; 128 * 1024];
        tokio::fs::write(&source, &contents).await.unwrap();

        let mut setup_backend = WebDavBackend::new();
        setup_backend.connect(&config).await.unwrap();
        setup_backend
            .upload(&source, "/slow.bin", false, Arc::new(|_| {}))
            .await
            .unwrap();
        setup_backend.disconnect().await.unwrap();

        let factory_config = config.clone();
        let factory: BackendFactory = Arc::new(move || {
            let config = factory_config.clone();
            Box::pin(async move {
                let mut backend = WebDavBackend::new();
                backend.connect(&config).await?;
                Ok(Box::new(backend) as crate::transfer::transfer_pool::BoxBackend)
            })
        });
        let pool = TransferPool::new(factory, PoolSize::Fixed(1));
        let first_progress = Arc::new(tokio::sync::Notify::new());
        let notified = Arc::new(AtomicBool::new(false));
        let progress: ProgressSink = {
            let first_progress = first_progress.clone();
            let notified = notified.clone();
            Arc::new(move |info| {
                if matches!(info, ProgressInfo::Progress { bytes, .. } if bytes > 0)
                    && !notified.swap(true, Ordering::SeqCst)
                {
                    first_progress.notify_one();
                }
            })
        };
        let task_destination = destination.clone();
        let task: TaskFn = Box::new(move |backend| {
            Box::pin(async move {
                backend
                    .download("/slow.bin", &task_destination, false, progress)
                    .await
            })
        });
        let run_pool = pool.clone();
        let run = tokio::spawn(async move { run_pool.run("cancel-download".into(), task).await });

        tokio::time::timeout(Duration::from_secs(2), first_progress.notified())
            .await
            .expect("slow download should report initial progress");
        pool.cancel("cancel-download");
        let error = run.await.unwrap().unwrap_err();
        assert!(format!("{error:#}").contains("Canceled by user"));
        assert!(tokio::fs::metadata(&destination).await.is_err());
        let partial = std::fs::read_dir(&temp_dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| p.extension().is_some_and(|e| e == "part"))
            .unwrap();
        let partial_size = tokio::fs::metadata(&partial).await.unwrap().len();
        assert!(partial_size > 0 && partial_size < contents.len() as u64);

        pool.destroy().await;
        tokio::fs::remove_dir_all(&temp_dir).await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn local_slow_server_obeys_connect_timeout() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 2048];
            let _ = socket.read(&mut request).await;
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            let _ = socket
                .write_all(
                    b"HTTP/1.1 207 Multi-Status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
        });
        let config = json!({
            "protocol": "webdav",
            "webdavUrl": format!("http://{address}/dav"),
            "timeout": 25
        })
        .as_object()
        .unwrap()
        .clone();
        let config = crate::protocol::config::ConnectionConfig::for_test(&config).unwrap();
        let mut backend = WebDavBackend::new();

        let error = backend.connect(&config).await.unwrap_err();
        assert!(format!("{error:#}").contains("timed out"));
        assert!(!backend.is_connected());
        server.abort();
    }

    #[tokio::test]
    async fn local_broken_server_surfaces_connection_error() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 2048];
            let _ = socket.read(&mut request).await;
            // Simulate a peer disappearing after receiving the request, before
            // it can return even an HTTP status line.
            drop(socket);
        });
        let config = json!({
            "protocol": "webdav",
            "webdavUrl": format!("http://{address}/dav"),
            "timeout": 1_000
        })
        .as_object()
        .unwrap()
        .clone();
        let config = crate::protocol::config::ConnectionConfig::for_test(&config).unwrap();
        let mut backend = WebDavBackend::new();

        let error = backend.connect(&config).await.unwrap_err();
        let message = format!("{error:#}");
        assert!(!message.is_empty());
        assert!(!message.contains("timed out"));
        assert!(!backend.is_connected());
        server.await.unwrap();
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;
    use serde_json::json;

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a real WebDAV server named by WEBDAV_URL, WEBDAV_USER and WEBDAV_PASS"]
    async fn connects_and_round_trips_a_file() {
        let (Ok(url), Ok(user), Ok(pass)) = (
            std::env::var("WEBDAV_URL"),
            std::env::var("WEBDAV_USER"),
            std::env::var("WEBDAV_PASS"),
        ) else {
            panic!("set WEBDAV_URL, WEBDAV_USER, WEBDAV_PASS to run this test");
        };

        let body = async {
            let mut backend = WebDavBackend::new();
            let config =
                json!({ "protocol": "webdav", "webdavUrl": url, "user": user, "password": pass })
                    .as_object()
                    .unwrap()
                    .clone();
            let config = crate::protocol::config::ConnectionConfig::for_test(&config).unwrap();

            backend
                .connect(&config)
                .await
                .expect("connect should succeed");
            assert!(backend.is_connected());

            let dir = format!("/ftpeach-rust-webdav-test-{}", uuid::Uuid::new_v4());
            backend.mkdir(&dir).await.expect("mkdir should succeed");

            let remote_file = format!("{dir}/hello.txt");
            backend
                .create_file(&remote_file)
                .await
                .expect("create_file should succeed");

            let local_src = std::env::temp_dir().join("ftpeach-webdav-live-test-src.txt");
            tokio::fs::write(&local_src, b"hello from the rust webdav backend\n")
                .await
                .unwrap();
            let progress: ProgressSink = Arc::new(|_info| {});
            backend
                .upload(&local_src, &remote_file, false, progress.clone())
                .await
                .expect("upload should succeed");

            let entries = backend.list(&dir).await.expect("list should succeed");
            assert!(
                entries
                    .iter()
                    .any(|e| e.name == "hello.txt" && !e.is_directory)
            );

            let local_dst = std::env::temp_dir().join("ftpeach-webdav-live-test-dst.txt");
            let _ = tokio::fs::remove_file(&local_dst).await;
            backend
                .download(&remote_file, &local_dst, false, progress)
                .await
                .expect("download should succeed");
            let downloaded = tokio::fs::read(&local_dst)
                .await
                .expect("downloaded file should exist");
            assert_eq!(downloaded, b"hello from the rust webdav backend\n");

            let renamed = format!("{dir}/renamed.txt");
            backend
                .rename(&remote_file, &renamed)
                .await
                .expect("rename should succeed");

            backend
                .remove(&dir, true)
                .await
                .expect("recursive remove should succeed");

            let _ = tokio::fs::remove_file(&local_src).await;
            let _ = tokio::fs::remove_file(&local_dst).await;

            backend
                .disconnect()
                .await
                .expect("disconnect should succeed");
            assert!(!backend.is_connected());
        };
        tokio::time::timeout(Duration::from_secs(60), body)
            .await
            .expect("live test timed out after 60s");
    }
}

#[test]
fn only_the_same_host_and_path_are_upgraded_to_https() {
    assert_eq!(
        https_upgrade("http://dav.example/dav", "https://dav.example/dav/").as_deref(),
        Some("https://dav.example/dav")
    );
    assert_eq!(
        https_upgrade(
            "http://dav.example:8080/dav/",
            "https://dav.example:8443/dav/"
        )
        .as_deref(),
        Some("https://dav.example:8443/dav")
    );
    for location in [
        "https://other.example/dav/",
        "https://dav.example/elsewhere/",
        "http://dav.example/dav/",
        "https://dav.example/dav/?session=1",
    ] {
        assert_eq!(
            https_upgrade("http://dav.example/dav", location),
            None,
            "{location}"
        );
    }
    assert_eq!(
        https_upgrade("https://dav.example/dav", "https://dav.example/dav/"),
        None
    );
}

#[test]
fn http_statuses_name_proxy_and_space_failures() {
    for (status, expected) in [
        (401, ErrorCode::PermissionDenied),
        (407, ErrorCode::ProxyFailed),
        (413, ErrorCode::ResourceLimit),
        (429, ErrorCode::ResourceLimit),
        (503, ErrorCode::ResourceLimit),
        (507, ErrorCode::StorageFull),
        (409, ErrorCode::ServerRefused),
        (500, ErrorCode::ServerRefused),
    ] {
        let error = response::status_error(status, "PUT");
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            expected,
            "{status}"
        );
    }
    let error = crate::ipc::CommandError::from_anyhow(&response::status_error(409, "MKCOL"));
    assert_eq!(error.message, "HTTP 409 Conflict");
}

async fn spawn_streaming_put_server(
    reply: Option<&str>,
    idle_timeout: Duration,
) -> (WebDavBackend, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let reply = reply.map(str::to_owned);
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_head(&mut socket).await;
        if let Some(reply) = reply {
            let _ = socket.write_all(reply.as_bytes()).await;
        }
        // Keep the socket open until the client closes so Windows loopback
        // does not send a TCP RST while unread body bytes sit in the buffer.
        let mut drain = [0u8; 4096];
        while let Ok(n) = socket.read(&mut drain).await {
            if n == 0 {
                break;
            }
        }
    });
    let backend = WebDavBackend {
        upload_client: Some(test_client()),
        idle_timeout,
        ..backend_at(address)
    };
    (backend, server)
}

#[tokio::test]
async fn early_http_rejection_on_large_streaming_put_preserves_http_status() {
    for (status_line, expected) in [
        ("413 Payload Too Large", ErrorCode::ResourceLimit),
        ("507 Insufficient Storage", ErrorCode::StorageFull),
        ("403 Forbidden", ErrorCode::PermissionDenied),
    ] {
        let reply =
            format!("HTTP/1.1 {status_line}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        let (backend, server) =
            spawn_streaming_put_server(Some(&reply), Duration::from_secs(10)).await;
        let payload = vec![b'a'; 256 * 1024];
        let mut cursor = std::io::Cursor::new(payload.as_slice());
        let error = tokio::time::timeout(
            Duration::from_secs(3),
            backend.send_upload(
                "/big",
                &mut cursor,
                Some(payload.len() as u64),
                Arc::new(|_| {}),
            ),
        )
        .await
        .expect("early rejection should not stall")
        .unwrap_err();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&error).code,
            expected,
            "status {status_line} was masked as {error:#}"
        );
        server.await.unwrap();
    }
}

#[tokio::test]
async fn local_source_error_during_streaming_put_surfaces_promptly() {
    let (backend, server) = spawn_streaming_put_server(None, Duration::from_secs(60)).await;
    let short_payload = vec![b'b'; 4096];
    let mut cursor = std::io::Cursor::new(short_payload.as_slice());
    let error = tokio::time::timeout(
        Duration::from_secs(3),
        backend.send_upload("/short", &mut cursor, Some(128 * 1024), Arc::new(|_| {})),
    )
    .await
    .expect("short local read should not wait for idle_timeout")
    .unwrap_err();
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&error).code,
        ErrorCode::IntegrityMismatch
    );
    server.abort();
}

#[tokio::test]
async fn fresh_download_uses_only_get_and_post_head_even_when_resume_is_true() {
    for resume in [false, true] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let recorded = seen.clone();
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let req = read_request(&mut socket).await;
                let method = req.split_whitespace().next().unwrap_or_default().to_owned();
                recorded.lock().unwrap().push(method.clone());
                let headers = "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nETag: \"v1\"\r\nLast-Modified: Wed, 21 Oct 2015 07:28:00 GMT\r\nDate: Wed, 21 Oct 2015 07:28:10 GMT\r\nConnection: close\r\n\r\n";
                if method == "GET" {
                    socket
                        .write_all(format!("{headers}hello").as_bytes())
                        .await
                        .unwrap();
                } else {
                    socket.write_all(headers.as_bytes()).await.unwrap();
                }
            }
        });
        let mut backend = backend_at(address);
        let root = std::env::temp_dir().join(format!("webdav-fresh-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let target = root.join("file.txt");
        backend
            .download("/file.txt", &target, resume, Arc::new(|_| {}))
            .await
            .unwrap();
        server.await.unwrap();
        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"hello");
        assert_eq!(
            seen.lock().unwrap().as_slice(),
            ["GET", "HEAD"],
            "fresh download (resume={resume}) must only issue GET + post-HEAD"
        );
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
}

#[tokio::test]
async fn fresh_download_with_same_second_date_and_last_modified_omits_resume_version() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let req = read_request(&mut socket).await;
        assert!(req.starts_with("GET "));
        // Date == Last-Modified (ADR 0005): stream 2 of 5 bytes then drop connection.
        socket
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nETag: \"same-sec\"\r\nLast-Modified: Wed, 21 Oct 2015 07:28:00 GMT\r\nDate: Wed, 21 Oct 2015 07:28:00 GMT\r\nConnection: close\r\n\r\nhi",
            )
            .await
            .unwrap();
    });
    let mut backend = backend_at(address);
    let root = std::env::temp_dir().join(format!("webdav-adr0005-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&root).await.unwrap();
    let target = root.join("file.txt");
    assert!(
        backend
            .download("/file.txt", &target, true, Arc::new(|_| {}))
            .await
            .is_err()
    );
    server.await.unwrap();
    // Sidecar was recorded with version = None per ADR 0005 so a later resume will start over.
    let sidecar_bytes = tokio::fs::read(root.join("file.txt.ftpeach-resume.json"))
        .await
        .unwrap();
    let json: serde_json::Value = serde_json::from_slice(&sidecar_bytes).unwrap();
    assert!(
        json["source"]["version"].is_null(),
        "expected null resume version for Date == Last-Modified, got {json}"
    );
    tokio::fs::remove_dir_all(root).await.unwrap();
}

#[tokio::test]
async fn source_identity_falls_back_to_propfind_when_head_omits_content_length() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        for method in ["HEAD", "PROPFIND"] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let req = read_request(&mut socket).await;
            assert!(req.starts_with(method), "expected {method}, got {req}");
            if method == "HEAD" {
                socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nETag: \"v9\"\r\nLast-Modified: Wed, 21 Oct 2015 07:28:00 GMT\r\nDate: Wed, 21 Oct 2015 07:28:10 GMT\r\nConnection: close\r\n\r\n",
                    )
                    .await
                    .unwrap();
            } else {
                let body = "<multistatus><response><href>/file</href><propstat><prop><getcontentlength>42</getcontentlength></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>";
                socket
                    .write_all(
                        format!(
                            "HTTP/1.1 207 Multi-Status\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
            }
        }
    });
    let mut backend = backend_at(address);
    let (identity, _) = backend.source_identity("/file").await;
    server.await.unwrap();
    assert_eq!(identity.size, Some(42));
    assert_eq!(identity.version.as_deref(), Some("\"v9\""));
}

#[tokio::test]
async fn shared_webdav_session_reuses_validated_clients_without_extra_propfind() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let propfind_count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = propfind_count.clone();
    let server = tokio::spawn(async move {
        for expected in ["PROPFIND", "GET", "HEAD"] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let req = read_request(&mut socket).await;
            assert!(req.starts_with(expected), "expected {expected}, got {req}");
            match expected {
                "PROPFIND" => {
                    count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let body = "<multistatus><response><href>/</href><propstat><prop><resourcetype><collection/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>";
                    socket
                        .write_all(
                            format!(
                                "HTTP/1.1 207 Multi-Status\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                body.len()
                            )
                            .as_bytes(),
                        )
                        .await
                        .unwrap();
                }
                "GET" => {
                    socket
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nok",
                        )
                        .await
                        .unwrap();
                }
                _ => {
                    socket
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n",
                        )
                        .await
                        .unwrap();
                }
            }
        }
    });

    let map = serde_json::json!({
        "protocol": "webdav",
        "webdavUrl": format!("http://{address}"),
        "user": "",
        "password": "",
        "allowCleartextAuth": true
    })
    .as_object()
    .unwrap()
    .clone();
    let cfg = crate::protocol::config::ConnectionConfig::for_test(&map).unwrap();
    let mut browse = WebDavBackend::new();
    browse.connect(&cfg).await.unwrap();
    let shared = browse
        .shared_session()
        .expect("connected session must export shared clients");
    let mut worker = WebDavBackend::from_shared(shared);
    assert!(worker.is_connected());

    let root = std::env::temp_dir().join(format!("webdav-shared-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&root).await.unwrap();
    let target = root.join("ok.txt");
    worker
        .download("/ok.txt", &target, false, Arc::new(|_| {}))
        .await
        .unwrap();
    server.await.unwrap();
    assert_eq!(tokio::fs::read(&target).await.unwrap(), b"ok");
    assert_eq!(
        propfind_count.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "worker must reuse validated clients without another PROPFIND /"
    );
    tokio::fs::remove_dir_all(root).await.unwrap();
}

fn multistatus_http(xml: &str) -> String {
    format!(
        "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        xml.len(),
        xml
    )
}

#[tokio::test]
async fn propfind_depth_1_skips_403_404_child_and_supports_cdata() {
    use tokio::io::AsyncWriteExt;
    let body = r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/</d:href>
    <d:propstat>
      <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/forbidden.txt</d:href>
    <d:status>HTTP/1.1 403 Forbidden</d:status>
  </d:response>
  <d:response>
    <d:href>/dav/gone.txt</d:href>
    <d:status>HTTP/1.1 404 Not Found</d:status>
  </d:response>
  <d:response>
    <d:href><![CDATA[/dav/ok.txt]]></d:href>
    <d:propstat>
      <d:prop><d:getcontentlength><![CDATA[123]]></d:getcontentlength></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>"#;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let _ = read_request(&mut socket).await;
        socket
            .write_all(multistatus_http(body).as_bytes())
            .await
            .unwrap();
    });

    let mut backend = WebDavBackend {
        base_url: format!("http://{address}/dav"),
        ..backend_at(address)
    };
    let entries = backend.list("/").await.unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "ok.txt");
    assert_eq!(entries[0].size, 123);
    server.await.unwrap();
}

fn cleartext_webdav_config(url: String) -> crate::protocol::config::ConnectionConfig {
    let map = serde_json::json!({
        "protocol": "webdav",
        "webdavUrl": url,
        "user": "",
        "password": "",
        "allowCleartextAuth": true
    })
    .as_object()
    .unwrap()
    .clone();
    crate::protocol::config::ConnectionConfig::for_test(&map).unwrap()
}

#[tokio::test]
async fn connect_updates_base_url_on_same_origin_301_and_308_redirect() {
    use tokio::io::AsyncWriteExt;
    for status in ["301 Moved Permanently", "308 Permanent Redirect"] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let head = read_request(&mut socket).await;
                let first_line = head.lines().next().unwrap_or("");
                if first_line.starts_with("PROPFIND /webdav/") {
                    let reply = format!(
                        "HTTP/1.1 {status}\r\nLocation: /remote.php/webdav/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    socket.write_all(reply.as_bytes()).await.unwrap();
                } else if first_line.starts_with("PROPFIND /remote.php/webdav/") {
                    let xml = "<d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>/remote.php/webdav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/remote.php/webdav/hello.txt</d:href><d:propstat><d:prop><d:getcontentlength>5</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>";
                    socket
                        .write_all(multistatus_http(xml).as_bytes())
                        .await
                        .unwrap();
                } else {
                    panic!("unexpected request for {status}: {first_line}");
                }
            }
        });

        let cfg = cleartext_webdav_config(format!("http://{address}/webdav"));
        let mut backend = WebDavBackend::new();
        backend.connect(&cfg).await.unwrap();
        assert_eq!(
            backend.base_url,
            format!("http://{address}/remote.php/webdav"),
            "base_url must follow same-origin {status}"
        );
        let entries = backend.list("/").await.unwrap();
        assert_eq!(entries.len(), 1, "listing after {status} must not be empty");
        assert_eq!(entries[0].name, "hello.txt");
        server.abort();
    }
}

#[tokio::test]
async fn connect_rejects_303_see_other_redirect() {
    use tokio::io::AsyncWriteExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let replies: &[&[u8]] = &[
            b"HTTP/1.1 303 See Other\r\nLocation: /other/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        ];
        for (i, reply) in replies.iter().enumerate() {
            let Ok(Ok((mut socket, _))) =
                tokio::time::timeout(Duration::from_millis(500), listener.accept()).await
            else {
                break;
            };
            let head = read_request(&mut socket).await;
            if i == 0 {
                assert!(head.starts_with("PROPFIND /webdav/"));
            }
            let _ = socket.write_all(reply).await;
        }
    });

    let cfg = cleartext_webdav_config(format!("http://{address}/webdav"));
    let mut backend = WebDavBackend::new();
    let err = backend
        .connect(&cfg)
        .await
        .expect_err("303 See Other must not be followed for WebDAV");
    assert_eq!(
        crate::ipc::CommandError::from_anyhow(&err).code,
        ErrorCode::WebdavRedirect
    );
    server.abort();
}

#[tokio::test]
async fn webdav_download_preserves_last_modified_and_modified_time_falls_back_to_propfind() {
    use tokio::io::AsyncWriteExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let mut req_num = 0usize;
        while let Ok((mut socket, _)) = listener.accept().await {
            let head = read_request(&mut socket).await;
            req_num += 1;
            let reply: String = match req_num {
                // 1: fresh GET for download (carries Last-Modified)
                1 => {
                    assert!(head.starts_with("GET /file"));
                    concat!(
                        "HTTP/1.1 200 OK\r\n",
                        "Content-Length: 5\r\n",
                        "Date: Fri, 15 Mar 2024 12:00:00 GMT\r\n",
                        "Last-Modified: Fri, 15 Mar 2024 10:20:30 GMT\r\n",
                        "Connection: close\r\n\r\n",
                        "hello",
                    )
                    .into()
                }
                // 2: post-GET unless_changed HEAD
                2 => {
                    assert!(head.starts_with("HEAD /file"));
                    concat!(
                        "HTTP/1.1 200 OK\r\n",
                        "Content-Length: 5\r\n",
                        "Date: Fri, 15 Mar 2024 12:00:00 GMT\r\n",
                        "Last-Modified: Fri, 15 Mar 2024 10:20:30 GMT\r\n",
                        "Connection: close\r\n\r\n",
                    )
                    .into()
                }
                // 3: modified_time HEAD returns 405 -> falls back to PROPFIND
                3 => {
                    assert!(head.starts_with("HEAD /file"));
                    "HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .into()
                }
                4 => {
                    assert!(head.starts_with("PROPFIND /file"));
                    let xml = concat!(
                        r#"<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response>"#,
                        "<D:href>/file</D:href><D:propstat><D:prop>",
                        "<D:getcontentlength>5</D:getcontentlength>",
                        "<D:getlastmodified>Fri, 15 Mar 2024 10:20:30 GMT</D:getlastmodified>",
                        "</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>",
                        "</D:response></D:multistatus>",
                    );
                    format!(
                        "HTTP/1.1 207 Multi-Status\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}",
                        xml.len()
                    )
                }
                _ => break,
            };
            let _ = socket.write_all(reply.as_bytes()).await;
        }
    });

    let expected: jiff::Timestamp = "2024-03-15T10:20:30Z".parse().unwrap();
    let mut backend = backend_at(address);
    let root = std::env::temp_dir().join(format!("ftpeach-dav-mtime-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let dest = root.join("file.txt");
    crate::protocol::PRESERVE_TIMESTAMPS_OVERRIDE
        .scope(
            true,
            backend.download("/file", &dest, false, std::sync::Arc::new(|_| {})),
        )
        .await
        .unwrap();
    let actual =
        jiff::Timestamp::try_from(std::fs::metadata(&dest).unwrap().modified().unwrap()).unwrap();
    assert!((actual.as_second() - expected.as_second()).abs() <= 1);
    assert_eq!(backend.modified_time("/file").await, Some(expected));
    std::fs::remove_dir_all(root).unwrap();
    server.abort();
}
