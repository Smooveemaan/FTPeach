//! Shared TCP transport for FTP/SFTP connections. Every outbound TCP
//! connection either backend makes — the control connection, and FTP's
//! passive-mode data connections — goes through `connect()` here, so proxy
//! support (SOCKS4/4a, SOCKS5, HTTP CONNECT — see proxy.rs for the actual
//! handshakes) lives in exactly one place instead of being duplicated per
//! protocol. `ftp.rs`/`sftp.rs` never open a `TcpStream` themselves.
//!
//! Without a configured proxy, `connect()` is a thin wrapper around
//! `TcpStream::connect` — behavior for users who never touch the proxy
//! setting is unchanged from before this module existed.

use super::SensitiveString;
use super::proxy;
use anyhow::Context;
use tokio::net::TcpStream;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyKind {
    Socks4,
    Socks5,
    Http,
}

/// The global proxy, resolved once per connect attempt from the saved
/// settings (`Store::connection_defaults`), or from the settings dialog's
/// form for a proxy test. It is application state, not a per-site setting.
#[derive(Debug, Clone)]
pub struct ProxyConfig {
    pub kind: ProxyKind,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<SensitiveString>,
}

impl ProxyConfig {
    /// `kind` is the settings' `proxyType`: `socks4`, `http`, or SOCKS5 for
    /// anything else. An empty user name or password counts as none.
    pub fn new(
        kind: Option<&str>,
        host: &str,
        port: u16,
        username: Option<&str>,
        password: Option<SensitiveString>,
    ) -> anyhow::Result<Self> {
        let username = username
            .filter(|username| !username.is_empty())
            .map(str::to_owned);
        if let Some(u) = &username
            && u.bytes().any(|b| b <= 0x20 || b == 0x7f)
        {
            anyhow::bail!("proxyUsername must not contain control characters or whitespace");
        }
        Ok(Self {
            kind: match kind {
                Some("socks4") => ProxyKind::Socks4,
                Some("http") => ProxyKind::Http,
                _ => ProxyKind::Socks5,
            },
            host: normalize_proxy_host(host)?,
            port,
            username,
            password: password.filter(|password| !password.is_empty()),
        })
    }

