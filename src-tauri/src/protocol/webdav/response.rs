use super::BackendResult;
use crate::ipc::ErrorCode;
use crate::protocol::fail;
use anyhow::{Context, bail};
use jiff::Timestamp;
use quick_xml::events::Event;
use quick_xml::reader::Reader;
use reqwest::StatusCode;

/// Marks a 401. At connect it means wrong credentials; after login the
/// account is known, so it means this resource is closed to it (IIS answers
/// a file the account may not read this way).
#[derive(Debug)]
pub(super) struct Unauthorized;

impl std::fmt::Display for Unauthorized {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("HTTP 401 Unauthorized")
    }
}

impl std::error::Error for Unauthorized {}

pub(super) fn status_error(status: u16, operation: &str) -> anyhow::Error {
    let code = match status {
        401 => {
            return anyhow::Error::new(Unauthorized).context(crate::ipc::CommandError::new(
                ErrorCode::PermissionDenied,
                format!("WebDAV {operation} returned HTTP 401"),
            ));
        }
        407 => ErrorCode::ProxyFailed,
        // Too many requests, or a server out of capacity: SFTPGo answers 503
        // past its connections per address.
        413 | 429 | 503 => ErrorCode::ResourceLimit,
        507 => ErrorCode::StorageFull,
        403 => ErrorCode::PermissionDenied,
        404 => ErrorCode::NotFound,
        408 | 504 => ErrorCode::TimedOut,
        416 => ErrorCode::IntegrityMismatch,
        // The server's answer is all there is to say: its status line.
        _ => {
            let reason = StatusCode::from_u16(status)
                .ok()
                .and_then(|status| status.canonical_reason())
                .unwrap_or_default();
            return anyhow::Error::msg(format!("WebDAV {operation} returned HTTP {status}"))
                .context(crate::ipc::CommandError::new(
                    ErrorCode::ServerRefused,
                    format!("HTTP {status} {reason}").trim_end().to_owned(),
                ));
        }
    };
    fail(code, format!("WebDAV {operation} returned HTTP {status}"))
}

pub(super) fn validate_content_range(
    value: Option<&str>,
    start: u64,
    expected_total: Option<u64>,
) -> BackendResult<u64> {
    let value = value.ok_or_else(|| mismatch("missing Content-Range on resumed response"))?;
    let range = value
        .strip_prefix("bytes ")
        .ok_or_else(|| mismatch("invalid Content-Range unit"))?;
    let (span, total) = range
        .split_once('/')
        .ok_or_else(|| mismatch("malformed Content-Range"))?;
    let (actual_start, end) = span
        .split_once('-')
        .ok_or_else(|| mismatch("malformed Content-Range span"))?;
    let actual_start: u64 = actual_start
        .parse()
        .map_err(|_| mismatch("invalid Content-Range start"))?;
    let end: u64 = end
        .parse()
        .map_err(|_| mismatch("invalid Content-Range end"))?;
    if actual_start != start || end < actual_start {
        return Err(mismatch(format!(
            "Content-Range {value} does not match requested offset {start}"
        )));
    }
    if total != "*" {
        let total: u64 = total
            .parse()
            .map_err(|_| mismatch("invalid Content-Range total"))?;
        if end.checked_add(1) != Some(total) {
            return Err(mismatch("Content-Range does not reach the end of the file"));
        }
    }
    if let Some(expected) = expected_total {
        let actual: u64 = total
            .parse()
            .map_err(|_| mismatch("invalid Content-Range total"))?;
        if actual != expected || end.checked_add(1) != Some(actual) {
            return Err(mismatch(format!(
                "Content-Range total {actual} does not match expected {expected}"
            )));
        }
    }
    end.checked_add(1)
        .ok_or_else(|| mismatch("Content-Range end overflow"))
}

/// Every way a resumed response can disagree with the range we asked for is
/// the same failure to the renderer: the bytes we'd append can't be trusted.
/// The code is what travels; `detail` only says which way it disagreed.
fn mismatch(detail: impl std::fmt::Display) -> anyhow::Error {
    fail(
        ErrorCode::IntegrityMismatch,
        "The server's resumed response does not match the requested range",
    )
    .context(detail.to_string())
}

pub(super) fn resumed_response_start(status: StatusCode, requested: u64) -> BackendResult<u64> {
    if status == StatusCode::RANGE_NOT_SATISFIABLE {
        return Err(mismatch("server rejected resume offset with 416"));
    }
    if status.is_success()
        && status != StatusCode::OK
        && !(status == StatusCode::PARTIAL_CONTENT && requested > 0)
    {
        return Err(mismatch("unexpected successful status for a file GET"));
    }
    if requested > 0 && status != StatusCode::PARTIAL_CONTENT {
        return Ok(0);
    }
    Ok(requested)
}

#[derive(Default)]
pub(super) struct RawEntry {
    pub(super) href: String,
    pub(super) is_dir: bool,
    pub(super) size: Option<u64>,
    pub(super) last_modified: Option<String>,
    pub(super) status: Option<u16>,
}

fn local_name_lower(raw: &str) -> String {
    raw.to_ascii_lowercase()
}

/// Namespace-agnostic PROPFIND parser based on DAV local element names.
pub(super) fn parse_propfind(xml: &str) -> BackendResult<Vec<RawEntry>> {
    parse_propfind_inner(xml, true)
}

/// Parses a `PROPFIND Depth: 1` listing without failing immediately on an
/// individual child's `<d:status>`, leaving status handling to the caller.
pub(super) fn parse_propfind_listing(xml: &str) -> BackendResult<Vec<RawEntry>> {
    parse_propfind_inner(xml, false)
}

