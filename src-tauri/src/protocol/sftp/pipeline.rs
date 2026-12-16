//! Reads and writes a file over SFTP with several requests in flight, the
//! way SFTP clients reach a usable speed over a slow link.
use super::*;

pub(super) fn window_for_chunk(chunk_size: usize) -> usize {
    (TARGET_WINDOW_BYTES / chunk_size.max(1)).clamp(16, 64)
}

/// Fills `buf` up to its full length (or EOF) so fragmented sources such as
/// relay duplex pipes do not spend a pipeline window slot on 4-8 KiB packets.
pub(super) async fn read_full_chunk(
    reader: &mut (dyn tokio::io::AsyncRead + Unpin + Send),
    buf: &mut [u8],
    offset: u64,
) -> std::io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        let n = tokio::time::timeout(TRANSFER_STALL_TIMEOUT, reader.read(&mut buf[filled..]))
            .await
            .unwrap_or_else(|_| {
                log::debug!(
                    "sftp: upload source stalled at offset={}",
                    offset + filled as u64
                );
                Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "SFTP upload source stalled",
                ))
            })?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    Ok(filled)
}

/// Read ahead with a continuous sliding window bounded by `in_flight + buffered <= window`,
/// restoring offset order before writing locally and never reading past a known file size.
/// Each request fills its own interval: a short DATA packet is not EOF.
pub(super) async fn read_pipelined(
    raw: &Arc<RawSftpSession>,
    handle: &SftpHandle,
    writer: &mut (dyn tokio::io::AsyncWrite + Unpin + Send),
    start: u64,
    total: Option<u64>,
    chunk_size: usize,
    progress: &ProgressSink,
) -> BackendResult<u64> {
    use std::collections::BTreeMap;

    let mut next_write_offset = start;
    let mut next_dispatch_offset = start;
    let mut pending: tokio::task::JoinSet<BackendResult<(u64, usize, Vec<u8>)>> =
        tokio::task::JoinSet::new();
    let mut buffered: BTreeMap<u64, (usize, Vec<u8>)> = BTreeMap::new();
    let mut eof_seen = false;
    let mut eof_written = false;
    let mut first_error: Option<anyhow::Error> = None;
    let read_window = window_for_chunk(chunk_size);

    loop {
        let capacity = crate::transfer::rate_limiter::paced_chunk_size(chunk_size);
        // Under a bandwidth cap, avoid multiplying the paced read-ahead by the window.
        let window = if capacity < chunk_size {
            1
        } else {
            read_window
        };

        while !eof_seen
            && first_error.is_none()
            && pending.len() + buffered.len() < window
            && total.is_none_or(|size| next_dispatch_offset < size)
        {
            let want_total = match total {
                Some(size) => ((size - next_dispatch_offset).min(capacity as u64)) as usize,
                None => capacity,
            };
            if want_total == 0 {
                break;
            }
            let position = next_dispatch_offset;
            next_dispatch_offset = next_dispatch_offset
                .checked_add(want_total as u64)
                .context("SFTP read offset overflow")?;
            let session = raw.clone();
            let handle = handle.clone();
            pending.spawn(async move {
                let mut bytes = Vec::with_capacity(want_total);
                while bytes.len() < want_total {
                    let at = position
                        .checked_add(bytes.len() as u64)
                        .context("SFTP read offset overflow")?;
                    let want = (want_total - bytes.len()) as u32;
                    match session.read(&handle, at, want).await {
                        Ok(data) if data.data.is_empty() => break,
                        Ok(data) => {
                            anyhow::ensure!(
                                data.data.len() <= want as usize,
                                "SFTP server exceeded requested read length"
                            );
                            bytes.extend_from_slice(&data.data);
                        }
                        Err(SftpClientError::Status(status))
                            if status.status_code == StatusCode::Eof =>
                        {
                            break;
                        }
                        Err(error) => return Err(error).context("reading from server"),
                    }
                }
                Ok((position, want_total, bytes))
            });
        }

        if pending.is_empty() {
            break;
        }

        if let Some(reply) = pending.join_next().await {
            match reply
                .context("SFTP read task failed")
                .and_then(|reply| reply)
            {
                Ok((position, requested, bytes)) => {
                    if bytes.len() < requested {
                        eof_seen = true;
                    }
                    if first_error.is_none() {
                        buffered.insert(position, (requested, bytes));
                    }
                }
                Err(err) => {
                    if first_error.is_none() {
                        first_error = Some(err);
                    }
                    buffered.clear();
                }
            }
        }

        while first_error.is_none()
            && let Some((requested, bytes)) = buffered.remove(&next_write_offset)
        {
            if eof_written && !bytes.is_empty() {
                first_error = Some(anyhow!("SFTP server returned data beyond EOF"));
                buffered.clear();
                break;
            }
            let short = bytes.len() < requested;
            let next = match next_write_offset
                .checked_add(bytes.len() as u64)
                .context("SFTP read offset overflow")
            {
                Ok(next) => next,
                Err(err) => {
                    first_error = Some(err);
                    buffered.clear();
                    break;
                }
            };
            if let Err(err) = crate::protocol::transfer_file::validate_resume_offset(next, total) {
                first_error = Some(err);
                buffered.clear();
                break;
            }
            if !bytes.is_empty() {
                crate::transfer::rate_limiter::shared()
                    .acquire(bytes.len() as u64)
                    .await;
                let write_res =
                    tokio::time::timeout(TRANSFER_STALL_TIMEOUT, writer.write_all(&bytes))
                        .await
                        .inspect_err(|_| {
                            log::debug!(
                                "sftp: download destination stalled at offset={next_write_offset}"
                            );
                        })
                        .context("SFTP download destination stalled")
                        .and_then(|res| res.map_err(anyhow::Error::from));
                if let Err(err) = write_res {
                    first_error = Some(err);
                    buffered.clear();
                    break;
                }
                next_write_offset = next;
                progress(ProgressInfo::Progress {
                    bytes: next_write_offset,
                    total: total.unwrap_or(0),
                });
            }
            if short {
                eof_written = true;
                eof_seen = true;
            }
        }
    }

    // All submitted requests have settled before the caller closes the handle.
    if let Some(error) = first_error {
        return Err(error);
    }
    for (_pos, (_requested, bytes)) in buffered {
        anyhow::ensure!(bytes.is_empty(), "SFTP server returned data beyond EOF");
    }
    crate::protocol::transfer_file::validate_length(next_write_offset, total)?;
    Ok(next_write_offset)
}

