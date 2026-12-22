//! Opening an SFTP session: the transport, the host key check, the login
//! by password, keyboard-interactive or key, and the SFTP subsystem.
use super::*;

impl SftpBackend {
    pub(super) async fn open(
        &mut self,
        config: &crate::protocol::config::ConnectionConfig,
    ) -> BackendResult<()> {
        self.disconnect_transport().await;
        let crate::protocol::config::ConnectionConfig::Sftp(config) = config else {
            return Err(anyhow!("SFTP backend received a non-SFTP configuration"));
        };
        self.endpoint =
            serde_json::json!(["sftp", config.host.to_lowercase(), config.port, config.user])
                .to_string();
        let host = config.host.clone();
        self.origin_base = format!("sftp://{}", host.to_lowercase());
        let port = config.port;
        let user = config.user.clone();
        let password = config.password.clone();
        let use_key_auth = config.use_key_auth;
        let key_path = config.key_path.clone();
        let key_passphrase = config.key_passphrase.clone();
        let timeout_ms = config.common.timeout_ms;
        let proxy = config.common.proxy.clone();

        self.logger.event(
            "connecting",
            serde_json::json!({ "addr": format!("{host}:{port}") }),
            LogKind::Status,
        );

        let mismatch: Arc<StdMutex<Option<HostKeyMismatchError>>> = Arc::new(StdMutex::new(None));
        *self.fingerprint.lock().unwrap() = None;
        let handler = TofuHandler {
            fingerprint: self.fingerprint.clone(),
            known_hosts: self.known_hosts.clone(),
            host: host.clone(),
            port,
            mismatch: mismatch.clone(),
            allow_first_pin: !config.strict_host_key_check,
        };

        let connect_fut = async {
            // Keep russh's default 32 KiB maximum_packet_size (RFC 4253; russh logs an error above 65535).
            let ssh_config = Arc::new(client::Config {
                window_size: 4 * 1024 * 1024,
                ..client::Config::default()
            });
            let tcp = crate::protocol::transport::connect(&host, port, proxy.as_ref())
                .await
                .context("proxy/TCP connect failed")?;
            let mut session = client::connect_stream(ssh_config, tcp, handler)
                .await
                .context("SSH handshake failed")?;

            if use_key_auth {
                let key_path = key_path.ok_or_else(|| {
                    crate::protocol::fail(ErrorCode::InvalidInput, "No key file specified")
                })?;
                let cached = self.cached_key.lock().unwrap().clone();
                let key = match cached {
                    Some(key) => key,
                    None => {
                        let key_path_owned = key_path.clone();
                        let passphrase_owned = key_passphrase.clone();
                        let loaded = tokio::task::spawn_blocking(move || {
                            load_secret_key(
                                &key_path_owned,
                                passphrase_owned
                                    .as_ref()
                                    .map(crate::protocol::SensitiveString::expose),
                            )
                        })
                        .await
                        .context("joining private key loader task")?
                        .map_err(|error| key_file_error(error, &key_path))?;
                        let loaded = Arc::new(loaded);
                        *self.cached_key.lock().unwrap() = Some(loaded.clone());
                        loaded
                    }
                };
                // An RSA key signs with SHA-1 (ssh-rsa) unless told otherwise,
                // and OpenSSH 8.8+ refuses that. A server that lists no
                // server-sig-algs predates rsa-sha2, so SHA-1 stays for it.
                let hash = if key.algorithm().is_rsa() {
                    session
                        .best_supported_rsa_hash()
                        .await
                        .context("SSH handshake failed")?
                        .flatten()
                } else {
                    None
                };
                log::debug!(
                    "sftp: authenticating with publickey; algorithm={}; rsa_hash={hash:?}",
                    key.algorithm()
                );
                let auth = session
                    .authenticate_publickey(user.as_str(), PrivateKeyWithHashAlg::new(key, hash))
                    .await
                    .context("key auth failed")?;
                if !auth.success() {
                    return Err(crate::protocol::fail(
                        ErrorCode::AuthFailed,
                        "The server rejected key authentication",
                    ));
                }
            } else {
                log::debug!("sftp: authenticating with password");
                let auth = session
                    .authenticate_password(user.as_str(), password.expose())
                    .await
                    .context("password auth failed")?;
                let accepted = match auth {
                    russh::client::AuthResult::Success => true,
                    // Servers that hand passwords to PAM often take them
                    // only this way.
                    russh::client::AuthResult::Failure {
                        remaining_methods, ..
                    } if remaining_methods.contains(&russh::MethodKind::KeyboardInteractive) => {
                        log::debug!(
                            "sftp: password auth rejected, falling back to keyboard-interactive"
                        );
                        keyboard_interactive(&mut session, &user, password.expose())
                            .await
                            .context("keyboard-interactive auth failed")?
                    }
                    russh::client::AuthResult::Failure { .. } => false,
                };
                if !accepted {
                    return Err(crate::protocol::fail(
                        ErrorCode::AuthFailed,
                        "Invalid username or password",
                    ));
                }
            }

            let channel = session
                .channel_open_session()
                .await
                .context("opening channel failed")?;
            channel
                .request_subsystem(true, "sftp")
                .await
                .context("requesting sftp subsystem failed")?;
            let raw = RawSftpSession::new(channel.into_stream());
            // A request the server leaves unanswered fails after the site's
            // timeout, as an idle FTP or WebDAV transfer does (60 s when unset).
            let request_timeout_secs = if timeout_ms == 0 {
                60
            } else {
                timeout_ms.div_ceil(1000)
            };
            raw.set_timeout(request_timeout_secs);
            let version = raw.init().await.context("sftp init failed")?;
            let posix_rename = version
                .extensions
                .get(POSIX_RENAME)
                .is_some_and(|revision| revision == "1");
            let (read_chunk_size, write_chunk_size) = if version
                .extensions
                .get(LIMITS_EXT)
                .is_some_and(|revision| revision == "1")
            {
                match raw.extended(LIMITS_EXT, Vec::new()).await {
                    Ok(Packet::ExtendedReply(reply)) => {
                        parse_sftp_limits(&reply.data).unwrap_or((CHUNK_SIZE, CHUNK_SIZE))
                    }
                    _ => (CHUNK_SIZE, CHUNK_SIZE),
                }
            } else {
                (CHUNK_SIZE, CHUNK_SIZE)
            };
            log::debug!(
                "sftp: subsystem ready; version={}; posix_rename={posix_rename}; chunks={read_chunk_size}/{write_chunk_size}",
                version.version
            );

            Ok::<_, anyhow::Error>((
                session,
                raw,
                posix_rename,
                read_chunk_size,
                write_chunk_size,
            ))
        };

        let outcome = crate::protocol::with_connect_timeout(timeout_ms, connect_fut).await;

        let (session, raw, posix_rename, read_chunk_size, write_chunk_size) = match outcome {
            Ok(connected) => connected,
            Err(err) => {
                if let Some(m) = mismatch.lock().unwrap().take() {
                    self.logger.event(
                        "connectFailed",
                        serde_json::json!({ "error": format!("{m}") }),
                        LogKind::Error,
                    );
                    // The mismatch itself stays in the chain for the prompt
                    // that offers to trust the new key.
                    let summary = if m.expected.is_some() {
                        "The server host key has changed"
                    } else {
                        "The server host key has not been confirmed"
                    };
                    return Err(anyhow::Error::new(m).context(crate::ipc::CommandError::new(
                        ErrorCode::HostKeyMismatch,
                        summary,
                    )));
                }
                self.logger.event(
                    "connectFailed",
                    serde_json::json!({ "error": format!("{err:#}") }),
                    LogKind::Error,
                );
                return Err(err);
            }
        };

        self.logger
            .event("connected", serde_json::json!({}), LogKind::Response);
        *self.session.write().unwrap() = Some(Arc::new(session));
        *self.sftp.write().unwrap() = Some(Arc::new(raw));
        self.posix_rename = posix_rename;
        self.read_chunk_size = read_chunk_size;
        self.write_chunk_size = write_chunk_size;
        self.connected.store(true, Ordering::SeqCst);
        let probe_timeout = Duration::from_secs(if timeout_ms == 0 {
            60
        } else {
            timeout_ms.div_ceil(1000)
        });
        self.keep_alive_handle = Some(Self::spawn_keep_alive(
            self.sftp.clone(),
            self.session.clone(),
            self.connected.clone(),
            self.busy.clone(),
            KEEP_ALIVE_INTERVAL,
            probe_timeout,
            self.logger.clone(),
        ));
        Ok(())
    }
}

