import { StrictMode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { subscribeLogActivity, useLogLines } from '../../../src/features/logs/useLogLines.ts';
import { readyUnsubscribe } from '../../../src/platform/ipcContracts.ts';
import type { LogEntry } from '../../../src/shared/logEntry.ts';
import { MAX_LOG_BYTES } from '../../../src/features/logs/logBuffer.ts';

const entry = (seq: number): LogEntry => ({
  seq,
  line: `line ${seq}`,
  kind: 'status',
  ts: seq,
  connectionId: 'connection',
});

function fakeLogApi(history: () => LogEntry[]) {
  const listeners = new Set<(_batch: LogEntry[]) => void>();
  const release = vi.fn((callback: (_batch: LogEntry[]) => void) => listeners.delete(callback));
  return {
    api: {
      recent: vi.fn(async () => history()),
      onMessage: vi.fn((callback: (_batch: LogEntry[]) => void) => {
        listeners.add(callback);
        return readyUnsubscribe(() => release(callback));
      }),
    },
    send: (batch: LogEntry[]) => {
      for (const listener of listeners) listener(batch);
    },
    listeners,
  };
}

const seqs = (lines: readonly LogEntry[]) => lines.map((line) => line.seq);

test('a closed panel neither reads the history nor listens', () => {
  const log = fakeLogApi(() => [entry(1)]);
  const { result } = renderHook(() => useLogLines(false, log.api));
  expect(log.api.recent).not.toHaveBeenCalled();
  expect(log.api.onMessage).not.toHaveBeenCalled();
  expect(result.current.lines).toEqual([]);
});

test('live records stay bounded while history is stalled', async () => {
  const log = fakeLogApi(() => []);
  let resolve!: (_entries: LogEntry[]) => void;
  log.api.recent.mockImplementationOnce(
    () =>
      new Promise<LogEntry[]>((done) => {
        resolve = done;
      }),
  );
  const { result } = renderHook(() => useLogLines(true, log.api));
  for (let index = 0; index < 20; index += 1) {
    act(() =>
      log.send(
        Array.from({ length: 128 }, (_, offset) => ({
          ...entry(index * 128 + offset + 1),
          line: 'x'.repeat(8192),
        })),
      ),
    );
  }
  await waitFor(() => expect(log.api.recent).toHaveBeenCalled());
  await act(async () => resolve([]));
  expect(result.current.lines.at(-1)?.seq).toBe(2560);
  expect(result.current.lines.length).toBeLessThan(512);
  expect(new TextEncoder().encode(JSON.stringify(result.current.lines)).byteLength).toBeLessThan(
    MAX_LOG_BYTES + 512,
  );
});

test('opening reads the history, then adds live batches without repeating records', async () => {
  const log = fakeLogApi(() => [entry(1), entry(2)]);
  const { result, unmount } = renderHook(() => useLogLines(true, log.api), {
    wrapper: StrictMode,
  });
  // A batch that arrives before the history is in waits for it.
  act(() => log.send([entry(2), entry(3)]));
  await waitFor(() => expect(seqs(result.current.lines)).toEqual([1, 2, 3]));

  const before = result.current.lines;
  act(() => log.send([entry(3)]));
  expect(result.current.lines).toBe(before);
  act(() => log.send([entry(4)]));
  expect(seqs(result.current.lines)).toEqual([1, 2, 3, 4]);

  unmount();
  expect(log.listeners.size).toBe(0);
});

test('a batch that skips records reads the history again', async () => {
  let history = [entry(1)];
  const log = fakeLogApi(() => history);
  const { result } = renderHook(() => useLogLines(true, log.api));
  await waitFor(() => expect(seqs(result.current.lines)).toEqual([1]));

  history = [entry(1), entry(2), entry(3)];
  act(() => log.send([entry(3)]));
  await waitFor(() => expect(seqs(result.current.lines)).toEqual([1, 2, 3]));
  expect(log.api.recent).toHaveBeenCalledTimes(2);
});

test('a cleared log stays cleared when the panel is closed and opened again', async () => {
  const log = fakeLogApi(() => [entry(1), entry(2)]);
  const { result, rerender } = renderHook(({ open }) => useLogLines(open, log.api), {
    initialProps: { open: true },
  });
  await waitFor(() => expect(seqs(result.current.lines)).toEqual([1, 2]));
  act(() => result.current.clear());
  expect(result.current.lines).toEqual([]);

  rerender({ open: false });
  expect(result.current.lines).toEqual([]);
  rerender({ open: true });
  await waitFor(() => expect(log.api.recent).toHaveBeenCalledTimes(2));
  act(() => log.send([entry(3)]));
  await waitFor(() => expect(seqs(result.current.lines)).toEqual([3]));
});

test('the history is read only once the live listener is in place', async () => {
  const log = fakeLogApi(() => [entry(1)]);
  let listening!: (_ready: boolean) => void;
  const ready = new Promise<boolean>((done) => {
    listening = done;
  });
  log.api.onMessage.mockImplementationOnce((callback) => {
    log.listeners.add(callback);
    return Object.assign(() => log.listeners.delete(callback), { ready });
  });
  const { result } = renderHook(() => useLogLines(true, log.api));
  await Promise.resolve();
  expect(log.api.recent).not.toHaveBeenCalled();
  await act(async () => listening(true));
  await waitFor(() => expect(seqs(result.current.lines)).toEqual([1]));
  act(() => log.send([entry(2)]));
  expect(seqs(result.current.lines)).toEqual([1, 2]);
});

test('a rejected history read still flushes buffered live records and keeps receiving new ones', async () => {
  const log = fakeLogApi(() => []);
  let rejectRecent!: (_error: Error) => void;
  log.api.recent.mockImplementationOnce(
    () =>
      new Promise<LogEntry[]>((_, reject) => {
        rejectRecent = reject;
      }),
  );
  const { result } = renderHook(() => useLogLines(true, log.api));
  await waitFor(() => expect(log.api.recent).toHaveBeenCalledOnce());

  act(() => log.send([entry(5)]));
  expect(result.current.lines).toEqual([]);

  await act(async () => {
    rejectRecent(new Error('history unavailable'));
  });
  await waitFor(() => expect(seqs(result.current.lines)).toEqual([5]));

  act(() => log.send([entry(6)]));
  expect(seqs(result.current.lines)).toEqual([5, 6]);
});

test('subscribeLogActivity fires on live new batches and gap recovery, but stays quiet on history load, duplicates and clear', async () => {
  let history = [entry(1), entry(2)];
  const log = fakeLogApi(() => history);
  const onActivity = vi.fn();
  const unsubscribe = subscribeLogActivity(onActivity);
  try {
    const { result, unmount } = renderHook(() => useLogLines(true, log.api));
    await waitFor(() => expect(seqs(result.current.lines)).toEqual([1, 2]));
    expect(onActivity).not.toHaveBeenCalled();

    act(() => result.current.clear());
    expect(onActivity).not.toHaveBeenCalled();

    // Duplicate seq stays quiet.
    act(() => log.send([entry(2)]));
    expect(onActivity).not.toHaveBeenCalled();

    // Advancing seq fires once per batch.
    act(() => log.send([entry(3)]));
    expect(onActivity).toHaveBeenCalledTimes(1);

    act(() => log.send([entry(4), entry(5)]));
    expect(onActivity).toHaveBeenCalledTimes(2);

    // Gap recovery reloads missed records and still emits activity when seq advances.
    history = [entry(1), entry(2), entry(3), entry(4), entry(5), entry(6), entry(7)];
    act(() => log.send([entry(7)]));
    await waitFor(() => expect(seqs(result.current.lines)).toContain(7));
    expect(onActivity).toHaveBeenCalledTimes(3);

    unmount();
  } finally {
    unsubscribe();
  }
});