/// Bound both memory and outstanding requests. Offsets are explicit: APPEND
/// must not be used with concurrent writes, whose replies can arrive in any order.
pub(super) async fn write_pipelined(
    raw: &Arc<RawSftpSession>,
    handle: &SftpHandle,
    reader: &mut (dyn tokio::io::AsyncRead + Unpin + Send),
    start: u64,
    total: u64,
    chunk_size: usize,
    progress: &ProgressSink,
) -> BackendResult<u64> {
    let mut pending = tokio::task::JoinSet::new();
    let mut offset = start;
    let mut acknowledged = start;
    let mut error = None;
    let mut eof = false;
    let mut buf = vec![0; chunk_size];
    let write_window = window_for_chunk(chunk_size);
    while !eof || !pending.is_empty() {
        if !eof && pending.len() < write_window {
            let capacity = crate::transfer::rate_limiter::paced_chunk_size(buf.len());
            match read_full_chunk(reader, &mut buf[..capacity], offset).await {
                Ok(0) => eof = true,
                Ok(n) => {
                    crate::transfer::rate_limiter::shared()
                        .acquire(n as u64)
                        .await;
                    let session = raw.clone();
                    let handle = handle.clone();
                    let data = buf[..n].to_vec();
                    let position = offset;
                    pending.spawn(async move {
                        session
                            .write(handle, position, data)
                            .await
                            .context("writing to server")?;
                        Ok::<u64, anyhow::Error>(n as u64)
                    });
                    offset += n as u64;
                    continue;
                }
                Err(err) => {
                    error = Some(anyhow::Error::new(err).context("reading upload source"));
                    eof = true;
                }
            }
        }
        if let Some(reply) = pending.join_next().await {
            match reply
                .context("SFTP write task failed")
                .and_then(|result| result)
            {
                Ok(n) => {
                    acknowledged += n;
                    if error.is_none() {
                        progress(ProgressInfo::Progress {
                            bytes: acknowledged,
                            total,
                        });
                    }
                }
                Err(err) => {
                    if error.is_none() {
                        error = Some(err);
                    }
                    eof = true;
                }
            }
        }
    }
    // All submitted writes have settled before CLOSE, including on failure.
    if let Some(error) = error {
        return Err(error);
    }
    Ok(acknowledged)
}
