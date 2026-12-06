import { afterEach, expect, test, vi } from 'vitest';
import { createTransferRouting } from '../../../src/features/transfers/createTransferRouting.ts';
import { makePane } from '../../../src/features/file-browser/panes/paneModel.ts';
import { tauriApi } from '../../../src/platform/tauriApi.ts';

const previous = window.api;
afterEach(() => {
  window.api = previous;
});

const localPane = (names: string[]) => ({
  ...makePane('a', 'local'),
  path: 'C:\\work',
  entries: names.map((name) => ({ name, isDirectory: false, size: 1 })),
});

const remotePane = () => ({
  ...makePane('b', 'remote'),
  status: 'connected' as const,
  path: '/upload',
  connectionId: 'session',
  protocol: 'sftp' as const,
});

test('a large selection is admitted in bounded batches instead of all at once', async () => {
  window.api = tauriApi;
  const releases = new Map<number, () => void>();
  const started: number[] = [];
  const runUpload = vi.fn(async (_id, _protocol, source: string) => {
    const index = Number(/file-(\d+)/.exec(source)![1]);
    started.push(index);
    if (index < 65) await new Promise<void>((resolve) => releases.set(index, resolve));
    return { ok: true };
  });
  const routing = createTransferRouting(
    {
      runLocalCopy: vi.fn(),
      runRecursive: vi.fn(),
      runUpload,
      runDownload: vi.fn(),
      runRemoteCopy: vi.fn(),
    },
    vi.fn(async (target) => ({ path: target.path, overwrite: false })),
    'ask',
    vi.fn(),
  );
  const names = Array.from({ length: 500 }, (_, index) => `file-${index}.txt`);

  const batch = routing.copyEntries({
    sourcePane: localPane(names),
    targetPane: remotePane(),
    names,
    move: false,
  });
  await vi.waitFor(() => expect(started).toHaveLength(64));
  expect(started).toEqual(Array.from({ length: 64 }, (_, index) => index));

  releases.get(63)!();
  await vi.waitFor(() => expect(started).toHaveLength(65));
  expect(started[64]).toBe(64);
  for (const release of releases.values()) release();

  const result = await batch;
  expect(runUpload).toHaveBeenCalledTimes(500);
  expect(result.items.map((item) => item.outcome)).toEqual(
    Array.from({ length: 500 }, () => 'copied'),
  );
});

test('a failed copy does not end the batch while another copy is still running', async () => {
  let releaseSecond = () => {};
  const held = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  let secondFinished = false;
  const copyFile = vi.fn(async (source: string) => {
    if (source.endsWith('first.txt')) return { ok: false, error: 'Copy denied' };
    await held;
    secondFinished = true;
    return { ok: true };
  });
  window.api = {
    ...tauriApi,
    fsLocal: {
      ...tauriApi.fsLocal,
      copyFile,
      validateCopy: async () => ({ ok: true }),
    },
  };
  const setError = vi.fn();
  const refreshTarget = vi.fn();
  const routing = createTransferRouting(
    {
      runLocalCopy: copyFile,
      runRecursive: vi.fn(),
      runUpload: vi.fn(),
      runDownload: vi.fn(),
      runRemoteCopy: vi.fn(),
    },
    vi.fn(async (target) => ({ path: target.path, overwrite: true })),
    'ask',
    setError,
  );

  const batch = routing.copyEntries({
    sourcePane: localPane(['first.txt', 'second.txt']),
    targetPane: { ...makePane('b', 'local'), path: 'C:\\target' },
    names: ['first.txt', 'second.txt'],
    move: false,
    refreshTarget,
    approval: {
      names: ['first.txt', 'second.txt'],
      overwrites: ['first.txt', 'second.txt'],
      copies: {},
    },
  });
  const settled = batch.then(() => 'done');

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(secondFinished).toBe(false);
  // Reporting the failure here, while a copy is still writing, would refresh the
  // pane and count the operation as over before it is.
  expect(await Promise.race([settled, Promise.resolve('pending')])).toBe('pending');
  expect(refreshTarget).not.toHaveBeenCalled();

  releaseSecond();
  expect(await settled).toBe('done');
  expect(secondFinished).toBe(true);
  expect((await batch).failed).toBe(1);
});

test('a copy the backend refuses before it starts is reported by its code, not the backend text', async () => {
  window.api = {
    ...tauriApi,
    fsLocal: {
      ...tauriApi.fsLocal,
      validateCopy: async () => ({
        ok: false,
        errorCode: 'linkNotFollowed',
        error: 'Refusing to traverse a symbolic link, junction, or reparse point',
      }),
    },
  };
  const runLocalCopy = vi.fn();
  const routing = createTransferRouting(
    {
      runLocalCopy,
      runRecursive: vi.fn(),
      runUpload: vi.fn(),
      runDownload: vi.fn(),
      runRemoteCopy: vi.fn(),
    },
    vi.fn(async (target) => ({ path: target.path, overwrite: true })),
    'ask',
    vi.fn(),
  );

  const batch = await routing.copyEntries({
    sourcePane: localPane(['link.txt']),
    targetPane: { ...makePane('b', 'local'), path: 'C:\target' },
    names: ['link.txt'],
    move: false,
    approval: { names: ['link.txt'], overwrites: ['link.txt'], copies: {} },
  });

  expect(runLocalCopy).not.toHaveBeenCalled();
  expect(batch.message).toContain("Links aren't followed.");
  expect(batch.message).not.toContain('Refusing to traverse');
});