    /// `host:port`, with an IPv6 address in brackets as a URL or a log line
    /// needs it.
    pub fn authority(&self) -> String {
        if self.host.contains(':') {
            format!("[{}]:{}", self.host, self.port)
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }
}

/// The proxy host as every transport uses it: trimmed, and an IPv6 address
/// without the brackets a user may have typed (`[::1]` and `::1` are the same
/// proxy). Anything that is neither a plain host name nor an IP address is
/// refused, so no URL or socket ever reads more into it than a host.
pub(super) fn parse_ipv6_host(raw: &str) -> Option<std::net::Ipv6Addr> {
    raw.strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(raw)
        .parse()
        .ok()
}

pub fn normalize_proxy_host(raw: &str) -> anyhow::Result<String> {
    let trimmed = raw.trim();
    if let Some(address) = parse_ipv6_host(trimmed) {
        return Ok(address.to_string());
    }
    let is_name = !trimmed.is_empty()
        && trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_'));
    if !is_name {
        anyhow::bail!("proxyHost must be a host name or an IP address");
    }
    Ok(trimmed.to_owned())
}

/// Opens a TCP connection to `target_host:target_port`, transparently
/// tunneling through `proxy` when given. Returns the raw stream ready for
/// the caller's own protocol handshake (FTP/FTPS/SSH) — no proxy-protocol
/// bytes remain unread on it after this returns `Ok`.
///
/// `target_host` is passed through as a hostname whenever possible (never
/// pre-resolved by this process) so a configured proxy can do its own DNS
/// resolution — the whole point of routing through it in the first place
/// on a network where only the proxy has outbound DNS/connectivity.
pub async fn connect(
    target_host: &str,
    target_port: u16,
    proxy_cfg: Option<&ProxyConfig>,
) -> anyhow::Result<TcpStream> {
    let Some(cfg) = proxy_cfg else {
        let stream = TcpStream::connect((target_host, target_port))
            .await
            .with_context(|| format!("could not connect to {target_host}:{target_port}"))?;
        let _ = stream.set_nodelay(true);
        return Ok(stream);
    };

    // Whatever the OS says went wrong, it went wrong reaching the proxy the
    // user configured, not the server: the proxy settings are what to check.
    let mut stream = TcpStream::connect((cfg.host.as_str(), cfg.port))
        .await
        .with_context(|| format!("could not connect to proxy {}", cfg.authority()))
        .context(crate::ipc::CommandError::new(
            crate::ipc::ErrorCode::ProxyFailed,
            "Proxy connection failed",
        ))?;
    let _ = stream.set_nodelay(true);

    match cfg.kind {
        ProxyKind::Socks4 => {
            proxy::socks4_handshake(
                &mut stream,
                target_host,
                target_port,
                cfg.username.as_deref(),
            )
            .await
            .context("SOCKS4 proxy handshake failed")?;
        }
        ProxyKind::Socks5 => {
            proxy::socks5_handshake(
                &mut stream,
                target_host,
                target_port,
                cfg.username.as_deref(),
                cfg.password.as_ref().map(super::SensitiveString::expose),
            )
            .await
            .context("SOCKS5 proxy handshake failed")?;
        }
        ProxyKind::Http => {
            proxy::http_connect_handshake(
                &mut stream,
                target_host,
                target_port,
                cfg.username.as_deref(),
                cfg.password.as_ref().map(super::SensitiveString::expose),
            )
            .await
            .context("HTTP CONNECT proxy handshake failed")?;
        }
    }

    Ok(stream)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_proxy_reads_its_kind_and_drops_empty_credentials() {
        let cfg = ProxyConfig::new(
            Some("http"),
            "proxy.local",
            8080,
            Some("alice"),
            Some("s3cret".into()),
        )
        .unwrap();
        assert_eq!(cfg.kind, ProxyKind::Http);
        assert_eq!(cfg.host, "proxy.local");
        assert_eq!(cfg.port, 8080);
        assert_eq!(cfg.username.as_deref(), Some("alice"));
        assert_eq!(
            cfg.password.as_ref().map(SensitiveString::expose),
            Some("s3cret")
        );
        let cfg = ProxyConfig::new(Some("socks4"), "p", 1, Some(""), Some("".into())).unwrap();
        assert_eq!(cfg.kind, ProxyKind::Socks4);
        assert!(cfg.username.is_none() && cfg.password.is_none());
        for kind in [None, Some("socks5"), Some("unknown")] {
            assert_eq!(
                ProxyConfig::new(kind, "p", 1, None, None).unwrap().kind,
                ProxyKind::Socks5
            );
        }
    }

    #[test]
    fn proxy_hosts_are_normalised_once_for_every_transport() {
        for (raw, host, authority) in [
            ("proxy.local", "proxy.local", "proxy.local:1080"),
            (" 10.0.0.1 ", "10.0.0.1", "10.0.0.1:1080"),
            ("::1", "::1", "[::1]:1080"),
            ("[::1]", "::1", "[::1]:1080"),
            ("[2001:DB8::1]", "2001:db8::1", "[2001:db8::1]:1080"),
        ] {
            let cfg = ProxyConfig::new(None, raw, 1080, None, None).unwrap();
            assert_eq!(cfg.host, host);
            assert_eq!(cfg.authority(), authority);
        }
        for bad in [
            "[proxy.local]",
            "user@proxy",
            "proxy/path",
            "proxy:8080",
            "proxy local",
            "[::1",
            "fe80::1%eth0",
        ] {
            assert!(normalize_proxy_host(bad).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn connect_without_proxy_dials_target_directly() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let accept_task = tokio::spawn(async move {
            let (_socket, _) = listener.accept().await.unwrap();
        });
        let stream = connect(&addr.ip().to_string(), addr.port(), None)
            .await
            .expect("direct connect should succeed");
        assert!(stream.nodelay().unwrap(), "TCP_NODELAY must be enabled");
        accept_task.await.unwrap();
    }

    #[tokio::test]
    #[ignore = "Requires IPv6 loopback client connections permitted by the host firewall"]
    async fn connect_without_proxy_supports_ipv6_when_loopback_is_available() {
        let listener = tokio::net::TcpListener::bind("[::1]:0")
            .await
            .expect("IPv6 loopback listener");
        let port = listener.local_addr().unwrap().port();
        let accept_task = tokio::spawn(async move {
            let (_socket, _) = listener.accept().await.unwrap();
        });
        connect("::1", port, None)
            .await
            .expect("IPv6 connect must work when the loopback listener is available");
        accept_task.await.unwrap();
    }

    /// What the user is told when a name does not resolve depends on whose
    /// name it was: the server's, or the proxy's they configured.
    #[tokio::test]
    async fn an_unresolvable_server_and_an_unresolvable_proxy_are_told_apart() {
        let code = |error: &anyhow::Error| crate::ipc::CommandError::from_anyhow(error).code;
        let proxy = ProxyConfig {
            kind: ProxyKind::Socks5,
            host: "proxy.invalid".into(),
            port: 1080,
            username: None,
            password: None,
        };
        let (direct, proxied) = tokio::join!(
            connect("nonexistent.invalid", 21, None),
            connect("example.com", 21, Some(&proxy)),
        );
        let (direct, proxied) = (direct.unwrap_err(), proxied.unwrap_err());
        assert_eq!(
            code(&direct),
            crate::ipc::ErrorCode::HostNotFound,
            "{direct:#}"
        );
        assert_eq!(
            code(&proxied),
            crate::ipc::ErrorCode::ProxyFailed,
            "{proxied:#}"
        );
    }
}