fn parse_propfind_inner(xml: &str, strict_status: bool) -> BackendResult<Vec<RawEntry>> {
    let mut reader = Reader::from_str(xml);
    let mut entries = Vec::new();
    let mut current: Option<RawEntry> = None;
    let mut properties: Option<RawEntry> = None;
    let mut prop_status = None;
    let mut response_status = None;
    let mut current_tag: Option<String> = None;
    let mut text = String::new();
    let mut depth = 0usize;
    let mut root_seen = false;

    loop {
        match reader.read_event() {
            Ok(Event::Start(event)) => {
                let local = local_name_lower(event.local_name().as_ref());
                if depth == 0 {
                    anyhow::ensure!(
                        !root_seen && local == "multistatus",
                        "Invalid WebDAV multistatus root"
                    );
                    root_seen = true;
                }
                depth += 1;
                match local.as_str() {
                    "response" => {
                        current = Some(RawEntry::default());
                        response_status = None;
                    }
                    "propstat" => {
                        properties = Some(RawEntry::default());
                        prop_status = None;
                    }
                    "collection" => {
                        if let Some(p) = &mut properties {
                            p.is_dir = true;
                        }
                    }
                    "href" | "getcontentlength" | "getlastmodified" | "status" => {
                        text.clear();
                        current_tag = Some(local);
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(event)) => {
                if depth == 0 {
                    anyhow::ensure!(
                        !root_seen
                            && local_name_lower(event.local_name().as_ref()) == "multistatus",
                        "Invalid WebDAV multistatus root"
                    );
                    root_seen = true;
                }
                if local_name_lower(event.local_name().as_ref()) == "collection"
                    && let Some(p) = &mut properties
                {
                    p.is_dir = true;
                }
            }
            Ok(Event::Text(event)) => {
                if current_tag.is_some() {
                    text.push_str(&event.xml10_content());
                }
            }
            Ok(Event::CData(event)) => {
                if current_tag.is_some() {
                    text.push_str(event.as_ref());
                }
            }
            // The reader hands `&amp;` and `&#38;` over separately from the
            // text around them; dropping them loses characters from names.
            Ok(Event::GeneralRef(reference)) => {
                if current_tag.is_some() {
                    if let Some(character) = reference
                        .resolve_char_ref()
                        .context("resolving PROPFIND character reference")?
                    {
                        text.push(character);
                    } else {
                        let entity = reference.xml10_content();
                        let resolved = quick_xml::escape::resolve_predefined_entity(&entity)
                            .with_context(|| format!("Unknown XML entity &{entity};"))?;
                        text.push_str(resolved);
                    }
                }
            }
            Ok(Event::End(event)) => {
                depth = depth
                    .checked_sub(1)
                    .context("Unexpected XML closing element")?;
                let local = local_name_lower(event.local_name().as_ref());
                match local.as_str() {
                    "href" => {
                        if let Some(entry) = &mut current {
                            entry.href = text.trim().to_string();
                        }
                        current_tag = None;
                    }
                    "getcontentlength" => {
                        if let Some(entry) = &mut properties {
                            entry.size = text.trim().parse().ok();
                        }
                        current_tag = None;
                    }
                    "getlastmodified" => {
                        if let Some(entry) = &mut properties {
                            entry.last_modified = Some(text.trim().to_string());
                        }
                        current_tag = None;
                    }
                    "status" => {
                        let status = text
                            .split_whitespace()
                            .nth(1)
                            .and_then(|s| s.parse::<u16>().ok());
                        if properties.is_some() {
                            prop_status = status;
                        } else {
                            response_status = status;
                        }
                        current_tag = None;
                    }
                    "propstat" => {
                        if let (Some(entry), Some(props)) = (&mut current, properties.take())
                            && prop_status.is_some_and(|code| (200..300).contains(&code))
                        {
                            entry.is_dir |= props.is_dir;
                            if props.size.is_some() {
                                entry.size = props.size;
                            }
                            if props.last_modified.is_some() {
                                entry.last_modified = props.last_modified;
                            }
                        }
                    }
                    "response" => {
                        if strict_status
                            && response_status.is_some_and(|code| !(200..300).contains(&code))
                        {
                            return Err(status_error(response_status.unwrap(), "response"));
                        }
                        if let Some(mut entry) = current.take() {
                            entry.status = response_status;
                            if entries.len() >= crate::protocol::MAX_RAW_DIRECTORY_ENTRIES {
                                return Err(fail(
                                    ErrorCode::ResourceLimit,
                                    "WebDAV directory contains too many entries",
                                ));
                            }
                            entries.push(entry);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => {
                anyhow::ensure!(
                    root_seen && depth == 0,
                    "Incomplete WebDAV multistatus document"
                );
                break;
            }
            Err(error) => bail!("error parsing PROPFIND XML response: {error}"),
            _ => {}
        }
    }
    Ok(entries)
}

/// Percent-decodes an href after removing an optional scheme and host.
pub(super) fn decode_href(href: &str) -> String {
    let path = if href.starts_with("http://") || href.starts_with("https://") {
        reqwest::Url::parse(href)
            .map(|url| url.path().to_string())
            .unwrap_or_else(|_| href.to_string())
    } else {
        href.to_string()
    };
    percent_encoding::percent_decode_str(&path)
        .decode_utf8_lossy()
        .into_owned()
}

pub(super) fn href_basename(decoded: &str) -> String {
    decoded
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_string()
}

pub(super) fn parse_http_date(value: &str) -> Option<Timestamp> {
    jiff::fmt::rfc2822::DateTimeParser::new()
        .parse_timestamp(value.trim())
        .ok()
}
