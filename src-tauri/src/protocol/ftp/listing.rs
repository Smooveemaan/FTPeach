//! Folder listings: MLSD or LIST, parsed, with links told apart from folders
//! so a walk cannot leave the tree it was started on.
use super::*;

fn is_resource_limit(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        matches!(
            cause.downcast_ref::<crate::ipc::CommandError>(),
            Some(command_error) if command_error.code == ErrorCode::ResourceLimit
        )
    })
}

/// Whether an aborted listing left the control channel synchronized with a
/// complete completion/abort reply (`226`/`250`/`426`/`450`/`451`).
fn listing_abort_settled(
    settled: Result<suppaftp::FtpResult<()>, tokio::time::error::Elapsed>,
) -> bool {
    match settled {
        Ok(Ok(())) => true,
        Ok(Err(suppaftp::FtpError::UnexpectedResponse(response))) => matches!(
            response.status,
            Status::TransferAborted | Status::RequestFileActionIgnored | Status::ActionAborted
        ),
        _ => false,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ListMode {
    Browse,
    RecursiveTransfer,
    FolderStats,
}

impl FtpBackend {
    /// Runs a listing `command` — LIST or MLSD — for `path`, answering with
    /// the lines the server sent and whether the control connection ended
    /// synchronized (reusable for further commands).
    pub(super) async fn list_raw(
        stream: &mut AsyncRustlsFtpStream,
        data: &DataChannel,
        command: &str,
        path: &str,
    ) -> (BackendResult<Vec<String>>, bool) {
        let timeout = data.command_timeout;
        let mut data_stream = match tokio::time::timeout(
            timeout,
            data.open(
                stream,
                format!("{command} {path}"),
                &[Status::AboutToSend, Status::AlreadyOpen],
            ),
        )
        .await
        .with_context(|| format!("FTP {command} command timed out"))
        .and_then(|res| res.with_context(|| format!("{command} command failed")))
        {
            Ok(stream) => stream,
            Err(error) => return (Err(error), false),
        };

        let raw = match read_list_data(data_stream.stream(), timeout).await {
            Ok(raw) => raw,
            Err(error) => {
                let synced = if is_resource_limit(&error) {
                    let _ = data_stream.socket().set_zero_linger();
                    listing_abort_settled(
                        tokio::time::timeout(GRACEFUL_IO_TIMEOUT, data_stream.settle(stream)).await,
                    )
                } else {
                    false
                };
                return (Err(error), synced);
            }
        };
        let encoding = data.encoding;

        if let Err(error) = tokio::time::timeout(timeout, data_stream.settle(stream))
            .await
            .with_context(|| format!("FTP {command} completion timed out"))
            .and_then(|res| res.with_context(|| format!("closing {command} data connection")))
        {
            return (Err(error), false);
        }

        let text = crate::protocol::ftp_charset::decode(encoding, &raw);
        let lines = text
            .split(['\r', '\n'])
            .filter(|line| !line.is_empty())
            .map(str::to_string)
            .collect();
        (Ok(lines), true)
    }

    /// Whether `folder` can be entered, the working directory put back after.
    /// `None` when that could not be found out.
    pub(super) async fn folder_opens(&self, folder: &str) -> Option<bool> {
        let folder = folder.to_owned();
        let timeout = self.command_timeout;
        self.with_stream(move |s| {
            Box::pin(async move {
                tokio::time::timeout(timeout, async {
                    let original = s.pwd().await.context("saving working directory")?;
                    let opens = s.cwd(&folder).await.is_ok();
                    s.cwd(&original)
                        .await
                        .context("restoring working directory")?;
                    Ok(opens)
                })
                .await
                .context("FTP CWD probe timed out")?
            })
        })
        .await
        .ok()
    }

    /// A folder's entries. In `RecursiveTransfer` mode links stay files and a
    /// linked folder is refused so the walk cannot leave its tree. In
    /// `FolderStats` mode links are omitted and tallied in `skipped_links`.
    pub(super) async fn list_entries(
        &mut self,
        path: &str,
        mode: ListMode,
    ) -> BackendResult<crate::protocol::StatsListing> {
        let resolve_links = mode == ListMode::Browse;
        let target = if path.is_empty() {
            "/".to_string()
        } else {
            path.to_string()
        };
        let already_verified =
            !resolve_links && self.shared.real_folders.lock().unwrap().remove(&target);
        if !resolve_links && !already_verified {
            self.refuse_linked_folder(&target, mode).await?;
        }
        let (mut entries, links) = match self.read_listing(&target).await {
            Ok(listing) => listing,
            Err(error) => return Err(self.explain_refusal(&target, error).await),
        };
        let basename = target
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap_or("");
        let suspicious = entries.is_empty() || (entries.len() == 1 && entries[0].name == basename);
        // Where a server lists what it could not open as nothing, or as the
        // name alone, entering the folder tells whether it is really there.
        if !self.mlsd
            && suspicious
            && target != "/"
            && self.folder_opens(&target).await == Some(false)
        {
            return Err(self
                .explain_refusal(
                    &target,
                    anyhow::Error::new(suppaftp::FtpError::UnexpectedResponse(
                        suppaftp::types::Response::new(
                            Status::FileUnavailable,
                            b"550 The folder cannot be opened".to_vec(),
                        ),
                    )),
                )
                .await);
        }
        let mut skipped_links = 0u64;
        if resolve_links && !links.is_empty() {
            let names = links
                .iter()
                .take(MAX_RESOLVED_LINKS)
                .map(|&index| entries[index].name.clone())
                .collect();
            let folders = self.linked_folders(&target, names).await;
            for (index, is_folder) in links.into_iter().zip(folders) {
                entries[index].is_directory = is_folder;
            }
        } else if mode == ListMode::FolderStats && !links.is_empty() {
            skipped_links = links.len() as u64;
            let link_set: std::collections::HashSet<usize> = links.into_iter().collect();
            let mut index = 0usize;
            entries.retain(|_| {
                let keep = !link_set.contains(&index);
                index += 1;
                keep
            });
        }
        if !resolve_links {
            // Each of these was listed as a folder, not a link, so the walk
            // entering it next needs no check of its own.
            let mut folders = self.shared.real_folders.lock().unwrap();
            if folders.len() > MAX_REAL_FOLDERS {
                folders.clear();
            }
            let parent = target.trim_end_matches('/');
            folders.extend(
                entries
                    .iter()
                    .filter(|entry| entry.is_directory)
                    .map(|entry| format!("{parent}/{}", entry.name)),
            );
        }
        self.logger.event(
            "receivedEntries",
            serde_json::json!({ "count": entries.len() }),
            LogKind::Response,
        );
        Ok(crate::protocol::StatsListing {
            entries,
            skipped_links,
        })
    }

    /// Fails when `target` is a link in its parent's listing. A parent that
    /// cannot be listed leaves nothing to check against.
    pub(super) async fn refuse_linked_folder(
        &mut self,
        target: &str,
        mode: ListMode,
    ) -> BackendResult<()> {
        let trimmed = target.trim_end_matches('/');
        let Some((parent, name)) = trimmed.rsplit_once('/') else {
            return Ok(());
        };
        if name.is_empty() {
            return Ok(());
        }
        let parent = if parent.is_empty() { "/" } else { parent };
        if let Ok((siblings, links)) = self.read_listing(parent).await
            && links.iter().any(|&index| siblings[index].name == name)
        {
            return Err(match mode {
                ListMode::FolderStats => crate::protocol::fail(
                    ErrorCode::LinkNotFollowed,
                    format!("Refusing to traverse an FTP symbolic link: {target}"),
                ),
                ListMode::RecursiveTransfer | ListMode::Browse => anyhow::anyhow!(
                    "Recursive operations cannot traverse an FTP symbolic link: {target}"
                ),
            });
        }
        Ok(())
    }

    /// The parsed listing of `target`, with the indexes of the entries that
    /// are links.
    pub(super) async fn read_listing(
        &mut self,
        target: &str,
    ) -> BackendResult<(Vec<EntryInfo>, Vec<usize>)> {
        let target = target.to_owned();
        let mut listing = self.fetch_listing(&target).await;
        // A server may announce MLST and still turn MLSD away; LIST answers.
        if self.mlsd && listing.as_ref().is_err_and(command_refused) {
            log::debug!("ftp: MLSD refused by server, falling back to LIST");
            self.mlsd = false;
            listing = self.fetch_listing(&target).await;
        }
        let raw_lines = match listing {
            Ok(lines) => lines,
            Err(err) => {
                self.logger.event(
                    "listFailed",
                    serde_json::json!({ "error": format!("{err:#}") }),
                    LogKind::Error,
                );
                return Err(err);
            }
        };
        if raw_lines.len() > crate::protocol::MAX_RAW_DIRECTORY_ENTRIES
            || raw_lines.iter().map(String::len).sum::<usize>()
                > crate::protocol::MAX_DIRECTORY_TEXT_BYTES
        {
            anyhow::bail!(crate::ipc::CommandError::new(
                crate::ipc::ErrorCode::ResourceLimit,
                "FTP directory listing exceeds the configured limit",
            ));
        }
        let now = Timestamp::now();
        let mut entries = Vec::with_capacity(raw_lines.len());
        let mut links = Vec::new();
        for line in raw_lines {
            let parsed = if self.mlsd {
                list_parse::parse_mlsd_line(&line)
            } else {
                list_parse::parse_line(&line, now)
            };
            let Some(raw) = parsed else {
                continue;
            };
            if !is_safe_path_segment(&raw.name) {
                self.logger.event(
                    "skippedUnsafeEntry",
                    serde_json::json!({ "name": raw.name }),
                    LogKind::Status,
                );
                continue;
            }
            if raw.is_symlink {
                links.push(entries.len());
            }
            entries.push(EntryInfo {
                name: raw.name,
                is_directory: raw.is_directory,
                size: raw.size,
                modified_at: raw.modified_at.map(|d| d.to_string()),
                modified_at_precision: raw.modified_at.map(|_| {
                    if self.mlsd {
                        crate::protocol::TimestampPrecision::Exact
                    } else {
                        crate::protocol::TimestampPrecision::Coarse
                    }
                }),
                permissions: raw.permissions,
                owner: raw.owner,
                group: raw.group,
            });
        }
        Ok((entries, links))
    }

    /// Which of the links in `folder` lead to a folder: LIST and MLSD only say
    /// that they are links. Entering one tells, and the working directory is
    /// put back afterwards. A link that cannot be entered counts as a file.
    pub(super) async fn linked_folders(&self, folder: &str, names: Vec<String>) -> Vec<bool> {
        let count = names.len();
        let folder = folder.trim_end_matches('/').to_owned();
        self.with_stream(move |s| {
            Box::pin(async move {
                let original = s.pwd().await.context("saving working directory")?;
                let mut folders = Vec::with_capacity(names.len());
                for name in names {
                    folders.push(s.cwd(format!("{folder}/{name}")).await.is_ok());
                }
                s.cwd(&original)
                    .await
                    .context("restoring working directory")?;
                Ok(folders)
            })
        })
        .await
        .unwrap_or_else(|_| vec![false; count])
    }

    /// The lines of `target`'s listing, by MLSD where the server offers it.
    pub(super) async fn fetch_listing(&self, target: &str) -> BackendResult<Vec<String>> {
        let command = if self.mlsd { "MLSD" } else { "LIST" };
        self.logger
            .emit(format!("{command} {target}"), LogKind::Command);
        let target = target.to_owned();
        let data = self.data_channel()?;
        self.with_stream_outcome(move |s| {
            Box::pin(async move { Self::list_raw(s, &data, command, &target).await })
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::SocketAddr;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{TcpListener, TcpStream};

    enum PendingData {
        Passive(TcpListener),
        Active(SocketAddr),
    }

    fn parse_port_command(line: &str) -> SocketAddr {
        let nums: Vec<u16> = line
            .strip_prefix("PORT ")
            .unwrap()
            .trim()
            .split(',')
            .map(|n| n.parse().unwrap())
            .collect();
        assert_eq!(nums.len(), 6);
        let ip =
            std::net::Ipv4Addr::new(nums[0] as u8, nums[1] as u8, nums[2] as u8, nums[3] as u8);
        SocketAddr::from((ip, (nums[4] << 8) | nums[5]))
    }

    async fn reply_common_ftp_command(
        cmd: &str,
        writer: &mut tokio::net::tcp::OwnedWriteHalf,
        pending_data: &mut Option<PendingData>,
    ) -> bool {
        match cmd {
            "USER" => {
                let _ = writer.write_all(b"331 Password\r\n").await;
            }
            "PASS" => {
                let _ = writer.write_all(b"230 Logged in\r\n").await;
            }
            "SYST" => {
                let _ = writer.write_all(b"215 UNIX Type: L8\r\n").await;
            }
            "FEAT" => {
                let _ = writer.write_all(b"211 End\r\n").await;
            }
            "TYPE" | "OPTS" | "NOOP" => {
                let _ = writer.write_all(b"200 OK\r\n").await;
            }
            "PWD" => {
                let _ = writer.write_all(b"257 \"/\" is current\r\n").await;
            }
            "PASV" => {
                let data_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let data_port = data_listener.local_addr().unwrap().port();
                *pending_data = Some(PendingData::Passive(data_listener));
                let reply = format!(
                    "227 Entering Passive Mode (127,0,0,1,{},{})\r\n",
                    data_port / 256,
                    data_port % 256
                );
                let _ = writer.write_all(reply.as_bytes()).await;
            }
            _ => return false,
        }
        true
    }

    async fn spawn_huge_list_server(
        abort_reply: Option<&'static [u8]>,
        stream_until_reset: bool,
    ) -> (
        u16,
        Arc<AtomicUsize>,
        Arc<AtomicBool>,
        tokio::task::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let connections = Arc::new(AtomicUsize::new(0));
        let write_aborted = Arc::new(AtomicBool::new(false));
        let count = connections.clone();
        let aborted = write_aborted.clone();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    return;
                };
                count.fetch_add(1, Ordering::SeqCst);
                let aborted = aborted.clone();
                tokio::spawn(async move {
                    let (reader, mut writer) = socket.into_split();
                    let mut lines = BufReader::new(reader).lines();
                    let _ = writer.write_all(b"220 ready\r\n").await;
                    let mut pending_data: Option<PendingData> = None;
                    while let Ok(Some(line)) = lines.next_line().await {
                        let cmd = line
                            .split_whitespace()
                            .next()
                            .unwrap_or_default()
                            .to_ascii_uppercase();
                        if reply_common_ftp_command(cmd.as_str(), &mut writer, &mut pending_data)
                            .await
                        {
                            continue;
                        }
                        match cmd.as_str() {
                            "PORT" => {
                                pending_data = Some(PendingData::Active(parse_port_command(&line)));
                                let _ = writer.write_all(b"200 PORT command successful\r\n").await;
                            }
                            "LIST" => {
                                let arg = line.split_whitespace().nth(1).unwrap_or("/");
                                let pending = pending_data.take().unwrap();
                                let mut data_stream = match pending {
                                    PendingData::Passive(data_listener) => {
                                        let _ = writer.write_all(b"150 Opening data\r\n").await;
                                        let Ok((stream, _)) = data_listener.accept().await else {
                                            return;
                                        };
                                        stream
                                    }
                                    PendingData::Active(addr) => {
                                        let _ = writer.write_all(b"150 Opening data\r\n").await;
                                        let Ok(stream) = TcpStream::connect(addr).await else {
                                            return;
                                        };
                                        stream
                                    }
                                };
                                if arg == "/huge" {
                                    let chunk =
                                        "-rw-r--r-- 1 u g 1 Nov 05 2018 f\r\n".repeat(1_000);
                                    if stream_until_reset {
                                        // Keep streaming past OS socket buffers until the client's
                                        // SO_LINGER(0) reset breaks the data socket.
                                        let streamed =
                                            tokio::time::timeout(Duration::from_secs(5), async {
                                                loop {
                                                    if data_stream
                                                        .write_all(chunk.as_bytes())
                                                        .await
                                                        .is_err()
                                                    {
                                                        aborted.store(true, Ordering::SeqCst);
                                                        break;
                                                    }
                                                }
                                            })
                                            .await;
                                        assert!(
                                            streamed.is_ok(),
                                            "client did not reset data socket in time"
                                        );
                                    } else {
                                        let needed = (crate::protocol::MAX_RAW_DIRECTORY_ENTRIES
                                            / 1_000)
                                            + 10;
                                        for _ in 0..needed {
                                            if data_stream
                                                .write_all(chunk.as_bytes())
                                                .await
                                                .is_err()
                                            {
                                                break;
                                            }
                                        }
                                    }
                                    drop(data_stream);
                                    match abort_reply {
                                        Some(reply) => {
                                            let _ = writer.write_all(reply).await;
                                        }
                                        None => return,
                                    }
                                } else {
                                    let _ = data_stream
                                        .write_all(b"-rw-r--r-- 1 u g 5 Nov 05 2018 report.txt\r\n")
                                        .await;
                                    drop(data_stream);
                                    let _ = writer.write_all(b"226 Transfer complete\r\n").await;
                                }
                            }
                            "QUIT" => {
                                let _ = writer.write_all(b"221 Bye\r\n").await;
                                return;
                            }
                            other => panic!("unexpected command: {other}"),
                        }
                    }
                });
            }
        });
        (port, connections, write_aborted, handle)
    }

    fn connect_config(port: u16, active_mode: bool) -> crate::protocol::config::ConnectionConfig {
        let map = serde_json::json!({
            "protocol": "ftp",
            "host": "127.0.0.1",
            "port": port,
            "user": "local",
            "password": "test",
            "activeMode": active_mode
        })
        .as_object()
        .unwrap()
        .clone();
        crate::protocol::config::ConnectionConfig::for_test(&map).unwrap()
    }

    #[tokio::test]
    async fn oversized_listing_keeps_browse_session_alive_when_settled() {
        for (active_mode, reply, stream_until_reset) in [
            (false, b"426 Transfer aborted\r\n".as_slice(), true),
            (false, b"450 Transfer aborted\r\n".as_slice(), true),
            (false, b"451 Local error\r\n".as_slice(), true),
            (false, b"226 Transfer complete\r\n".as_slice(), false),
            (true, b"426 Transfer aborted\r\n".as_slice(), true),
            (true, b"226 Transfer complete\r\n".as_slice(), false),
        ] {
            let (port, connections, write_aborted, server) =
                spawn_huge_list_server(Some(reply), stream_until_reset).await;
            let mut backend = FtpBackend::new();
            backend
                .connect(&connect_config(port, active_mode))
                .await
                .unwrap();

            let Err(err) = backend.list("/huge").await else {
                panic!("expected ResourceLimit");
            };
            assert_eq!(
                crate::ipc::CommandError::from_anyhow(&err).code,
                ErrorCode::ResourceLimit
            );
            if stream_until_reset {
                assert!(
                    write_aborted.load(Ordering::SeqCst),
                    "server stream should have been unblocked by client reset (active_mode={active_mode})"
                );
            }
            assert!(
                backend.is_connected(),
                "control connection should stay alive (active_mode={active_mode}) after {:?}",
                String::from_utf8_lossy(reply)
            );
            let pwd = backend
                .with_stream(|s| Box::pin(async move { Ok(s.pwd().await?) }))
                .await
                .unwrap();
            assert_eq!(pwd, "/");
            let entries = backend.list("/ok").await.unwrap();
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0].name, "report.txt");
            assert_eq!(connections.load(Ordering::SeqCst), 1);

            backend.disconnect().await.unwrap();
            server.abort();
        }
    }

    #[tokio::test]
    async fn oversized_listing_discards_session_when_control_channel_unsynced() {
        for reply in [
            Some(b"421 Service not available, closing control connection\r\n".as_slice()),
            None,
        ] {
            let (port, _connections, _write_aborted, server) =
                spawn_huge_list_server(reply, true).await;
            let mut backend = FtpBackend::new();
            backend.connect(&connect_config(port, false)).await.unwrap();

            let Err(err) = backend.list("/huge").await else {
                panic!("expected ResourceLimit");
            };
            assert_eq!(
                crate::ipc::CommandError::from_anyhow(&err).code,
                ErrorCode::ResourceLimit
            );
            assert!(
                !backend.is_connected(),
                "control connection must be discarded when abort reply is {:?}",
                reply.map(String::from_utf8_lossy)
            );
            server.abort();
        }
    }

    #[tokio::test]
    async fn listing_abort_settled_accepts_only_synchronized_replies() {
        let elapsed = tokio::time::timeout(
            Duration::from_nanos(1),
            std::future::pending::<suppaftp::FtpResult<()>>(),
        )
        .await;
        assert!(!listing_abort_settled(elapsed));
        assert!(listing_abort_settled(Ok(Ok(()))));

        let unexpected = |status: Status| {
            Ok(Err(suppaftp::FtpError::UnexpectedResponse(
                suppaftp::types::Response::new(status, Vec::new()),
            )))
        };
        assert!(listing_abort_settled(unexpected(Status::TransferAborted)));
        assert!(listing_abort_settled(unexpected(
            Status::RequestFileActionIgnored
        )));
        assert!(listing_abort_settled(unexpected(Status::ActionAborted)));
        assert!(!listing_abort_settled(unexpected(Status::NotAvailable)));
        assert!(!listing_abort_settled(unexpected(Status::BadCommand)));
    }

    async fn spawn_static_list_server(
        body_for_path: fn(&str) -> &'static [u8],
    ) -> (
        u16,
        Arc<std::sync::Mutex<Vec<String>>>,
        tokio::task::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let listed_paths: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
        let recorded = listed_paths.clone();
        let server = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let recorded = recorded.clone();
                tokio::spawn(async move {
                    let (reader, mut writer) = socket.into_split();
                    let mut lines = BufReader::new(reader).lines();
                    let _ = writer.write_all(b"220 ready\r\n").await;
                    let mut pending: Option<PendingData> = None;
                    while let Ok(Some(line)) = lines.next_line().await {
                        let mut parts = line.split_whitespace();
                        let cmd = parts.next().unwrap_or_default().to_ascii_uppercase();
                        if reply_common_ftp_command(&cmd, &mut writer, &mut pending).await {
                            continue;
                        }
                        if cmd == "QUIT" {
                            let _ = writer.write_all(b"221 Bye\r\n").await;
                            return;
                        }
                        assert_eq!(cmd, "LIST", "unexpected command: {cmd}");
                        let arg = parts.next().unwrap_or("/").to_owned();
                        recorded.lock().unwrap().push(arg.clone());
                        let PendingData::Passive(data_listener) = pending.take().unwrap() else {
                            unreachable!();
                        };
                        let _ = writer.write_all(b"150 Opening data\r\n").await;
                        if let Ok((mut data_stream, _)) = data_listener.accept().await {
                            let _ = data_stream.write_all(body_for_path(&arg)).await;
                        }
                        let _ = writer.write_all(b"226 Transfer complete\r\n").await;
                    }
                });
            }
        });
        (port, listed_paths, server)
    }

    #[tokio::test]
    async fn shared_real_folders_avoids_duplicate_parent_list_across_workers() {
        let (port, listed_paths, server) = spawn_static_list_server(|path| match path {
            "/" => b"drwxr-xr-x 1 u g 0 Nov 05 2018 root\r\n",
            "/root" => b"drwxr-xr-x 1 u g 0 Nov 05 2018 sub\r\n",
            "/root/sub" => b"-rw-r--r-- 1 u g 5 Nov 05 2018 a.txt\r\n",
            _ => b"",
        })
        .await;

        let shared: SharedFtpSession = Arc::default();
        let mut worker_a = FtpBackend::with_shared_session(shared.clone());
        let mut worker_b = FtpBackend::with_shared_session(shared);
        let cfg = connect_config(port, false);
        worker_a.connect(&cfg).await.unwrap();
        worker_b.connect(&cfg).await.unwrap();

        let root_entries = worker_a.list_for_recursive("/root").await.unwrap();
        assert_eq!(root_entries.len(), 1);
        assert_eq!(root_entries[0].name, "sub");

        // Worker B enters `/root/sub` without re-listing `/root` to check if `sub` is a symlink.
        let sub_entries = worker_b.list_for_recursive("/root/sub").await.unwrap();
        assert_eq!(sub_entries.len(), 1);
        assert_eq!(sub_entries[0].name, "a.txt");

        let paths = listed_paths.lock().unwrap().clone();
        assert_eq!(
            paths.iter().filter(|p| p.as_str() == "/root").count(),
            1,
            "expected /root to be listed only once across workers, got {paths:?}"
        );

        worker_a.disconnect().await.unwrap();
        worker_b.disconnect().await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn list_for_stats_omits_symlinks_and_refuses_linked_root() {
        let (port, _listed_paths, server) = spawn_static_list_server(|path| match path {
            "/" => concat!(
                "drwxr-xr-x 1 u g 0 Nov 05 2018 real\r\n",
                "lrwxrwxrwx 1 u g 4 Nov 05 2018 alias -> real\r\n",
            )
            .as_bytes(),
            "/real" => concat!(
                "-rw-r--r-- 1 u g 12 Nov 05 2018 notes.txt\r\n",
                "lrwxrwxrwx 1 u g 1 Nov 05 2018 loop -> /\r\n",
            )
            .as_bytes(),
            _ => b"",
        })
        .await;

        let mut backend = FtpBackend::new();
        backend.connect(&connect_config(port, false)).await.unwrap();

        let stats = backend.list_for_stats("/real").await.unwrap();
        assert_eq!(stats.skipped_links, 1);
        assert_eq!(stats.entries.len(), 1);
        assert_eq!(stats.entries[0].name, "notes.txt");
        assert_eq!(stats.entries[0].size, 12);

        let err = backend.list_for_stats("/alias").await.err().unwrap();
        assert_eq!(
            crate::ipc::CommandError::from_anyhow(&err).code,
            ErrorCode::LinkNotFollowed
        );

        backend.disconnect().await.unwrap();
        server.abort();
    }
}