/// Answers keyboard-interactive prompts with the password: every hidden
/// prompt gets it, as a password login would. A server still asking after a
/// few rounds wants more than a password, which counts as a refusal.
async fn keyboard_interactive<H: client::Handler>(
    session: &mut client::Handle<H>,
    user: &str,
    password: &str,
) -> Result<bool, russh::Error> {
    let mut reply = session
        .authenticate_keyboard_interactive_start(user, None)
        .await?;
    for _ in 0..4 {
        let client::KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } = reply else {
            break;
        };
        let answers = prompts
            .iter()
            .map(|prompt| {
                if prompt.echo {
                    String::new()
                } else {
                    password.to_owned()
                }
            })
            .collect();
        reply = session
            .authenticate_keyboard_interactive_respond(answers)
            .await?;
    }
    Ok(matches!(
        reply,
        client::KeyboardInteractiveAuthResponse::Success
    ))
}

/// A missing or locked key file keeps its I/O classification, anything else
/// is an unreadable key.
pub(super) fn key_file_error(error: russh::keys::Error, key_path: &str) -> anyhow::Error {
    let io = matches!(error, russh::keys::Error::IO(_));
    let mut error = anyhow::Error::from(error);
    if !io {
        error = error.context(crate::ipc::CommandError::new(
            ErrorCode::KeyUnreadable,
            "The key file could not be decrypted or parsed",
        ));
    }
    crate::ipc::CommandError::at_path(error, format!("failed to read key file \"{key_path}\""))
}
