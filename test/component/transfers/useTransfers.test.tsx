import { readyUnsubscribe } from '../../../src/platform/ipcContracts.ts';
import { beforeEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setAsyncFailureSink } from '../../../src/shared/asyncFailure.ts';
import { friendlyError } from '../../../src/shared/errorMessages.ts';
import { act, renderHook } from '@testing-library/react';
import {
  adoptClosedConnections,
  getTransfersSnapshot,
  useTransfers,
} from '../../../src/features/transfers/index.ts';
import {
  beginTransferBatch,
  COMPLETED_RETENTION,
  flushTransferUpdates,
  getTransferRow,
  markConnectionDead,
  PENDING_TRANSFER_LIMIT,
  resetTransfersStoreForTests,
  setTransfersStore,
} from '../../../src/features/transfers/transferStore.ts';
import { tauriApi } from '../../../src/platform/tauriApi.ts';
import { useOverwriteApproval } from '../../../src/features/transfers/useOverwriteApproval.ts';
import { useFileClipboard } from '../../../src/features/file-browser/useFileClipboard.ts';
import { makeTab } from '../../../src/features/file-browser/panes/paneModel.ts';
import { ERROR_COALESCE_MS } from '../../../src/features/transfers/useTransferNotifications.ts';
import type {
  CommandResult,
  DragOutBatch,
  DragOutTransferStarted,
  TransferProgress,
} from '../../../src/platform/ipcContracts.ts';
import type {
  NameConflictDecision,
  NameConflictPromptOptions,
} from '../../../src/shared/paneContracts.ts';
import type { SiteProtocol } from '../../../src/shared/siteContracts.ts';
import type { RecursiveIntent, RecursiveReport } from '../../../src/platform/api/transfers.ts';
import type {
  TransferRow,
  TransferState,
  TransferStoreUpdater,
} from '../../../src/features/transfers/transferStore.ts';

type TransfersApi = ReturnType<typeof useTransfers>;

beforeEach(() => {
  // Retry isolation depends on distinct attempt IDs, unlike the shared UI fixture.
  vi.spyOn(crypto, 'randomUUID').mockImplementation(randomUUID);
});

const folderEntry = { name: 'folder', isDirectory: true, size: 0 };

for (const [agent, destination, parent] of [
  ['Linux', '/tmp/downloads/file.txt', '/tmp/downloads'],
  ['Linux', '/file.txt', '/'],
  ['Linux', '/tmp/downloads/file\\name.txt', '/tmp/downloads'],
  ['Macintosh', '/Users/test/downloads/file.txt', '/Users/test/downloads'],
  ['Windows', 'C:\\file.txt', 'C:\\'],
  ['Windows', 'C:/downloads/file.txt', 'C:\\downloads'],
] as const) {
  test(`overwrite checks use host path separators for ${agent} ${destination}`, async () => {
    const previousApi = window.api;
    const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent);
    const list = vi.fn().mockResolvedValue({ ok: true, entries: [] });
    window.api = { ...tauriApi, fsLocal: { ...tauriApi.fsLocal, list } };
    const { result, unmount } = renderHook(() => useOverwriteApproval({}, vi.fn()));
    try {
      assert.deepEqual(await result.current.approveTarget({ kind: 'local', path: destination }), {
        path: destination,
        overwrite: false,
      });
      assert.deepEqual(list.mock.calls, [[parent]]);
    } finally {
      unmount();
      window.api = previousApi;
      userAgent.mockRestore();
    }
  });
}

test('Ask confirms an existing file while Overwrite and Skip do not ask', async () => {
  const previousApi = window.api;
  window.api = {
    ...tauriApi,
    fsLocal: {
      ...tauriApi.fsLocal,
      list: vi.fn().mockResolvedValue({
        ok: true,
        path: 'C:\\target',
        entries: [{ name: 'file.txt', isDirectory: false }],
      }),
    },
  };
  try {
    for (const overwriteAction of ['ask', 'overwrite', 'skip'] as const) {
      const confirmOverwrite = vi.fn().mockResolvedValue({ action: 'overwrite' });
      const { result, unmount } = renderHook(() =>
        useOverwriteApproval({ overwriteAction, confirmOverwrite }, vi.fn()),
      );
      const approved = await result.current.approveTarget({
        kind: 'local',
        path: 'C:\\target\\file.txt',
      });
      assert.equal(confirmOverwrite.mock.calls.length, overwriteAction === 'ask' ? 1 : 0);
      assert.deepEqual(
        approved,
        overwriteAction === 'skip' ? null : { path: 'C:\\target\\file.txt', overwrite: true },
      );
      unmount();
    }
  } finally {
    window.api = previousApi;
  }
});

test('overwrite checks share in-flight listings, preserve conflicts and refresh on the next operation', async () => {
  const previousApi = window.api;
  const first = createDeferred<Awaited<ReturnType<typeof tauriApi.session.list>>>();
  const list = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue({
      ok: true,
      entries: [{ name: 'file1', isDirectory: false }],
    });
  window.api = { ...tauriApi, session: { ...tauriApi.session, list } };
  const confirm = vi.fn().mockResolvedValue({ action: 'overwrite' });
  const { result, unmount } = renderHook(() =>
    useOverwriteApproval({ confirmOverwrite: confirm }, vi.fn()),
  );
  try {
    const checks = Array.from({ length: 8 }, (_, index) =>
      result.current.approveTarget({
        kind: 'remote',
        connectionId: 'ftp',
        path: '/' + (index === 0 ? 'Folder' : `file${index}`),
      }),
    );
    assert.equal(list.mock.calls.length, 1);
    first.resolve({ ok: true, entries: [{ name: 'Folder', isDirectory: true }] });
    assert.deepEqual(
      (await Promise.all(checks)).map((approval) => approval?.overwrite),
      [true, false, false, false, false, false, false, false],
    );
    assert.equal(confirm.mock.calls.length, 1);
    assert.equal(confirm.mock.calls[0]?.[0], '/Folder');
    assert.deepEqual(
      await result.current.approveTarget({ kind: 'remote', connectionId: 'ftp', path: '/file1' }),
      { path: '/file1', overwrite: true },
    );
    assert.equal(list.mock.calls.length, 2);
    assert.equal(confirm.mock.calls.length, 2);
  } finally {
    unmount();
    window.api = previousApi;
  }
});

test('listing sharing isolates sessions and folders and retries rejected requests', async () => {
  const previousApi = window.api;
  const failure = createDeferred<Awaited<ReturnType<typeof tauriApi.session.list>>>();
  const list = vi.fn().mockReturnValue(failure.promise);
  window.api = { ...tauriApi, session: { ...tauriApi.session, list } };
  const { result, unmount } = renderHook(() => useOverwriteApproval({}, vi.fn()));
  try {
    const targets = [
      { kind: 'remote' as const, connectionId: 'one', path: '/file' },
      { kind: 'remote' as const, connectionId: 'one', path: '/other' },
      { kind: 'remote' as const, connectionId: 'two', path: '/file' },
      { kind: 'remote' as const, connectionId: 'one', path: '/sub/file' },
    ];
    const checks = Promise.allSettled(
      targets.map((target) => result.current.approveTarget(target)),
    );
    assert.equal(list.mock.calls.length, 3);
    failure.resolve(Promise.reject(new Error('Connection lost')));
    assert.ok((await checks).every((check) => check.status === 'rejected'));
    list.mockResolvedValue({ ok: true, entries: [] });
    assert.deepEqual(await result.current.approveTarget(targets[0]!), {
      path: '/file',
      overwrite: false,
    });
    assert.equal(list.mock.calls.length, 4);
  } finally {
    unmount();
    window.api = previousApi;
  }
});

test('dropping a folder and seven files performs one destination listing', async () => {
  await withHarness(async ({ getApi, mockApi, calls, errors }) => {
    const listing = createDeferred<Awaited<ReturnType<typeof tauriApi.session.list>>>();
    const list = vi.fn().mockReturnValue(listing.promise);
    mockApi.session.list = list;
    mockApi._nextUpload.resolve({ ok: true });
    const recursive = vi
      .fn()
      .mockResolvedValue({ ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] });
    mockApi.transfer.recursive = recursive;
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = getApi().handleOsDropFiles(
        {
          kind: 'remote',
          status: 'connected',
          connectionId: 'ftp',
          protocol: 'ftp',
          path: '/',
          entries: [],
        },
        Array.from({ length: 8 }, (_, index) => {
          const name = index === 0 ? 'Folder' : `file${index}`;
          return { name, path: `C:\\source\\${name}`, isDirectory: index === 0, size: 1 };
        }),
      );
    });
    assert.equal(list.mock.calls.length, 1);
    await act(async () => {
      listing.resolve({ ok: true, entries: [] });
      await pending;
    });
    assert.equal(list.mock.calls.length, 1);
    assert.equal(calls.upload.length, 7);
    assert.equal(recursive.mock.calls.length, 1);
    assert.deepEqual(errors, []);
  });
});

test('waiting folders can pause, resume and stop before backend dispatch', async () => {
  await withHarness(async ({ getApi, mockApi, getSnapshot }) => {
    const folder = createDeferred<RecursiveReport>();
    const intents: RecursiveIntent[] = [];
    mockApi.transfer.recursive = (intent) => {
      intents.push(intent);
      return folder.promise;
    };
    const entries = Array.from({ length: 20 }, (_, i) => ({ ...folderEntry, name: `folder${i}` }));
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = getApi().copyEntries({
        ...localFolderMove(),
        move: false,
        sourcePane: { ...localFolderMove().sourcePane, entries },
        names: entries.map((entry) => entry.name),
      });
    });
    assert.equal(Object.keys(getSnapshot()).length, 20);
    assert.equal(intents.length, 2);
    const rows = Object.values(getSnapshot());
    const paused = rows[19]!;
    const stopped = rows[18]!;
    await act(async () => {
      await getApi().pauseTransfer(paused.id);
      await getApi().stopTransfer(stopped.id);
    });
    assert.equal(getSnapshot()[paused.id]?.status, 'paused');
    assert.equal(getSnapshot()[stopped.id]?.status, 'stopped');
    let retry!: Promise<void>;
    await act(async () => {
      retry = getApi().retryTransfer(paused.id);
      folder.resolve({ ok: true, outcome: 'complete', scanned: 1, completed: 0, errors: [] });
      await Promise.all([pending, retry]);
    });
    assert.equal(intents.length, 19);
    assert.ok(intents.every((intent) => intent.resumeFrom === undefined));
    assert.equal(getSnapshot()[paused.id]?.status, 'done');
    assert.equal(getSnapshot()[stopped.id]?.status, 'stopped');
  });
});

test('all protocols queue the whole selection while folder and file commands remain pending', async () => {
  await withHarness(async ({ getApi, mockApi, calls, getSnapshot, emitProgress }) => {
    const folder = createDeferred<RecursiveReport>();
    mockApi.transfer.recursive = () => folder.promise;
    const entries = [
      folderEntry,
      ...Array.from({ length: 12 }, (_, i) => ({
        name: `file${i}.txt`,
        isDirectory: false,
        size: 2048,
      })),
    ];
    const pending: Promise<unknown>[] = [];
    await act(async () => {
      for (const protocol of ['ftp', 'sftp', 'webdav'] as const) {
        pending.push(
          getApi().copyEntries({
            ...localFolderMove(),
            move: false,
            sourcePane: { ...localFolderMove().sourcePane, entries },
            targetPane: {
              kind: 'remote',
              status: 'connected',
              connectionId: protocol,
              protocol,
              path: '/',
              entries: [],
            },
            names: entries.map((entry) => entry.name),
          }),
        );
      }
    });
    assert.equal(calls.upload.length, 36);
    assert.equal(Object.keys(getSnapshot()).length, 39);
    assert.ok(Object.values(getSnapshot()).every((row) => row.status === 'queued'));
    const row = Object.values(getSnapshot()).find((row) => row.direction === 'recursive')!;
    await act(async () => {
      emitProgress({ id: row.attemptId!, connectionId: 'ftp', status: 'progress', bytes: 1 });
    });
    assert.equal(getSnapshot()[row.id]?.status, 'progress');
    await act(async () => {
      folder.resolve({ ok: true, outcome: 'complete', scanned: 1, completed: 0, errors: [] });
      mockApi._nextUpload.resolve({ ok: true });
      await Promise.all(pending);
    });
    assert.ok(Object.values(getSnapshot()).every((row) => row.status === 'done'));
  });
});
function localFolderMove(): Parameters<TransfersApi['copyEntries']>[0] {
  return {
    sourcePane: {
      kind: 'local',
      status: 'connected',
      connectionId: null,
      protocol: null,
      path: 'C:\\source',
      entries: [folderEntry],
    },
    targetPane: {
      kind: 'local',
      status: 'connected',
      connectionId: null,
      protocol: null,
      path: 'C:\\target',
      entries: [],
    },
    names: ['folder'],
    move: true,
  };
}

test('recursive failures preserve backend diagnostics without renderer deletion', async () => {
  for (const reason of [
    'Access denied',
    'Depth budget exceeded',
    'Nested mkdir denied',
    'Destination is inside source',
  ]) {
    await withHarness(async ({ getApi, mockApi, calls, errors, getSnapshot }) => {
      mockApi.transfer.recursive = async (intent) => {
        assert.equal(intent.moving, true);
        assert.equal(intent.source.kind, 'local');
        return {
          ok: false,
          outcome: 'failed',
          scanned: 0,
          completed: 0,
          errors: [{ message: intent.source.path + ': ' + reason }],
        };
      };
      await act(async () => {
        await getApi().copyEntries(localFolderMove());
      });
      assert.equal(calls.fsLocalDelete.length, 0);
      assert.equal(errors.length, 1);
      assert.ok(errors[0]!.includes(reason));
      assert.equal(Object.values(getSnapshot())[0]?.status, 'error');
    });
  }
});

test('a failure a retry got through takes its message out of the banner', async () => {
  const withdrawn: string[] = [];
  await withHarness(
    async ({ getApi, mockApi, errors, getSnapshot }) => {
      let ok = false;
      mockApi.transfer.recursive = async () =>
        ok
          ? { ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] }
          : {
              ok: false,
              outcome: 'failed',
              scanned: 0,
              completed: 0,
              errors: [{ message: 'full' }],
            };
      await act(async () => {
        await getApi().copyEntries({ ...localFolderMove(), move: false });
      });
      assert.equal(errors.length, 1);
      assert.deepEqual(withdrawn, []);
      ok = true;
      const row = Object.values(getSnapshot())[0]!;
      await act(async () => {
        await getApi().retryTransfer(row.id);
      });
      assert.equal(getSnapshot()[row.id]?.status, 'done');
      assert.deepEqual(withdrawn, errors);
    },
    { withdrawErrorMessage: (message) => withdrawn.push(message) },
  );
});

test('a successful empty-folder move is completed entirely by the backend', async () => {
  await withHarness(async ({ getApi, mockApi, calls, errors, getSnapshot }) => {
    mockApi.transfer.recursive = async () => ({
      ok: true,
      outcome: 'complete',
      scanned: 1,
      completed: 0,
      errors: [],
    });
    mockApi.fsLocal.mkdir = async () => {
      throw new Error('renderer must not create manifest directories');
    };
    await act(async () => {
      await getApi().copyEntries(localFolderMove());
    });
    assert.equal(calls.fsLocalDelete.length, 0);
    assert.deepEqual(errors, []);
    assert.equal(Object.values(getSnapshot())[0]?.status, 'done');
  });
});

test('a rejected recursive IPC settles its row instead of leaving progress active', async () => {
  await withHarness(async ({ getApi, mockApi, getSnapshot }) => {
    mockApi.transfer.recursive = async () => {
      throw new Error('IPC unavailable');
    };
    await act(async () => {
      await getApi().copyEntries(localFolderMove());
    });
    const row = Object.values(getSnapshot())[0]!;
    assert.equal(row.status, 'error');
    assert.match(row.errorMessage!, /IPC unavailable/);
  });
});

test('folder upload, download and relay submit endpoint intent without per-file IPC', async () => {
  for (const direction of ['upload', 'download', 'relay']) {
    await withHarness(async ({ getApi, mockApi, calls, errors, getSnapshot }) => {
      let submitted = false;
      mockApi.transfer.recursive = async (intent) => {
        submitted = true;
        assert.equal(intent.source.kind, direction === 'upload' ? 'local' : 'remote');
        assert.equal(intent.target.kind, direction === 'download' ? 'local' : 'remote');
        return {
          ok: false,
          outcome: 'partial',
          scanned: 5,
          completed: 1,
          errors: [{ message: 'folder: Nested mkdir denied' }],
        };
      };
      const options = { ...localFolderMove(), move: false };
      if (direction !== 'upload')
        options.sourcePane = {
          ...options.sourcePane,
          kind: 'remote',
          connectionId: 'source',
          protocol: 'sftp',
          path: '/source',
        };
      if (direction !== 'download')
        options.targetPane = {
          ...options.targetPane,
          kind: 'remote',
          connectionId: 'target',
          protocol: 'sftp',
          path: '/target',
        };
      await act(async () => {
        await getApi().copyEntries(options);
      });
      assert.ok(submitted);
      assert.equal(calls.fsLocalDelete.length + calls.sessionDelete.length, 0);
      assert.equal(calls.upload.length + calls.download.length, 0);
      const row = Object.values(getSnapshot())[0];
      assert.equal(
        row?.direction === 'recursive' ? row.targetProtocol : null,
        direction === 'download' ? undefined : 'sftp',
        'the row keeps the protocol that decides whether it can pause',
      );
      assert.match(errors[0]!, /Nested mkdir denied/);
    });
  }
});

test('a move between different endpoints touches nothing, for files and folders', async () => {
  const remote = (connectionId: string) => ({
    kind: 'remote' as const,
    status: 'connected' as const,
    connectionId,
    protocol: 'sftp' as const,
    path: '/dir',
    entries: [folderEntry, { name: 'file.txt', isDirectory: false, size: 3 }],
  });
  const local = {
    ...localFolderMove().sourcePane,
    entries: [folderEntry, { name: 'file.txt', isDirectory: false, size: 3 }],
  };
  for (const [sourcePane, targetPane] of [
    [local, remote('a')],
    [remote('a'), local],
    [remote('a'), remote('b')],
  ] as const) {
    for (const names of [['folder'], ['file.txt'], ['folder', 'file.txt']]) {
      await withHarness(async ({ getApi, mockApi, calls, errors }) => {
        let submitted = false;
        mockApi.transfer.recursive = async () => {
          submitted = true;
          return { ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] };
        };
        await act(async () => {
          await getApi().copyEntries({ sourcePane, targetPane, names, move: true });
        });
        assert.equal(submitted, false);
        assert.equal(calls.upload.length + calls.download.length, 0);
        assert.equal(calls.fsLocalDelete.length + calls.sessionDelete.length, 0);
        assert.match(errors[0]!, /moved only within/);
      });
    }
  }
});

test('recursive cancellation waits for the backend report and rejects immediate retry', async () => {
  await withHarness(async ({ getApi, mockApi, getSnapshot }) => {
    const pending = createDeferred<Awaited<ReturnType<typeof mockApi.transfer.recursive>>>();
    let cancelled = '';
    mockApi.transfer.recursive = () => pending.promise;
    mockApi.transfer.cancelRecursive = async (id) => {
      cancelled = id;
    };
    let running: Promise<unknown>;
    await act(async () => {
      running = getApi().copyEntries(localFolderMove());
      await Promise.resolve();
    });
    const row = Object.values(getSnapshot())[0]!;
    await act(async () => {
      await getApi().stopTransfer(row.id);
      await getApi().retryTransfer(row.id);
    });
    assert.equal(cancelled, row.attemptId);
    assert.equal(getSnapshot()[row.id]?.status, 'cancelling');
    await act(async () => {
      pending.resolve({ ok: false, outcome: 'partial', scanned: 1, completed: 0, errors: [] });
      await running;
    });
    assert.equal(getSnapshot()[row.id]?.status, 'stopped');
  });
});

const pausedWalkReport: RecursiveReport = {
  ok: false,
  outcome: 'partial',
  scanned: 3,
  completed: 1,
  paused: true,
  errors: [{ message: 'Recursive operation cancelled', code: 'cancelled' }],
};

/** Starts a folder walk the test finishes by hand, and pauses it once running. */
async function startAndPauseWalk({ getApi, mockApi, getSnapshot }: HarnessContext) {
  const walk = createDeferred<RecursiveReport>();
  const submitted: RecursiveIntent[] = [];
  const cancels: Array<[string, string | undefined]> = [];
  mockApi.transfer.recursive = (intent) => {
    submitted.push(intent);
    return walk.promise;
  };
  mockApi.transfer.cancelRecursive = async (id, intent) => {
    cancels.push([id, intent]);
  };
  let running!: Promise<unknown>;
  await act(async () => {
    running = getApi().copyEntries(localFolderMove());
    await Promise.resolve();
  });
  const row = Object.values(getSnapshot())[0]!;
  await act(async () => {
    await getApi().pauseTransfer(row.id);
  });
  return { row, walk, running, submitted, cancels };
}

test('a refused backend pause becomes an error and retries without a missing journal', async () => {
  await withHarness(async (context) => {
    const failures: unknown[] = [];
    const release = setAsyncFailureSink((error) => failures.push(error));
    try {
      const { row, walk, running, submitted } = await startAndPauseWalk(context);
      const cleanup = {
        code: 'cleanupIncomplete',
        message: 'Pause budget exhausted; results retained',
      };
      await act(async () => {
        walk.resolve({
          ...pausedWalkReport,
          paused: false,
          errors: [cleanup],
        });
        await running;
      });
      assert.deepEqual(failures, [cleanup]);
      assert.equal(context.getSnapshot()[row.id]?.status, 'error');
      context.mockApi.transfer.recursive = async (intent) => {
        submitted.push(intent);
        return { ok: true, outcome: 'complete', scanned: 3, completed: 3, errors: [] };
      };
      await act(async () => {
        await context.getApi().retryTransfer(row.id);
      });
      assert.equal(submitted[1]?.resumeFrom, undefined);
    } finally {
      release();
    }
  });
});

test('a paused folder walk resumes from the attempt that kept its journal', async () => {
  await withHarness(async (context) => {
    const { getApi, getSnapshot, mockApi } = context;
    const { row, walk, running, submitted, cancels } = await startAndPauseWalk(context);
    assert.deepEqual(cancels, [[row.attemptId, 'pause']]);
    await act(async () => {
      walk.resolve(pausedWalkReport);
      await running;
    });
    assert.equal(getSnapshot()[row.id]?.status, 'paused');
    mockApi.transfer.recursive = async (intent) => {
      submitted.push(intent);
      return { ok: true, outcome: 'complete', scanned: 3, completed: 3, errors: [] };
    };
    await act(async () => {
      await getApi().retryTransfer(row.id);
    });
    assert.equal(submitted[0]?.resumeFrom, undefined);
    assert.equal(submitted[1]?.resumeFrom, row.attemptId);
    assert.notEqual(submitted[1]?.id, row.attemptId);
    assert.equal(getSnapshot()[row.id]?.status, 'done');
  });
});

for (const targetKind of ['local', 'remote'] as const) {
  for (const decision of ['approve', 'mergeSkip', 'copy', 'decline', 'stop'] as const) {
    test(`restarting a stopped ${targetKind} folder checks merge consent (${decision})`, async () => {
      const answer = createDeferred<NameConflictDecision>();
      const confirmOverwrite = vi.fn(
        (_path: string, _remaining: number, _options?: NameConflictPromptOptions) => answer.promise,
      );
      await withHarness(
        async ({ getApi, getSnapshot, mockApi, emitProgress }) => {
          const first = createDeferred<RecursiveReport>();
          const retry = createDeferred<RecursiveReport>();
          const recursive = vi
            .fn()
            .mockImplementationOnce(() => first.promise)
            .mockImplementation(() => retry.promise);
          mockApi.transfer.recursive = recursive;
          const options = localFolderMove();
          if (targetKind === 'remote') {
            options.move = false;
            options.targetPane = {
              ...options.targetPane,
              kind: 'remote',
              path: '/target',
              connectionId: 'c1',
              protocol: 'sftp',
            };
          }
          let running!: Promise<unknown>;
          await act(async () => {
            running = getApi().copyEntries(options);
            await Promise.resolve();
          });
          const row = Object.values(getSnapshot())[0]!;
          act(() => {
            emitProgress({
              id: row.attemptId!,
              connectionId: 'c1',
              status: 'progress',
              bytes: 40,
              total: 100,
            });
            flushTransferUpdates();
          });
          await act(async () => {
            await getApi().stopTransfer(row.id);
            first.resolve({ ...pausedWalkReport, paused: false });
            await running;
          });
          const listing = async (path = '') => ({
            ok: true as const,
            path,
            entries: [folderEntry],
          });
          mockApi.fsLocal.list = listing;
          mockApi.session.list = listing;
          let restarting!: Promise<void>;
          await act(async () => {
            restarting = getApi().retryTransfer(row.id);
            await Promise.resolve();
          });
          try {
            assert.equal(
              confirmOverwrite.mock.calls.length,
              1,
              'files left by Stop need fresh merge consent',
            );
            assert.deepEqual(confirmOverwrite.mock.calls[0]?.[2], {
              kind: 'folder',
              source: { path: 'C:\\source\\folder' },
              destination: {
                path: targetKind === 'remote' ? '/target/folder' : 'C:\\target\\folder',
              },
            });
            assert.equal(recursive.mock.calls.length, 1, 'no upload starts before consent');
            assert.equal(getSnapshot()[row.id]?.bytes, 0, 'a fresh attempt starts at zero once');
            if (decision === 'stop') await act(() => getApi().stopTransfer(row.id));
            await act(async () => {
              answer.resolve({
                action:
                  decision === 'decline'
                    ? 'skip'
                    : decision === 'mergeSkip'
                      ? 'mergeSkip'
                      : decision === 'copy'
                        ? 'copy'
                        : 'overwrite',
              });
              await Promise.resolve();
            });
            if (decision === 'approve' || decision === 'mergeSkip' || decision === 'copy') {
              const submitted = recursive.mock.calls[1]![0] as RecursiveIntent;
              assert.equal(submitted.overwrite, decision === 'approve');
              assert.equal(submitted.skipExisting, decision === 'mergeSkip');
              assert.equal(submitted.resumeFrom, undefined);
              assert.notEqual(submitted.id, row.attemptId);
              if (decision === 'copy') {
                assert.equal(
                  submitted.target.path,
                  targetKind === 'local' ? 'C:\\target\\folder (copy)' : '/target/folder (copy)',
                );
              }
              const updated = getSnapshot()[row.id];
              assert.equal(
                updated?.direction === 'recursive' && updated.intent.overwrite,
                decision === 'approve',
              );
              assert.equal(
                updated?.direction === 'recursive' && updated.intent.skipExisting,
                decision === 'mergeSkip',
              );
            } else {
              assert.equal(
                recursive.mock.calls.length,
                1,
                'decline or Stop never sends the folder',
              );
            }
          } finally {
            await act(async () => {
              answer.resolve({ action: 'skip' });
              retry.resolve({
                ok: true,
                outcome: 'complete',
                scanned: 3,
                completed: 2,
                errors: [],
              });
              await restarting;
            });
          }
          assert.equal(
            getSnapshot()[row.id]?.status,
            decision === 'decline' || decision === 'stop' ? 'stopped' : 'done',
          );
        },
        { confirmOverwrite },
      );
    });
  }
}

test('a running folder walk lists its target again as it puts entries in place', async () => {
  await withHarness(async ({ getApi, mockApi, emitProgress }) => {
    const walk = createDeferred<RecursiveReport>();
    let attemptId = '';
    mockApi.transfer.recursive = (intent) => {
      attemptId = intent.id;
      return walk.promise;
    };
    let refreshed = 0;
    let running!: Promise<unknown>;
    await act(async () => {
      running = getApi().copyEntries({
        ...localFolderMove(),
        refreshTarget: () => {
          refreshed += 1;
        },
      });
      await Promise.resolve();
    });
    const report = async (landed: number) => {
      await act(async () => {
        emitProgress({ id: attemptId, connectionId: '', status: 'progress', total: 10, landed });
        flushTransferUpdates();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    await report(1);
    assert.equal(refreshed, 1, 'the folder shows up as soon as the walk makes it');
    await report(1);
    assert.equal(refreshed, 1, 'nothing new landed, so nothing is listed again');
    await report(2);
    assert.equal(refreshed, 1, 'listings are spaced out');
    await act(async () => {
      walk.resolve({ ok: true, outcome: 'complete', scanned: 3, completed: 1, errors: [] });
      await running;
    });
    // Only the listing the finished walk asks for; the spaced-out one is dropped.
    assert.equal(refreshed, 2);
  });
});

test('a folder walk row says queued while its next file waits, keeping its numbers', async () => {
  await withHarness(async ({ getApi, getSnapshot, mockApi, emitProgress }) => {
    const walk = createDeferred<RecursiveReport>();
    let attemptId = '';
    mockApi.transfer.recursive = (intent) => {
      attemptId = intent.id;
      return walk.promise;
    };
    let running!: Promise<unknown>;
    await act(async () => {
      running = getApi().copyEntries(localFolderMove());
      await Promise.resolve();
    });
    const shown = () => {
      const row = Object.values(getSnapshot()).find((item) => item.attemptId === attemptId)!;
      return [row.status, row.bytes, row.total];
    };
    const report = (payload: Pick<TransferProgress, 'status' | 'bytes' | 'total'>) =>
      act(() => {
        emitProgress({ id: attemptId, connectionId: '', ...payload });
        flushTransferUpdates();
      });
    report({ status: 'progress', bytes: 4, total: 10 });
    assert.deepEqual(shown(), ['progress', 4, 10]);
    report({ status: 'queued' });
    assert.deepEqual(shown(), ['queued', 4, 10]);
    report({ status: 'progress' });
    assert.deepEqual(shown(), ['progress', 4, 10]);
    await act(async () => {
      walk.resolve({ ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] });
      await running;
    });
  });
});

test('stopping a paused folder walk takes back what it kept, reading cancelling meanwhile', async () => {
  await withHarness(async (context) => {
    const { getApi, getSnapshot, mockApi } = context;
    const { row, walk, running } = await startAndPauseWalk(context);
    await act(async () => {
      walk.resolve(pausedWalkReport);
      await running;
    });
    const discard = createDeferred<unknown>();
    const discarded: string[] = [];
    mockApi.transfer.discardRecursive = (id) => {
      discarded.push(id);
      return discard.promise;
    };
    let stopping!: Promise<void>;
    await act(async () => {
      stopping = getApi().stopTransfer(row.id);
      await Promise.resolve();
    });
    assert.deepEqual(discarded, [row.attemptId]);
    assert.equal(getSnapshot()[row.id]?.status, 'cancelling');
    await act(async () => {
      discard.resolve(undefined);
      await stopping;
    });
    assert.equal(getSnapshot()[row.id]?.status, 'stopped');
  });
});

test('a stopped folder walk surfaces incomplete cleanup instead of hiding it as cancellation', async () => {
  await withHarness(async (context) => {
    const failures: unknown[] = [];
    const release = setAsyncFailureSink((error) => failures.push(error));
    try {
      const { row, walk, running } = await startAndPauseWalk(context);
      await act(async () => {
        await context.getApi().stopTransfer(row.id);
      });
      const cleanup = { code: 'cleanupIncomplete', message: 'Unverified destination retained' };
      await act(async () => {
        walk.resolve({
          ...pausedWalkReport,
          paused: false,
          errors: [...pausedWalkReport.errors, cleanup],
        });
        await running;
      });
      assert.deepEqual(failures, [cleanup]);
      assert.equal(context.getSnapshot()[row.id]?.status, 'stopped');
    } finally {
      release();
    }
  });
});

test('paused folder cleanup failure rejects Stop and leaves no cancelling row', async () => {
  await withHarness(async (context) => {
    const { row, walk, running } = await startAndPauseWalk(context);
    await act(async () => {
      walk.resolve(pausedWalkReport);
      await running;
    });
    const cleanup = { code: 'cleanupIncomplete', message: 'Unverified destination retained' };
    context.mockApi.transfer.discardRecursive = async () => {
      throw cleanup;
    };
    await act(async () => {
      await assert.rejects(context.getApi().stopTransfer(row.id), (error) => error === cleanup);
    });
    assert.equal(context.getSnapshot()[row.id]?.status, 'stopped');
  });
});

test('a stop that overtakes a pause still takes the folder walk back', async () => {
  await withHarness(async (context) => {
    const { getApi, getSnapshot, mockApi } = context;
    const { row, walk, running, cancels } = await startAndPauseWalk(context);
    const discarded: string[] = [];
    mockApi.transfer.discardRecursive = async (id) => {
      discarded.push(id);
    };
    await act(async () => {
      await getApi().stopTransfer(row.id);
    });
    assert.deepEqual(cancels, [
      [row.attemptId, 'pause'],
      [row.attemptId, 'stop'],
    ]);
    // The backend had already kept its journal by the time the stop landed.
    await act(async () => {
      walk.resolve(pausedWalkReport);
      await running;
    });
    assert.deepEqual(discarded, [row.attemptId]);
    assert.equal(getSnapshot()[row.id]?.status, 'stopped');
  });
});

test('stopping queued and active uploads never requests deletion of the destination', async () => {
  for (const active of [false, true]) {
    await withHarness(async ({ getApi, getSnapshot, mockApi, calls, emitProgress }) => {
      const { id, runPromise } = await startStuckUpload(getApi, getSnapshot);
      if (active)
        act(() =>
          emitProgress({
            id: getSnapshot()[id]!.attemptId!,
            connectionId: 'c1',
            status: 'progress',
            bytes: 1,
            total: 10,
          }),
        );
      assert.equal(getSnapshot()[id]?.status, active ? 'progress' : 'queued');
      await act(async () => {
        await getApi().stopTransfer(id);
      });
      mockApi._nextUpload.resolve({ ok: false, errorCode: 'cancelled' });
      await act(async () => {
        await runPromise;
      });
      assert.equal(calls.sessionDelete.length, 0);
    });
  }
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (_value: T | PromiseLike<T>) => void;
}

interface UploadCall {
  connectionId: string;
  id: string;
  localFile: string;
  remoteTarget: string;
  resume: boolean;
  overwrite: boolean | undefined;
}
interface DownloadCall {
  connectionId: string;
  id: string;
  remoteFile: string;
  localTarget: string;
  resume: boolean;
}
interface MockCalls {
  upload: UploadCall[];
  download: DownloadCall[];
  cancel: Array<{ connectionId: string; id: string; intent: 'pause' | 'stop' }>;
  sessionDelete: Array<{ connectionId: string; path: string; isDir: boolean }>;
  fsLocalDelete: Array<{ path: string }>;
  notifyTransfersComplete: Array<
    Parameters<Window['api']['notifications']['transfersComplete']>[0]
  >;
}
interface MockApi {
  _nextUpload: Deferred<CommandResult>;
  _nextDownload: Deferred<CommandResult>;
  transfer: Window['api']['transfer'];
  session: Window['api']['session'];
  fsLocal: Window['api']['fsLocal'];
  notifications: Window['api']['notifications'];
}
interface HarnessContext {
  getApi: () => TransfersApi;
  getSnapshot: () => TransferState;
  setSnapshot: (_updater: TransferStoreUpdater) => void;
  mockApi: MockApi;
  calls: MockCalls;
  errors: string[];
  emitProgress: (_payload: TransferProgress) => void;
  emitDragOutStarted: (_payload: DragOutTransferStarted) => void;
  emitDragOutBatch: (_payload: DragOutBatch) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve'];
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function resolvedDeferred<T>(value: T): Deferred<T> {
  const deferred = createDeferred<T>();
  deferred.resolve(value);
  return deferred;
}

/** Restates the row the caller just put in the store, so the spread below has one. */
function withStatus(row: TransferRow | undefined, status: TransferRow['status']): TransferRow {
  if (!row) throw new Error('expected the transfer row to be in the store');
  return { ...row, status };
}

function makeTransferRow(
  overrides: Partial<TransferRow> & Pick<TransferRow, 'id' | 'direction' | 'name' | 'status'>,
): TransferRow {
  const row = {
    bytes: 0,
    startedAt: 1,
    connectionId: '',
    sourceConnectionId: '',
    targetConnectionId: '',
    localFile: '',
    remoteFile: '',
    localTarget: '',
    remoteTarget: '',
    sourcePath: '',
    protocol: 'ftp' as const,
    ...overrides,
  };
  if (row.direction === 'copy') return { ...row, direction: 'copy', dragOut: false };
  if (row.direction === 'up') return { ...row, direction: 'up', dragOut: false };
  return { ...row, direction: 'down' };
}

function makeMockApi() {
  const calls: MockCalls = {
    upload: [],
    download: [],
    cancel: [],
    sessionDelete: [],
    fsLocalDelete: [],
    notifyTransfersComplete: [],
  };
  let progressListener: ((_payload: TransferProgress) => void) | null = null;
  let dragOutListener: ((_payload: DragOutTransferStarted) => void) | null = null;
  let dragOutBatchListener: ((_payload: DragOutBatch) => void) | null = null;
  const api: MockApi = {
    _nextUpload: createDeferred<CommandResult>(),
    _nextDownload: createDeferred<CommandResult>(),
    transfer: {
      ...tauriApi.transfer,
      onProgress: (cb: (_payload: TransferProgress) => void) => {
        progressListener = cb;
        return readyUnsubscribe(() => {
          progressListener = null;
        });
      },
      onDragOutStarted: (cb: (_payload: DragOutTransferStarted) => void) => {
        dragOutListener = cb;
        return readyUnsubscribe(() => {
          dragOutListener = null;
        });
      },
      onDragOutBatch: (cb: (_payload: DragOutBatch) => void) => {
        dragOutBatchListener = cb;
        return readyUnsubscribe(() => {
          dragOutBatchListener = null;
        });
      },
      checkResumable: async () => null,
      upload: (connectionId, id, localFile, remoteTarget, resume, overwrite) => {
        calls.upload.push({ connectionId, id, localFile, remoteTarget, resume, overwrite });
        return api._nextUpload.promise;
      },
      download: (connectionId, id, remoteFile, localTarget, resume) => {
        calls.download.push({ connectionId, id, remoteFile, localTarget, resume });
        return api._nextDownload.promise;
      },
      cancel: (connectionId, id, intent) => {
        calls.cancel.push({ connectionId, id, intent });
        return Promise.resolve({ ok: true });
      },
    },
    session: {
      ...tauriApi.session,
      list: async () => ({ ok: true, entries: [] }),
      fileMtime: async () => null,
      delete: (connectionId, path, isDir) => {
        calls.sessionDelete.push({ connectionId, path, isDir });
        return Promise.resolve({ ok: true });
      },
    },
    fsLocal: {
      ...tauriApi.fsLocal,
      list: async (path = '') => ({ ok: true, path, entries: [] }),
      delete: (path) => {
        calls.fsLocalDelete.push({ path });
        return Promise.resolve({ ok: true });
      },
    },
    notifications: {
      ...tauriApi.notifications,
      transfersComplete: (summary) => {
        calls.notifyTransfersComplete.push(summary);
        return Promise.resolve({ ok: true });
      },
    },
  };
  return {
    api,
    calls,
    emitProgress: (payload: TransferProgress) => progressListener?.(payload),
    emitDragOutStarted: (payload: DragOutTransferStarted) => dragOutListener?.(payload),
    emitDragOutBatch: (payload: DragOutBatch) => dragOutBatchListener?.(payload),
  };
}

async function withHarness(
  fn: (_context: HarnessContext) => Promise<void>,
  options: Partial<Parameters<typeof useTransfers>[0]> = {},
) {
  // A full reset, not just an empty state: dead-connection marks and the
  // attempt/target indexes are module state too, and 'c1'-style fixture ids
  // get reused across tests in this file, unlike real connection ids.
  resetTransfersStoreForTests();
  const { api: mockApi, calls, emitProgress, emitDragOutStarted, emitDragOutBatch } = makeMockApi();
  const previousApi = window.api;
  window.api = {
    ...tauriApi,
    transfer: mockApi.transfer,
    session: mockApi.session,
    fsLocal: mockApi.fsLocal,
    notifications: mockApi.notifications,
  };

  const errors: string[] = [];
  const { result, unmount } = renderHook(() =>
    useTransfers({
      confirmOverwrite: async () => ({ action: 'overwrite' }),
      ...options,
      setErrorMessage: (message) => {
        if (message) errors.push(message);
      },
    }),
  );

  try {
    await fn({
      getApi: () => result.current,
      getSnapshot: getTransfersSnapshot,
      setSnapshot: (updater) => {
        act(() => setTransfersStore(updater));
      },
      mockApi,
      calls,
      errors,
      emitProgress,
      emitDragOutStarted,
      emitDragOutBatch,
    });
  } finally {
    unmount();
    setTransfersStore(() => ({}));
    window.api = previousApi;
  }
}

test('pause rejects immediate retry and late events cannot overwrite a newer attempt', async () => {
  await withHarness(async ({ getApi, getSnapshot, calls, mockApi, emitProgress }) => {
    const { id, runPromise } = await startStuckUpload(getApi, getSnapshot);
    const oldAttempt = calls.upload[0]!.id;
    await act(async () => {
      await getApi().pauseTransfer(id);
      await getApi().retryTransfer(id);
    });
    assert.equal(calls.upload.length, 1);
    assert.equal(getSnapshot()[id]!.status, 'cancelling');
    await act(async () => {
      mockApi._nextUpload.resolve({ ok: false, errorCode: 'cancelled' });
      await runPromise;
    });
    mockApi._nextUpload = createDeferred<CommandResult>();
    let retry!: Promise<void>;
    await act(async () => {
      retry = getApi().retryTransfer(id);
      await Promise.resolve();
    });
    const newAttempt = calls.upload.at(-1)!.id;
    assert.notEqual(newAttempt, oldAttempt);
    await act(async () => {
      await getApi().retryTransfer(id);
    });
    assert.equal(calls.upload.length, 2);
    act(() => {
      emitProgress({ id: oldAttempt, connectionId: 'c1', status: 'error', bytes: 999 });
    });
    assert.equal(getSnapshot()[id]!.bytes, 0);
    assert.equal(getSnapshot()[id]!.status, 'queued');
    await act(async () => {
      mockApi._nextUpload.resolve({ ok: true });
      await retry;
    });
    assert.equal(getSnapshot()[id]!.status, 'done');
  });
});

test('declining an existing recursive destination never submits a destructive operation', async () => {
  for (const policy of ['skip', 'ask'] as const) {
    const prompts: string[] = [];
    await withHarness(
      async ({ getApi, mockApi, calls }) => {
        let copies = 0;
        let recursiveCalls = 0;
        mockApi.transfer.recursive = async (intent) => {
          recursiveCalls++;
          assert.equal(policy, 'skip');
          assert.equal(intent.skipExisting, true);
          assert.equal(intent.overwrite, false);
          return {
            ok: false,
            outcome: 'failed',
            scanned: 1,
            completed: 0,
            errors: [{ message: 'Destination folder is occupied by a file' }],
          };
        };
        mockApi.fsLocal.validateCopy = async () => ({ ok: true });
        mockApi.fsLocal.mkdir = async () => ({ ok: true });
        mockApi.fsLocal.copyFile = async () => {
          copies++;
          return { ok: true };
        };
        // Target pane cache is stale (entries: []), but live listing sees existing FOLDER:
        // declining must never silently merge or delete the local move source.
        mockApi.fsLocal.list = async (path = '') => ({
          ok: true,
          path,
          entries: [{ name: 'FOLDER', isDirectory: true, size: 1 }],
        });
        await act(async () => {
          await getApi().copyEntries(localFolderMove());
        });
        assert.equal(copies, 0);
        assert.equal(recursiveCalls, policy === 'skip' ? 1 : 0);
        assert.equal(calls.fsLocalDelete.length, 0);
        assert.equal(prompts.length, policy === 'ask' ? 1 : 0);
      },
      {
        overwriteAction: policy,
        confirmOverwrite: async (path, _remaining, options) => {
          assert.equal(options?.kind, 'folder');
          prompts.push(path);
          return { action: 'skip' };
        },
      },
    );
  }
});

test('a skipped folder walk leaves a row only when something landed', async () => {
  for (const landed of [0, 1]) {
    await withHarness(
      async ({ getApi, mockApi, getSnapshot }) => {
        mockApi.transfer.recursive = async () => ({
          ok: true,
          outcome: 'complete',
          scanned: 1,
          completed: 0,
          landed,
          errors: [],
        });
        await act(async () => {
          await getApi().copyEntries({ ...localFolderMove(), move: false });
        });
        const rows = Object.values(getSnapshot());
        assert.equal(rows.length, landed);
        assert.ok(rows.every((row) => row.status === 'done'));
      },
      { overwriteAction: 'skip' },
    );
  }
});

const localDropTarget: Parameters<TransfersApi['handleOsDropFiles']>[0] = {
  kind: 'local',
  status: 'connected',
  connectionId: null,
  protocol: null,
  path: 'C:\\target',
  entries: [],
};

test('an OS drop onto a local pane is copied there without a session', async () => {
  await withHarness(async ({ getApi, mockApi, errors }) => {
    const copies: string[][] = [];
    const intents: RecursiveIntent[] = [];
    mockApi.fsLocal.validateCopy = async () => ({ ok: true });
    mockApi.fsLocal.copyFile = async (source, destination) => {
      copies.push([source, destination]);
      return { ok: true };
    };
    mockApi.transfer.recursive = async (intent) => {
      intents.push(intent);
      return { ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] };
    };
    await act(async () => {
      await getApi().handleOsDropFiles(localDropTarget, [
        { path: 'D:\\drop\\file.txt', name: 'file.txt', isDirectory: false },
        { path: 'D:\\drop\\folder', name: 'folder', isDirectory: true },
      ]);
    });
    assert.deepEqual(copies, [['D:\\drop\\file.txt', 'C:\\target\\file.txt']]);
    assert.equal(intents.length, 1);
    assert.deepEqual(intents[0]?.source, { kind: 'local', path: 'D:\\drop\\folder' });
    assert.deepEqual(intents[0]?.target, { kind: 'local', path: 'C:\\target\\folder' });
    assert.deepEqual(errors, []);
  });
});

test('batch approval is requested once and never repeated by the upload', async () => {
  const confirm = vi.fn().mockResolvedValue({ action: 'overwrite' });
  await withHarness(
    async ({ getApi, mockApi, calls }) => {
      const entries = [{ name: 'file.bin', isDirectory: false, size: 1 }];
      mockApi.session.list = async () => ({ ok: true, entries });
      mockApi._nextUpload.resolve({ ok: true });
      await act(async () => {
        await getApi().handleOsDropFiles(
          {
            kind: 'remote',
            status: 'connected',
            connectionId: 'c1',
            protocol: 'sftp',
            path: '/upload',
            entries,
          },
          [{ path: 'D:\\drop\\file.bin', name: 'file.bin', isDirectory: false }],
        );
      });
      assert.deepEqual(confirm.mock.calls, [
        [
          'file.bin',
          0,
          {
            source: { path: 'D:\\drop\\file.bin' },
            destination: { path: '/upload/file.bin', size: 1 },
          },
        ],
      ]);
      assert.equal(calls.upload.length, 1);
      assert.equal(calls.upload[0]?.overwrite, true);
    },
    { confirmOverwrite: confirm },
  );
});

test('uploads to free names on an FTP server ask nothing and commit without replacing', async () => {
  const prompts: string[] = [];
  await withHarness(
    async ({ getApi, mockApi, calls }) => {
      const intents: RecursiveIntent[] = [];
      mockApi.transfer.recursive = async (intent) => {
        intents.push(intent);
        return { ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] };
      };
      mockApi._nextUpload.resolve({ ok: true });
      await act(async () => {
        await getApi().handleOsDropFiles(
          {
            kind: 'remote',
            status: 'connected',
            connectionId: 'c1',
            protocol: 'ftp',
            path: '/',
            entries: [],
          },
          [
            { path: 'D:\\drop\\file.bin', name: 'file.bin', isDirectory: false },
            { path: 'D:\\drop\\1', name: '1', isDirectory: true },
          ],
        );
      });
      // An empty server used to ask whether each of these might be replaced
      // if it appeared meanwhile; the backend now refuses that case itself.
      assert.deepEqual(prompts, []);
      assert.equal(calls.upload[0]?.overwrite, false);
      assert.equal(intents[0]?.overwrite, false);
    },
    {
      overwriteAction: 'ask',
      confirmOverwrite: async (path) => {
        prompts.push(path);
        return { action: 'overwrite' };
      },
    },
  );
});

async function startStuckUpload(
  getApi: () => TransfersApi,
  getSnapshot: () => TransferState,
  connectionId = 'c1',
  protocol: SiteProtocol = 'ftp',
) {
  const before = new Set(Object.keys(getSnapshot()));
  let runPromise!: ReturnType<TransfersApi['runUpload']>;
  await act(async () => {
    runPromise = getApi().runUpload(
      connectionId,
      protocol,
      'C:\\local\\file.bin',
      'file.bin',
      '/remote/dir',
    );
    await Promise.resolve();
  });
  const id = Object.keys(getSnapshot()).find((k) => !before.has(k));
  if (!id) throw new Error('Upload row was not created');
  return { id, runPromise };
}

test('new transfer ids never overwrite an existing queue row', async () => {
  await withHarness(async ({ getApi, getSnapshot, setSnapshot, mockApi, emitProgress }) => {
    const first = await startStuckUpload(getApi, getSnapshot);
    mockApi._nextUpload.resolve({ ok: true });
    await act(async () => {
      await first.runPromise;
    });
    // The command result completes the row; a final event can still update
    // its byte count before the next transfer starts.
    act(() => {
      emitProgress({
        id: getSnapshot()[first.id]!.attemptId!,
        connectionId: 'c1',
        status: 'done',
        bytes: 1,
        total: 1,
      });
    });
    assert.equal(getSnapshot()[first.id]?.bytes, 1);

    const sequence = Number(first.id.slice(1));
    assert.ok(Number.isInteger(sequence));
    const occupiedId = `t${sequence + 1}`;
    const occupied = makeTransferRow({
      id: occupiedId,
      direction: 'down',
      name: 'existing.bin',
      status: 'paused',
    });
    setSnapshot((previous) => ({ ...previous, [occupiedId]: occupied }));
    mockApi._nextUpload = createDeferred<CommandResult>();

    const second = await startStuckUpload(getApi, getSnapshot);
    assert.notEqual(second.id, occupiedId);
    assert.equal(getSnapshot()[occupiedId], occupied);

    mockApi._nextUpload.resolve({ ok: true });
    await act(async () => {
      await second.runPromise;
    });
  });
});

test('pause then stop on an upload never deletes its remote destination', async () => {
  await withHarness(async ({ getApi, getSnapshot, mockApi, calls }) => {
    const { id, runPromise } = await startStuckUpload(getApi, getSnapshot);
    assert.equal(getSnapshot()[id]?.status, 'queued');

    await act(async () => {
      await getApi().pauseTransfer(id);
    });
    assert.equal(getSnapshot()[id]?.status, 'cancelling');
    assert.equal(calls.cancel.length, 1, 'pausing a running transfer sends one transfer:cancel');

    await act(async () => {
      await getApi().stopTransfer(id);
    });
    assert.equal(getSnapshot()[id]?.status, 'cancelling');
    // The stop reaches the backend, which drops the pause and its staging
    // file; the destination itself is never deleted.
    assert.equal(calls.cancel.length, 2);
    assert.equal(calls.cancel[1]?.intent, 'stop');
    assert.equal(calls.sessionDelete.length, 0);

    mockApi._nextUpload.resolve({ ok: false, error: 'Connection closed' });
    await act(async () => {
      await runPromise;
    });
    assert.equal(getSnapshot()[id]?.status, 'stopped');
    assert.equal(calls.sessionDelete.length, 0);
  });
});

test('a real (non-user-initiated) transfer failure reports the error and marks the row', async () => {
  await withHarness(async ({ getApi, mockApi, calls, errors, getSnapshot }) => {
    mockApi._nextDownload.resolve({ ok: false, error: 'ECONNRESET' });
    let resPromise!: ReturnType<TransfersApi['runDownload']>;
    await act(async () => {
      resPromise = getApi().runDownload('c1', 'ftp', '/remote/file.bin', 'file.bin', 'C:\\local');
      await resPromise;
    });
    const res = await resPromise;
    assert.equal(res.ok, false);
    assert.equal(calls.download[0]?.resume, true, 'a durable partial is resumed automatically');
    assert.deepEqual(errors, ['ECONNRESET']);
    const [id] = Object.keys(getSnapshot());
    assert.ok(id);
    assert.equal(getSnapshot()[id]?.status, 'error');
    assert.equal(
      calls.fsLocalDelete.length,
      0,
      'no cleanup for a plain error, only for an explicit Stop',
    );
  });
});

test('dropping the same paused download resumes its queue row instead of creating a duplicate', async () => {
  await withHarness(async ({ getApi, getSnapshot, setSnapshot, mockApi, calls }) => {
    setSnapshot(() => ({
      pausedDownload: makeTransferRow({
        id: 'pausedDownload',
        direction: 'down',
        protocol: 'webdav',
        name: 'file.bin',
        bytes: 300,
        total: 1000,
        status: 'paused',
        connectionId: 'dav1',
        remoteFile: '/remote/file.bin',
        localTarget: 'C:\\local\\file.bin',
        startedAt: 1,
      }),
    }));
    mockApi._nextDownload.resolve({ ok: true });

    await act(async () => {
      await getApi().runDownload('dav1', 'webdav', '/remote/file.bin', 'file.bin', 'C:\\local');
    });

    assert.deepEqual(Object.keys(getSnapshot()), ['pausedDownload']);
    assert.equal(calls.download.length, 1);
    assert.equal(calls.download[0]?.id, getSnapshot().pausedDownload?.attemptId);
    assert.notEqual(calls.download[0]?.id, 'pausedDownload');
    assert.equal(calls.download[0]?.resume, true);
  });
});

test('re-dropping a failed upload reuses its row but starts a new staged upload', async () => {
  await withHarness(async ({ getApi, getSnapshot, setSnapshot, mockApi, calls }) => {
    setSnapshot(() => ({
      erroredUpload: makeTransferRow({
        id: 'erroredUpload',
        direction: 'up',
        protocol: 'sftp',
        name: 'music.mp3',
        bytes: 400,
        total: 1000,
        status: 'error',
        errorCode: 'connectionLost',
        connectionId: 'c1',
        localFile: 'C:\\local\\music.mp3',
        remoteTarget: '/remote/music.mp3',
        startedAt: 1,
      }),
    }));
    mockApi._nextUpload.resolve({ ok: true });

    await act(async () => {
      await getApi().runUpload('c1', 'sftp', 'C:\\local\\music.mp3', 'music.mp3', '/remote');
    });

    assert.deepEqual(Object.keys(getSnapshot()), ['erroredUpload']);
    assert.equal(calls.upload.length, 1);
    assert.equal(calls.upload[0]?.id, getSnapshot().erroredUpload?.attemptId);
    assert.notEqual(calls.upload[0]?.id, 'erroredUpload');
    assert.equal(
      calls.upload[0]?.resume,
      false,
      'a new attempt must never append to an unowned remote file',
    );
  });
});

test('dropping an upload that is already running does not start a second writer', async () => {
  await withHarness(async ({ getApi, setSnapshot, calls }) => {
    setSnapshot(() => ({
      activeUpload: makeTransferRow({
        id: 'activeUpload',
        direction: 'up',
        protocol: 'sftp',
        name: 'music.mp3',
        status: 'progress',
        connectionId: 'c1',
        localFile: 'C:\\local\\music.mp3',
        remoteTarget: '/remote/music.mp3',
        startedAt: 1,
      }),
    }));

    let resultPromise!: ReturnType<TransfersApi['runUpload']>;
    await act(async () => {
      resultPromise = getApi().runUpload(
        'c1',
        'sftp',
        'C:\\local\\music.mp3',
        'music.mp3',
        '/remote',
      );
      await resultPromise;
    });
    const result = await resultPromise;

    assert.ok(result);
    assert.equal('alreadyRunning' in result && result.alreadyRunning, true);
    assert.equal(calls.upload.length, 0);
  });
});

test.each(['Linux', 'Macintosh'])(
  'Unix downloads keep case and literal backslashes distinct (%s)',
  async (platform) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(platform);
    await withHarness(async ({ getApi, getSnapshot, mockApi, calls }) => {
      const pending = ['/Case.bin', '/case.bin', '/back\\slash.bin', '/back/slash.bin'].map(
        (path) => {
          const split = path.lastIndexOf('/');
          return getApi().runDownload(
            'c1',
            'sftp',
            path,
            path.slice(split + 1),
            '/downloads' + path.slice(0, split),
            true,
            true,
          );
        },
      );
      assert.equal(calls.download.length, 4);
      assert.deepEqual(
        Object.values(getSnapshot()).map((row) => row.name),
        ['Case.bin', 'case.bin', 'back\\slash.bin', 'slash.bin'],
      );
      const duplicate = await getApi().runDownload(
        'c1',
        'sftp',
        '/other',
        'Case.bin',
        '/downloads',
        true,
        true,
      );
      assert.equal('alreadyRunning' in duplicate && duplicate.alreadyRunning, true);
      await act(async () => {
        mockApi._nextDownload.resolve({ ok: true });
        await Promise.all(pending);
      });
    });
  },
);

test.each(['C:\\local', 'c:/LOCAL'])(
  'dropping a download that is already running does not start a second writer (%s)',
  async (targetDirectory) => {
    await withHarness(async ({ getApi, setSnapshot, calls }) => {
      setSnapshot(() => ({
        activeDownload: makeTransferRow({
          id: 'activeDownload',
          direction: 'down',
          protocol: 'webdav',
          name: 'file.bin',
          status: 'progress',
          connectionId: 'dav1',
          remoteFile: '/remote/file.bin',
          localTarget: 'C:\\local\\file.bin',
          startedAt: 1,
        }),
      }));

      let resultPromise!: ReturnType<TransfersApi['runDownload']>;
      await act(async () => {
        resultPromise = getApi().runDownload(
          'dav1',
          'webdav',
          '/remote/file.bin',
          'file.bin',
          targetDirectory,
        );
        await resultPromise;
      });
      const result = await resultPromise;

      assert.ok(result);
      assert.equal('alreadyRunning' in result && result.alreadyRunning, true);
      assert.equal(calls.download.length, 0);
    });
  },
);

test('resuming a paused transfer reuses its overwrite answer instead of asking again', async () => {
  const prompts: string[] = [];
  await withHarness(
    async ({ getApi, setSnapshot, mockApi, calls }) => {
      mockApi.session.list = async () => ({
        ok: true,
        entries: [{ name: 'file.bin', isDirectory: false, size: 1 }],
      });
      setSnapshot(() => ({
        pausedRow: makeTransferRow({
          id: 'pausedRow',
          direction: 'up',
          protocol: 'sftp',
          name: 'file.bin',
          bytes: 500,
          total: 1000,
          status: 'paused',
          overwrite: true,
          connectionId: 'c1',
          localFile: 'D:\\drop\\file.bin',
          remoteTarget: '/upload/file.bin',
          startedAt: 1,
        }),
      }));
      mockApi._nextUpload = resolvedDeferred<CommandResult>({ ok: true });
      await act(async () => {
        await getApi().retryTransfer('pausedRow');
      });
      assert.deepEqual(prompts, []);
      assert.equal(calls.upload.at(-1)?.overwrite, true);
      assert.equal(calls.upload.at(-1)?.resume, true);
    },
    {
      overwriteAction: 'ask',
      confirmOverwrite: async (path) => {
        prompts.push(path);
        return { action: 'overwrite' };
      },
    },
  );
});

test('retryTransfer resumes paused uploads and downloads, but restarts stopped ones', async () => {
  await withHarness(async ({ getApi, getSnapshot, setSnapshot, mockApi, calls }) => {
    setSnapshot(() => ({
      pausedRow: makeTransferRow({
        id: 'pausedRow',
        direction: 'up',
        protocol: 'ftp',
        name: 'x',
        bytes: 500,
        total: 1000,
        status: 'paused',
        connectionId: 'c1',
        localFile: 'L',
        remoteTarget: 'R',
        startedAt: 1,
      }),
    }));
    mockApi._nextUpload = resolvedDeferred<CommandResult>({ ok: true });

    await act(async () => {
      await getApi().retryTransfer('pausedRow', () => {});
    });
    assert.equal(calls.upload.at(-1)?.resume, true, 'FTP appends to the staging a pause kept');
    assert.equal(getSnapshot().pausedRow?.bytes, 500, 'a resumed upload keeps its progress');

    setSnapshot((prev) => ({
      ...prev,
      davRow: makeTransferRow({
        id: 'davRow',
        direction: 'up',
        protocol: 'webdav',
        name: 'w',
        bytes: 400,
        total: 1000,
        status: 'paused',
        connectionId: 'c1',
        localFile: 'L3',
        remoteTarget: 'R3',
        startedAt: 3,
      }),
    }));
    mockApi._nextUpload = resolvedDeferred<CommandResult>({ ok: true });
    await act(async () => {
      await getApi().retryTransfer('davRow', () => {});
    });
    assert.equal(
      calls.upload.at(-1)?.resume,
      false,
      'WebDAV cannot append, so even a paused row starts over',
    );
    assert.equal(getSnapshot().davRow?.bytes, 0);

    setSnapshot((prev) => ({
      ...prev,
      stoppedRow: makeTransferRow({
        id: 'stoppedRow',
        direction: 'up',
        protocol: 'ftp',
        name: 'y',
        bytes: 300,
        total: 1000,
        status: 'stopped',
        connectionId: 'c1',
        localFile: 'L2',
        remoteTarget: 'R2',
        startedAt: 2,
      }),
    }));
    mockApi._nextUpload = resolvedDeferred<CommandResult>({ ok: true });
    await act(async () => {
      await getApi().retryTransfer('stoppedRow', () => {});
    });
    assert.equal(calls.upload.at(-1)?.resume, false);
    assert.equal(
      getSnapshot().stoppedRow?.bytes,
      0,
      'restart from scratch after Stop, not the stale total',
    );

    setSnapshot((prev) => ({
      ...prev,
      networkRow: makeTransferRow({
        id: 'networkRow',
        direction: 'down',
        protocol: 'sftp',
        name: 'z',
        bytes: 700,
        total: 1000,
        status: 'error',
        errorCode: 'connectionLost',
        connectionId: 'c1',
        remoteFile: 'R3',
        localTarget: 'L3',
        startedAt: 3,
      }),
    }));
    mockApi._nextDownload = resolvedDeferred<CommandResult>({ ok: true });
    await act(async () => {
      await getApi().retryTransfer('networkRow', () => {});
    });
    assert.equal(calls.download.at(-1)?.resume, true);
    assert.equal(getSnapshot().networkRow?.bytes, 700);
  });
});

test('cancelling a transfer that already reached a terminal state is a no-op (status-guard race)', async () => {
  await withHarness(async ({ getApi, getSnapshot, setSnapshot, calls }) => {
    setSnapshot(() => ({
      t9: makeTransferRow({
        id: 't9',
        direction: 'down',
        protocol: 'ftp',
        name: 'z',
        bytes: 100,
        total: 100,
        status: 'done',
        connectionId: 'c1',
        startedAt: 1,
      }),
    }));
    await act(async () => {
      await getApi().pauseTransfer('t9');
    });
    assert.equal(
      getSnapshot().t9?.status,
      'done',
      'a finished row cannot be clobbered back to paused',
    );
    assert.equal(calls.cancel.length, 0, 'nothing live to cancel for an already-finished transfer');
  });
});

test('pauseAllTransfers only pauses uploads that can prove a resume, but stopAllTransfers reaches everything active', async () => {
  await withHarness(async ({ getApi, getSnapshot, calls, mockApi }) => {
    const { id: sftpId, runPromise: sftpRun } = await startStuckUpload(
      getApi,
      getSnapshot,
      'c1',
      'sftp',
    );
    const { id: davId, runPromise: davRun } = await startStuckUpload(
      getApi,
      getSnapshot,
      'c2',
      'webdav',
    );

    await act(async () => {
      getApi().pauseAllTransfers();
    });
    assert.equal(getSnapshot()[sftpId]?.status, 'cancelling');
    assert.equal(
      getSnapshot()[davId]?.status,
      'queued',
      'a WebDAV upload cannot append to staging at all, so it is never offered a pause',
    );
    assert.deepEqual(calls.cancel, [
      { connectionId: 'c1', id: getSnapshot()[sftpId]?.attemptId, intent: 'pause' },
    ]);

    await act(async () => {
      getApi().stopAllTransfers();
    });
    assert.equal(
      getSnapshot()[sftpId]?.status,
      'cancelling',
      'stop also reaches an already-paused row',
    );
    assert.equal(
      getSnapshot()[davId]?.status,
      'cancelling',
      'stop reaches a still-running WebDAV upload too',
    );
    // The pause still winding down gets the stop too, so it keeps nothing.
    assert.deepEqual(
      calls.cancel.map((call) => [call.connectionId, call.intent]),
      [
        ['c1', 'pause'],
        ['c1', 'stop'],
        ['c2', 'stop'],
      ],
      'a stop is never sent as a pause: only a pause may keep staging on the server',
    );
    await act(async () => {
      mockApi._nextUpload.resolve({ ok: false, errorCode: 'cancelled' });
      await Promise.all([sftpRun, davRun]);
    });
    assert.equal(getSnapshot()[sftpId]?.status, 'stopped');
    assert.equal(getSnapshot()[davId]?.status, 'stopped');
  });
});

test('an upload asks to resume only after a pause, never after a stop', async () => {
  await withHarness(async ({ getApi, getSnapshot, calls, mockApi }) => {
    const { id, runPromise } = await startStuckUpload(getApi, getSnapshot, 'c1', 'sftp');
    assert.equal(calls.upload[0]?.resume, false, 'a first attempt has no staging to append to');

    await act(async () => {
      await getApi().pauseTransfer(id);
      mockApi._nextUpload.resolve({ ok: false, errorCode: 'cancelled' });
      await runPromise;
    });
    assert.equal(getSnapshot()[id]?.status, 'paused');

    mockApi._nextUpload = createDeferred<CommandResult>();
    let resumed!: Promise<void>;
    await act(async () => {
      resumed = getApi().retryTransfer(id);
      await Promise.resolve();
    });
    assert.equal(
      calls.upload.at(-1)?.resume,
      true,
      'resuming a paused upload appends to the staging it left behind',
    );

    await act(async () => {
      await getApi().stopTransfer(id);
      mockApi._nextUpload.resolve({ ok: false, errorCode: 'cancelled' });
      await resumed;
    });
    assert.equal(getSnapshot()[id]?.status, 'stopped');

    mockApi._nextUpload = createDeferred<CommandResult>();
    let restarted!: Promise<void>;
    await act(async () => {
      restarted = getApi().retryTransfer(id);
      await Promise.resolve();
    });
    assert.equal(
      calls.upload.at(-1)?.resume,
      false,
      'a stop discards the staging server-side, so its retry has to start over',
    );
    await act(async () => {
      mockApi._nextUpload.resolve({ ok: true });
      await restarted;
    });
  });
});

test('disconnecting settles every transfer on that connection, paused ones included', async () => {
  await withHarness(async ({ getApi, getSnapshot, setSnapshot, calls, mockApi }) => {
    const { id: running, runPromise } = await startStuckUpload(getApi, getSnapshot, 'c1', 'sftp');
    setSnapshot((previous) => ({
      ...previous,
      pausedUpload: makeTransferRow({
        id: 'pausedUpload',
        direction: 'up',
        name: 'paused.bin',
        status: 'paused',
        protocol: 'sftp',
        connectionId: 'c1',
        localFile: 'C:\\local\\paused.bin',
        remoteTarget: '/remote/dir/paused.bin',
        bytes: 500,
      }),
      pausedDownload: makeTransferRow({
        id: 'pausedDownload',
        direction: 'down',
        name: 'grab.bin',
        status: 'paused',
        protocol: 'sftp',
        connectionId: 'c1',
        remoteFile: '/remote/dir/grab.bin',
        localTarget: 'C:\\local\\grab.bin',
      }),
      elsewhere: makeTransferRow({
        id: 'elsewhere',
        direction: 'up',
        name: 'other.bin',
        status: 'paused',
        protocol: 'sftp',
        connectionId: 'c2',
        localFile: 'C:\\local\\other.bin',
        remoteTarget: '/remote/dir/other.bin',
      }),
    }));

    await act(async () => {
      await getApi().stopTransfersForConnection('c1');
    });

    assert.equal(getSnapshot()[running]?.status, 'stopped');
    assert.deepEqual(
      calls.cancel,
      [
        { connectionId: 'c1', id: getSnapshot()[running]?.attemptId, intent: 'stop' },
        // The paused upload's staging file and download's partial go with the stop.
        { connectionId: 'c1', id: 'pausedUpload', intent: 'stop' },
        { connectionId: 'c1', id: 'pausedDownload', intent: 'stop' },
      ],
      'a teardown never asks the backend to keep staging it is about to delete',
    );
    assert.equal(
      getSnapshot().pausedUpload?.status,
      'stopped',
      'the connection id dies here and is never reissued, so a paused row would promise a resume that can only fail',
    );
    assert.equal(getSnapshot().pausedDownload?.status, 'stopped');
    assert.equal(
      getSnapshot().elsewhere?.status,
      'paused',
      'another connection keeps its own paused rows',
    );

    await act(async () => {
      mockApi._nextUpload.resolve({ ok: false, errorCode: 'cancelled' });
      await runPromise;
    });
    assert.equal(getSnapshot()[running]?.status, 'stopped');

    const uploadsBeforeRetry = calls.upload.length;
    await act(async () => {
      await getApi().retryTransfer('pausedUpload');
    });
    assert.equal(
      calls.upload.length,
      uploadsBeforeRetry,
      'the connection this row named is gone for good, so retrying it must not even try',
    );
    assert.equal(getSnapshot().pausedUpload?.status, 'stopped');
  });
});

test('summary flags (hasActiveTransfers/hasPausedTransfers/hasRetryableTransfers/...) track the lifecycle', async () => {
  await withHarness(async ({ getApi, getSnapshot, mockApi }) => {
    const { id, runPromise } = await startStuckUpload(getApi, getSnapshot, 'c1', 'sftp');

    assert.equal(getApi().hasActiveTransfers, true);
    assert.equal(getApi().activeTransfersCount, 1);
    assert.equal(getApi().hasPausableTransfers, true);
    assert.equal(getApi().transfersEmpty, false);

    await act(async () => {
      await getApi().pauseTransfer(id);
    });
    assert.equal(getApi().hasActiveTransfers, true, 'cancelling still owns its worker');
    assert.equal(getApi().canResumeAllTransfers, false);
    await act(async () => {
      mockApi._nextUpload.resolve({ ok: false, errorCode: 'cancelled' });
      await runPromise;
    });
    assert.equal(getApi().hasActiveTransfers, false);
    assert.equal(getApi().hasPausedTransfers, true);
    assert.equal(getApi().canResumeAllTransfers, true);

    await act(async () => {
      await getApi().stopTransfer(id);
    });
    assert.equal(getApi().hasPausedTransfers, false);
    assert.equal(getApi().hasRetryableTransfers, true);
    assert.equal(getApi().hasCompletedTransfers, true);

    await act(async () => {
      getApi().clearCompletedTransfers();
    });
    assert.equal(getApi().transfersEmpty, true);
    assert.equal(getApi().hasCompletedTransfers, false);
  });
});

test('clearCompletedTransfers removes done and stopped rows while preserving errors until clearFailedTransfers', async () => {
  const withdrawn: Array<{ message: string; owner: string | undefined }> = [];
  await withHarness(
    async ({ getApi, getSnapshot, mockApi, setSnapshot }) => {
      mockApi.transfer.upload = async () => ({ ok: false, error: 'Permission denied' });
      await act(async () => {
        await getApi().runUpload('c1', 'sftp', 'C:\\local\\bad.txt', 'bad.txt', '/remote');
      });

      setSnapshot((prev) => ({
        ...prev,
        doneRow: {
          id: 'doneRow',
          name: 'good.txt',
          direction: 'up',
          protocol: 'sftp',
          connectionId: 'c1',
          localFile: 'C:\\local\\good.txt',
          remoteTarget: '/remote/good.txt',
          status: 'done',
          bytes: 10,
          total: 10,
          startedAt: 1,
        },
        stoppedRow: {
          id: 'stoppedRow',
          name: 'stop.txt',
          direction: 'up',
          protocol: 'sftp',
          connectionId: 'c1',
          localFile: 'C:\\local\\stop.txt',
          remoteTarget: '/remote/stop.txt',
          status: 'stopped',
          bytes: 0,
          total: 10,
          startedAt: 2,
        },
        pausedRow: {
          id: 'pausedRow',
          name: 'pause.txt',
          direction: 'up',
          protocol: 'sftp',
          connectionId: 'c1',
          localFile: 'C:\\local\\pause.txt',
          remoteTarget: '/remote/pause.txt',
          status: 'paused',
          bytes: 5,
          total: 10,
          startedAt: 3,
        },
      }));

      assert.equal(getApi().hasCompletedTransfers, true);
      assert.equal(getApi().hasFailedTransfers, true);

      // Clear Completed removes done and stopped rows, leaving error and paused intact.
      await act(async () => {
        getApi().clearCompletedTransfers();
      });
      assert.deepEqual(
        Object.values(getSnapshot())
          .map((row) => row.status)
          .sort(),
        ['error', 'paused'],
      );
      assert.equal(getApi().hasCompletedTransfers, false);
      assert.equal(getApi().hasFailedTransfers, true);
      assert.equal(
        withdrawn.some((entry) => entry.owner === 'transfers:failed'),
        false,
      );

      // Re-add done and stopped rows so Clear Failed proves it removes only error rows.
      setSnapshot((prev) => ({
        ...prev,
        doneRow: {
          id: 'doneRow',
          name: 'good.txt',
          direction: 'up',
          protocol: 'sftp',
          connectionId: 'c1',
          localFile: 'C:\\local\\good.txt',
          remoteTarget: '/remote/good.txt',
          status: 'done',
          bytes: 10,
          total: 10,
          startedAt: 4,
        },
        stoppedRow: {
          id: 'stoppedRow',
          name: 'stop.txt',
          direction: 'up',
          protocol: 'sftp',
          connectionId: 'c1',
          localFile: 'C:\\local\\stop.txt',
          remoteTarget: '/remote/stop.txt',
          status: 'stopped',
          bytes: 0,
          total: 10,
          startedAt: 5,
        },
      }));
      assert.equal(getApi().hasCompletedTransfers, true);

      await act(async () => {
        getApi().clearFailedTransfers();
      });
      assert.deepEqual(
        Object.values(getSnapshot())
          .map((row) => row.status)
          .sort(),
        ['done', 'paused', 'stopped'],
      );
      assert.equal(getApi().hasCompletedTransfers, true);
      assert.equal(getApi().hasFailedTransfers, false);
      assert.equal(
        withdrawn.some((entry) => entry.owner === 'transfers:failed'),
        true,
      );

      // Re-add an error row alongside done, stopped, and live/paused states; Clear All removes
      // every finished row (done, stopped, error) while leaving active and paused transfers intact.
      withdrawn.length = 0;
      await act(async () => {
        await getApi().runUpload('c1', 'sftp', 'C:\\local\\bad2.txt', 'bad2.txt', '/remote');
      });
      setSnapshot((prev) => ({
        ...prev,
        progressRow: {
          id: 'progressRow',
          name: 'active.txt',
          direction: 'up',
          protocol: 'sftp',
          connectionId: 'c1',
          localFile: 'C:\\local\\active.txt',
          remoteTarget: '/remote/active.txt',
          status: 'progress',
          bytes: 3,
          total: 10,
          startedAt: 6,
        },
        queuedRow: {
          id: 'queuedRow',
          name: 'wait.txt',
          direction: 'up',
          protocol: 'sftp',
          connectionId: 'c1',
          localFile: 'C:\\local\\wait.txt',
          remoteTarget: '/remote/wait.txt',
          status: 'queued',
          bytes: 0,
          total: 10,
          startedAt: 7,
        },
        cancellingRow: {
          id: 'cancellingRow',
          name: 'stopping.txt',
          direction: 'up',
          protocol: 'sftp',
          connectionId: 'c1',
          localFile: 'C:\\local\\stopping.txt',
          remoteTarget: '/remote/stopping.txt',
          status: 'cancelling',
          bytes: 1,
          total: 10,
          startedAt: 8,
        },
      }));
      assert.equal(getApi().hasCompletedTransfers, true);
      assert.equal(getApi().hasFailedTransfers, true);

      await act(async () => {
        getApi().clearAllTransfers();
      });
      assert.deepEqual(
        Object.values(getSnapshot())
          .map((row) => row.status)
          .sort(),
        ['cancelling', 'paused', 'progress', 'queued'],
      );
      assert.equal(getApi().hasCompletedTransfers, false);
      assert.equal(getApi().hasFailedTransfers, false);
      assert.equal(
        withdrawn.some((entry) => entry.owner === 'transfers:failed'),
        true,
      );
    },
    {
      withdrawErrorMessage: (message, owner) => {
        withdrawn.push({ message, owner });
      },
    },
  );
});

test('buffered progress and error events cannot settle a cancelling attempt before its command returns', async () => {
  await withHarness(async ({ getApi, getSnapshot, emitProgress, mockApi }) => {
    const { id, runPromise } = await startStuckUpload(getApi, getSnapshot, 'c1', 'sftp');

    await act(async () => {
      await getApi().pauseTransfer(id);
    });
    assert.equal(getSnapshot()[id]?.status, 'cancelling');

    // A progress update may already be buffered when pause is clicked. It
    // must not resurrect the row as active or leave the pause icon visible.
    act(() => {
      emitProgress({
        id: getSnapshot()[id]!.attemptId!,
        connectionId: 'c1',
        status: 'progress',
        bytes: 450,
        total: 1000,
      });
    });
    assert.equal(getSnapshot()[id]?.status, 'cancelling');

    // The backend then surfaces the connection drop as a plain error — the
    // user's intent still wins over that transport detail.
    act(() => {
      emitProgress({
        id: getSnapshot()[id]!.attemptId!,
        connectionId: 'c1',
        status: 'error',
        bytes: 500,
        total: 1000,
      });
    });
    assert.equal(
      getSnapshot()[id]?.status,
      'cancelling',
      "stays labeled as the user's own Pause, not Error",
    );
    await act(async () => {
      mockApi._nextUpload.resolve({ ok: false, errorCode: 'cancelled' });
      await runPromise;
    });
    assert.equal(getSnapshot()[id]?.status, 'paused');
  });
});

test.each([false, true])(
  'a native drag-out download announced by the backend gets a queue row that progress events then drive (folder=%s)',
  async (isDirectory) => {
    await withHarness(async ({ getApi, getSnapshot, calls, emitDragOutStarted, emitProgress }) => {
      act(() => {
        emitDragOutStarted({
          id: 'dragout-1',
          connectionId: 'c1',
          protocol: 'sftp',
          name: 'photo.jpg',
          remoteFile: '/remote/photo.jpg',
          total: 1000,
          isDirectory,
        });
      });
      const row = getSnapshot()['dragout-1'];
      assert.ok(row, 'the announcement creates the row — nothing else will');
      assert.equal(row.direction, 'down');
      assert.equal(row.status, 'progress');
      assert.equal(row.dragOut, true);
      assert.equal(row.total, 1000);

      act(() => {
        emitProgress({ id: 'dragout-1', connectionId: 'c1', status: 'progress', bytes: 400 });
      });
      assert.equal(getSnapshot()['dragout-1']?.bytes, 400);

      // Announced twice (defensive: Explorer re-requesting the same file) must
      // not reset a row that's already underway.
      act(() => {
        emitDragOutStarted({
          id: 'dragout-1',
          connectionId: 'c1',
          protocol: 'sftp',
          name: 'photo.jpg',
          remoteFile: '/remote/photo.jpg',
        });
      });
      assert.equal(getSnapshot()['dragout-1']?.bytes, 400);

      assert.equal(getApi().hasPausableTransfers, false, 'Explorer owns the destination: no pause');
      await act(async () => {
        getApi().pauseAllTransfers();
      });
      assert.equal(calls.cancel.length, 0);
      assert.equal(getSnapshot()['dragout-1']?.status, 'progress');

      await act(async () => {
        await getApi().stopTransfer('dragout-1');
      });
      assert.deepEqual(calls.cancel, [{ connectionId: 'c1', id: 'dragout-1', intent: 'stop' }]);
      assert.equal(getSnapshot()['dragout-1']?.status, 'cancelling');
      assert.equal(calls.fsLocalDelete.length, 0, 'no local partial of ours to clean up');

      // The backend reports the cancelled stream as an error — the user's own
      // Stop still wins the label, exactly as for ordinary transfers.
      act(() => {
        emitProgress({
          id: 'dragout-1',
          connectionId: 'c1',
          status: 'error',
          error: 'Canceled by user',
          errorCode: 'cancelled',
        });
      });
      assert.equal(getSnapshot()['dragout-1']?.status, 'stopped');
      assert.equal(getSnapshot()['dragout-1']?.bytes, 400);
      assert.equal(getApi().hasActiveTransfers, false);

      act(() => {
        emitProgress({ id: 'dragout-1', connectionId: 'c1', status: 'progress', bytes: 500 });
      });
      assert.equal(getSnapshot()['dragout-1']?.status, 'stopped');
      assert.equal(getSnapshot()['dragout-1']?.bytes, 400);

      await act(async () => {
        await getApi().retryTransfer('dragout-1');
      });
      assert.equal(calls.download.length, 0, 'nothing to retry into — Explorer picked the target');
      assert.equal(getSnapshot()['dragout-1']?.status, 'stopped');
    });
  },
);

test('a macOS file drag-out with localTarget can pause, resume, stop, and retry', async () => {
  await withHarness(
    async ({ getApi, getSnapshot, mockApi, calls, emitDragOutStarted, emitProgress }) => {
      act(() => {
        emitDragOutStarted({
          id: 'dragout-mac-1',
          connectionId: 'c1',
          protocol: 'sftp',
          name: 'photo.jpg',
          remoteFile: '/remote/photo.jpg',
          localTarget: '/Users/me/Desktop/photo.jpg',
          total: 1000,
        });
      });
      assert.equal(getApi().hasPausableTransfers, true);
      act(() => {
        emitProgress({ id: 'dragout-mac-1', connectionId: 'c1', status: 'progress', bytes: 400 });
      });

      await act(async () => {
        await getApi().pauseTransfer('dragout-mac-1');
      });
      assert.deepEqual(calls.cancel, [
        { connectionId: 'c1', id: 'dragout-mac-1', intent: 'pause' },
      ]);
      assert.equal(getSnapshot()['dragout-mac-1']?.status, 'cancelling');

      // A straggling progress tick must not settle cancelling before the backend finishes.
      act(() => {
        emitProgress({ id: 'dragout-mac-1', connectionId: 'c1', status: 'progress', bytes: 450 });
      });
      assert.equal(getSnapshot()['dragout-mac-1']?.status, 'cancelling');

      act(() => {
        emitProgress({
          id: 'dragout-mac-1',
          connectionId: 'c1',
          status: 'error',
          error: 'Canceled by user',
          errorCode: 'cancelled',
        });
      });
      assert.equal(getSnapshot()['dragout-mac-1']?.status, 'paused');
      assert.equal(getSnapshot()['dragout-mac-1']?.bytes, 400);

      // Resume takes over via ordinary transfer.download(..., resume=true) and clears dragOut.
      let resumePromise!: Promise<void>;
      await act(async () => {
        resumePromise = getApi().retryTransfer('dragout-mac-1');
      });
      assert.equal(calls.download.length, 1);
      assert.equal(calls.download[0]?.remoteFile, '/remote/photo.jpg');
      assert.equal(calls.download[0]?.localTarget, '/Users/me/Desktop/photo.jpg');
      assert.equal(calls.download[0]?.resume, true);
      assert.equal(getSnapshot()['dragout-mac-1']?.dragOut, undefined);

      await act(async () => {
        mockApi._nextDownload.resolve({ ok: true });
        await resumePromise;
      });
      assert.equal(getSnapshot()['dragout-mac-1']?.status, 'done');

      // Stopping a paused macOS drag-out discards the partial via cancel(stop), and Retry restarts fresh.
      mockApi._nextDownload = createDeferred<CommandResult>();
      act(() => {
        emitDragOutStarted({
          id: 'dragout-mac-2',
          connectionId: 'c1',
          protocol: 'sftp',
          name: 'clip.mp4',
          remoteFile: '/remote/clip.mp4',
          localTarget: '/Users/me/Desktop/clip.mp4',
          total: 2000,
        });
      });
      await act(async () => {
        await getApi().pauseTransfer('dragout-mac-2');
      });
      act(() => {
        emitProgress({
          id: 'dragout-mac-2',
          connectionId: 'c1',
          status: 'error',
          errorCode: 'cancelled',
        });
      });
      assert.equal(getSnapshot()['dragout-mac-2']?.status, 'paused');

      await act(async () => {
        await getApi().stopTransfer('dragout-mac-2');
      });
      assert.deepEqual(calls.cancel.at(-1), {
        connectionId: 'c1',
        id: 'dragout-mac-2',
        intent: 'stop',
      });
      assert.equal(getSnapshot()['dragout-mac-2']?.status, 'stopped');

      let retryPromise!: Promise<void>;
      await act(async () => {
        retryPromise = getApi().retryTransfer('dragout-mac-2');
      });
      assert.equal(calls.download.length, 2);
      assert.equal(calls.download[1]?.localTarget, '/Users/me/Desktop/clip.mp4');
      assert.equal(calls.download[1]?.resume, false);
      await act(async () => {
        mockApi._nextDownload.resolve({ ok: true });
        await retryPromise;
      });
      assert.equal(getSnapshot()['dragout-mac-2']?.status, 'done');
    },
  );
});

test('a stopped macOS folder drag-out with localTarget retries via recursive download', async () => {
  await withHarness(
    async ({ getApi, getSnapshot, mockApi, calls, emitDragOutStarted, emitProgress }) => {
      const recursive = vi.fn(async (_intent: RecursiveIntent) => ({
        ok: true,
        outcome: 'complete' as const,
        scanned: 2,
        completed: 2,
        errors: [],
      }));
      mockApi.transfer.recursive = recursive;

      act(() => {
        emitDragOutStarted({
          id: 'dragout-mac-dir',
          connectionId: 'c1',
          protocol: 'sftp',
          name: 'Album',
          remoteFile: '/remote/Album',
          localTarget: '/Users/me/Desktop/Album',
          isDirectory: true,
        });
      });
      assert.equal(getApi().hasPausableTransfers, false);

      await act(async () => {
        await getApi().stopTransfer('dragout-mac-dir');
      });
      assert.deepEqual(calls.cancel, [
        { connectionId: 'c1', id: 'dragout-mac-dir', intent: 'stop' },
      ]);
      act(() => {
        emitProgress({
          id: 'dragout-mac-dir',
          connectionId: 'c1',
          status: 'error',
          errorCode: 'cancelled',
        });
      });
      assert.equal(getSnapshot()['dragout-mac-dir']?.status, 'stopped');

      await act(async () => {
        await getApi().retryTransfer('dragout-mac-dir');
      });
      assert.equal(recursive.mock.calls.length, 1);
      const submitted = recursive.mock.calls[0]![0];
      assert.deepEqual(submitted.source, {
        kind: 'remote',
        connectionId: 'c1',
        path: '/remote/Album',
      });
      assert.deepEqual(submitted.target, {
        kind: 'local',
        path: '/Users/me/Desktop/Album',
      });
      const settled = getSnapshot()['dragout-mac-dir'];
      assert.equal(settled?.direction, 'recursive');
      assert.equal(settled?.status, 'done');
    },
  );
});

/** Fake timers and controllable window focus for OS transfer notifications. */
async function withNotificationTimers(
  body: (_advanceErrors: () => void, _setFocused: (_focused: boolean) => void) => Promise<void>,
) {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  // OS notifications fire only while the window is unfocused.
  const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  try {
    await body(
      () => act(() => void vi.advanceTimersByTime(ERROR_COALESCE_MS)),
      (focused) => {
        hasFocus.mockReturnValue(focused);
      },
    );
  } finally {
    hasFocus.mockRestore();
    vi.useRealTimers();
  }
}

test('OS notification combines mixed success and error immediately with notifyBoth', () =>
  withNotificationTimers(() =>
    withHarness(async ({ setSnapshot, calls }) => {
      setSnapshot(() => ({
        a: makeTransferRow({ id: 'a', status: 'progress', direction: 'up', name: 'a' }),
        b: makeTransferRow({ id: 'b', status: 'progress', direction: 'up', name: 'b' }),
      }));
      assert.equal(calls.notifyTransfersComplete.length, 0);

      setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'done') }));
      assert.equal(calls.notifyTransfersComplete.length, 0, 'queue still has an active transfer');

      // Ending the last transfer fires immediately (0 ms) with one combined summary.
      setSnapshot((prev) => ({ ...prev, b: withStatus(prev.b, 'error') }));
      assert.equal(calls.notifyTransfersComplete.length, 1);
      assert.equal(calls.notifyTransfersComplete[0]?.succeeded, 1);
      assert.equal(calls.notifyTransfersComplete[0]?.failed, 1);
      assert.equal(calls.notifyTransfersComplete[0]?.title, 'Transfer Error');
      assert.equal(calls.notifyTransfersComplete[0]?.body, '1 file transferred, Transfer failed');

      // A later, independent transfer draining on its own must not re-tally
      // rows already reported in the previous drain.
      setSnapshot((prev) => ({
        ...prev,
        c: makeTransferRow({ id: 'c', status: 'progress', direction: 'up', name: 'c' }),
      }));
      setSnapshot((prev) => ({ ...prev, c: withStatus(prev.c, 'done') }));
      assert.equal(calls.notifyTransfersComplete.length, 2);
      assert.equal(calls.notifyTransfersComplete[1]?.succeeded, 1);
      assert.equal(calls.notifyTransfersComplete[1]?.failed, 0);
      assert.equal(calls.notifyTransfersComplete[1]?.title, 'Transfer Complete');
      assert.equal(calls.notifyTransfersComplete[1]?.body, '1 file transferred');
    }),
  ));

test.each(['done', 'error'] as const)(
  'a transfer finishing as %s in the focused window is not announced after minimizing',
  (status) =>
    withNotificationTimers((advanceErrors, setFocused) =>
      withHarness(async ({ setSnapshot, calls }) => {
        setFocused(true);
        setSnapshot(() => ({
          a: makeTransferRow({ id: 'a', status: 'progress', direction: 'up', name: 'a' }),
        }));
        setSnapshot((prev) => ({ a: withStatus(prev.a, status) }));
        setFocused(false);
        advanceErrors();
        assert.equal(calls.notifyTransfersComplete.length, 0);

        setSnapshot(() => ({
          b: makeTransferRow({ id: 'b', status: 'progress', direction: 'up', name: 'b' }),
        }));
        setSnapshot((prev) => ({ b: withStatus(prev.b, status) }));
        assert.equal(calls.notifyTransfersComplete.length, 1);
        assert.equal(calls.notifyTransfersComplete[0]?.succeeded, status === 'done' ? 1 : 0);
        assert.equal(calls.notifyTransfersComplete[0]?.failed, status === 'error' ? 1 : 0);
      }),
    ),
);

test('minimizing mid-batch still counts files that finished while the window was focused', () =>
  withNotificationTimers((_advanceErrors, setFocused) =>
    withHarness(async ({ setSnapshot, calls }) => {
      setFocused(true);
      const ids = Array.from({ length: 10 }, (_, i) => `f${i}`);
      setSnapshot(() =>
        Object.fromEntries(
          ids.map((id) => [
            id,
            makeTransferRow({ id, status: 'progress', direction: 'down', name: id }),
          ]),
        ),
      );
      // First 3 files complete while the user watches the window.
      setSnapshot((prev) => {
        const next = { ...prev };
        for (const id of ids.slice(0, 3)) next[id] = withStatus(next[id], 'done');
        return next;
      });
      assert.equal(calls.notifyTransfersComplete.length, 0);

      // User minimizes FTPeach for the remaining 7 files.
      setFocused(false);
      setSnapshot((prev) => {
        const next = { ...prev };
        for (const id of ids.slice(3)) next[id] = withStatus(next[id], 'done');
        return next;
      });
      assert.equal(calls.notifyTransfersComplete.length, 1);
      assert.equal(calls.notifyTransfersComplete[0]?.succeeded, 10);
      assert.equal(calls.notifyTransfersComplete[0]?.failed, 0);
      assert.equal(calls.notifyTransfersComplete[0]?.title, 'Transfer Complete');
      assert.equal(calls.notifyTransfersComplete[0]?.body, '10 files transferred');
    }),
  ));

test('notification delivery failures are reported once without replacing the transfer error', () =>
  withNotificationTimers(() =>
    withHarness(async ({ setSnapshot, getSnapshot, mockApi }) => {
      const reported: unknown[] = [];
      let deliveries = 0;
      const release = setAsyncFailureSink((error) => reported.push(error));
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        for (const rejected of [false, true]) {
          mockApi.notifications.transfersComplete = () => {
            deliveries++;
            return rejected
              ? Promise.reject(new Error('IPC unavailable'))
              : Promise.resolve({ ok: false, error: 'Notification unavailable' });
          };
          setSnapshot(() => ({
            a: makeTransferRow({ id: 'a', status: 'progress', direction: 'up', name: 'a' }),
          }));
          setSnapshot((previous) => ({
            a: { ...withStatus(previous.a, 'error'), errorMessage: 'Original transfer failure' },
          }));
          await act(async () => Promise.resolve());
          assert.equal(getSnapshot().a?.errorMessage, 'Original transfer failure');
        }
        assert.deepEqual(reported, [
          'Could not show the system notification.',
          'Could not show the system notification.',
        ]);
        assert.equal(deliveries, 2, 'each queue is delivered once, without an automatic retry');
        warning.mockRestore();
      } finally {
        release();
      }
    }),
  ));

test('a folder counts every file it delivered in the notification', () =>
  withNotificationTimers(() =>
    withHarness(async ({ getApi, mockApi, calls }) => {
      mockApi.transfer.recursive = async () => ({
        ok: true,
        outcome: 'complete',
        scanned: 10000,
        completed: 10000,
        errors: [],
      });
      await act(async () => {
        await getApi().copyEntries({
          ...localFolderMove(),
          move: false,
        });
      });
      assert.equal(calls.notifyTransfersComplete.length, 1);
      assert.equal(calls.notifyTransfersComplete[0]?.succeeded, 10000);
    }),
  ));

test('sequential files inside an open batch or native drag-out session make one immediate notification', () =>
  withNotificationTimers(() =>
    withHarness(
      async ({ setSnapshot, calls, emitDragOutBatch, emitDragOutStarted, emitProgress }) => {
        // Explicit batch (used by copyEntries / handleOsDropFiles).
        let batch!: ReturnType<typeof beginTransferBatch>;
        act(() => {
          batch = beginTransferBatch();
        });
        setSnapshot(() => ({
          a: makeTransferRow({ id: 'a', status: 'progress', direction: 'down', name: 'a' }),
        }));
        setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'done') }));
        assert.equal(calls.notifyTransfersComplete.length, 0, 'batch still open between items');
        setSnapshot((prev) => ({
          ...prev,
          b: makeTransferRow({ id: 'b', status: 'progress', direction: 'down', name: 'b' }),
        }));
        setSnapshot((prev) => ({ ...prev, b: withStatus(prev.b, 'done') }));
        assert.equal(calls.notifyTransfersComplete.length, 0, 'batch has not closed yet');
        act(() => batch.end());
        assert.equal(calls.notifyTransfersComplete.length, 1);
        assert.equal(calls.notifyTransfersComplete[0]?.succeeded, 2);

        // Native drag-out session events from Rust hold the batch across sequential OS pulls.
        act(() => emitDragOutBatch({ id: 'drag-session', open: true }));
        act(() =>
          emitDragOutStarted({
            id: 'drag-1',
            connectionId: 'c1',
            protocol: 'sftp',
            name: 'one.txt',
            remoteFile: '/one.txt',
          }),
        );
        act(() => emitProgress({ id: 'drag-1', connectionId: 'c1', status: 'done', bytes: 10 }));
        assert.equal(calls.notifyTransfersComplete.length, 1, 'drag-out session still open');
        act(() =>
          emitDragOutStarted({
            id: 'drag-2',
            connectionId: 'c1',
            protocol: 'sftp',
            name: 'two.txt',
            remoteFile: '/two.txt',
          }),
        );
        act(() => emitProgress({ id: 'drag-2', connectionId: 'c1', status: 'done', bytes: 20 }));
        assert.equal(calls.notifyTransfersComplete.length, 1, 'waiting for drag-out session close');
        act(() => emitDragOutBatch({ id: 'drag-session', open: false }));
        assert.equal(calls.notifyTransfersComplete.length, 2);
        assert.equal(calls.notifyTransfersComplete[1]?.succeeded, 2);
        assert.equal(calls.notifyTransfersComplete[1]?.failed, 0);
      },
    ),
  ));

test('a finished row the queue no longer keeps still counts in the notification', () =>
  withNotificationTimers(() =>
    withHarness(async ({ setSnapshot, calls }) => {
      setSnapshot(() => ({
        a: makeTransferRow({ id: 'a', status: 'progress', direction: 'up', name: 'a' }),
        b: makeTransferRow({ id: 'b', status: 'progress', direction: 'up', name: 'b' }),
      }));
      setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'done') }));
      // The store drops its oldest finished rows past a limit.
      setSnapshot((prev) => ({ b: prev.b! }));
      setSnapshot((prev) => ({ ...prev, b: withStatus(prev.b, 'done') }));
      assert.equal(calls.notifyTransfersComplete.length, 1);
      assert.equal(calls.notifyTransfersComplete[0]?.succeeded, 2);
    }),
  ));

test('a pause is not the end of the queue, so it sends no notification', () =>
  withNotificationTimers((advanceErrors) =>
    withHarness(async ({ setSnapshot, calls }) => {
      setSnapshot(() => ({
        a: makeTransferRow({ id: 'a', status: 'progress', direction: 'up', name: 'a' }),
        b: makeTransferRow({ id: 'b', status: 'progress', direction: 'up', name: 'b' }),
      }));
      setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'done') }));
      setSnapshot((prev) => ({ ...prev, b: withStatus(prev.b, 'paused') }));
      advanceErrors();
      assert.equal(calls.notifyTransfersComplete.length, 0);
      setSnapshot((prev) => ({ ...prev, b: withStatus(prev.b, 'done') }));
      assert.equal(calls.notifyTransfersComplete.length, 1);
      assert.equal(calls.notifyTransfersComplete[0]?.succeeded, 2);
    }),
  ));

test('an error is not held back by a paused row', () =>
  withNotificationTimers((advanceErrors) =>
    withHarness(async ({ setSnapshot, calls }) => {
      setSnapshot(() => ({
        a: makeTransferRow({ id: 'a', status: 'progress', direction: 'up', name: 'a' }),
        b: makeTransferRow({ id: 'b', status: 'paused', direction: 'up', name: 'b' }),
      }));
      setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'error') }));
      assert.equal(calls.notifyTransfersComplete.length, 0, 'waits ERROR_COALESCE_MS while active');
      advanceErrors();
      assert.equal(calls.notifyTransfersComplete.length, 1);
      assert.equal(calls.notifyTransfersComplete[0]?.failed, 1);
    }),
  ));

test('a folder that failed part way sends one combined notification with delivered files and failure', () =>
  withNotificationTimers(() =>
    withHarness(async ({ setSnapshot, calls }) => {
      setSnapshot(() => ({
        a: makeTransferRow({ id: 'a', status: 'progress', direction: 'up', name: 'a' }),
        empty: makeTransferRow({ id: 'empty', status: 'progress', direction: 'up', name: 'e' }),
      }));
      setSnapshot((prev) => ({
        a: { ...withStatus(prev.a, 'error'), files: 99 },
        empty: { ...withStatus(prev.empty, 'done'), files: 0 },
      }));
      assert.equal(calls.notifyTransfersComplete.length, 1);
      assert.equal(calls.notifyTransfersComplete[0]?.succeeded, 99);
      assert.equal(calls.notifyTransfersComplete[0]?.failed, 1);
      assert.equal(calls.notifyTransfersComplete[0]?.title, 'Transfer Error');
      assert.equal(calls.notifyTransfersComplete[0]?.body, '99 files transferred, Transfer failed');
    }),
  ));

test('close errors arrive together during a long transfer and unresolved failures stay in the final summary', () =>
  withNotificationTimers((advanceErrors) =>
    withHarness(async ({ setSnapshot, calls }) => {
      setSnapshot(() => ({
        a: makeTransferRow({ id: 'a', status: 'progress', direction: 'up', name: 'a' }),
        b: makeTransferRow({ id: 'b', status: 'progress', direction: 'up', name: 'b' }),
        long: makeTransferRow({ id: 'long', status: 'progress', direction: 'up', name: 'long' }),
      }));
      setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'error') }));
      setSnapshot((prev) => ({ ...prev, b: withStatus(prev.b, 'error') }));
      advanceErrors();
      assert.equal(calls.notifyTransfersComplete.length, 1);
      assert.equal(calls.notifyTransfersComplete[0]?.failed, 2);
      assert.equal(calls.notifyTransfersComplete[0]?.title, 'Transfer Error');
      assert.equal(calls.notifyTransfersComplete[0]?.body, 'Transfer failed');

      setSnapshot((prev) => ({ ...prev, long: withStatus(prev.long, 'done') }));
      assert.equal(calls.notifyTransfersComplete.length, 2);
      assert.equal(calls.notifyTransfersComplete[1]?.succeeded, 1);
      assert.equal(calls.notifyTransfersComplete[1]?.failed, 0);
      assert.equal(calls.notifyTransfersComplete[1]?.title, 'Transfer Error');
      assert.equal(calls.notifyTransfersComplete[1]?.body, '1 file transferred, Transfer failed');
    }),
  ));

test('clearing an earlier announced error before the queue finishes yields a clean completion', () =>
  withNotificationTimers((advanceErrors) =>
    withHarness(async ({ setSnapshot, calls }) => {
      setSnapshot(() => ({
        a: makeTransferRow({ id: 'a', status: 'progress', direction: 'up', name: 'a' }),
        long: makeTransferRow({ id: 'long', status: 'progress', direction: 'up', name: 'long' }),
      }));
      setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'error') }));
      advanceErrors();
      assert.equal(calls.notifyTransfersComplete.length, 1);

      // User clears the failed row before the remaining transfer finishes.
      setSnapshot((prev) => ({ long: prev.long! }));
      setSnapshot((prev) => ({ ...prev, long: withStatus(prev.long, 'done') }));
      assert.equal(calls.notifyTransfersComplete.length, 2);
      assert.equal(calls.notifyTransfersComplete[1]?.succeeded, 1);
      assert.equal(calls.notifyTransfersComplete[1]?.failed, 0);
      assert.equal(calls.notifyTransfersComplete[1]?.title, 'Transfer Complete');
      assert.equal(calls.notifyTransfersComplete[1]?.body, '1 file transferred');
    }),
  ));

test('a retry after an announced error replaces it instead of announcing it again', () =>
  withNotificationTimers((advanceErrors) =>
    withHarness(async ({ setSnapshot, calls }) => {
      setSnapshot(() => ({
        a: makeTransferRow({ id: 'a', status: 'progress', direction: 'up', name: 'a' }),
        long: makeTransferRow({ id: 'long', status: 'progress', direction: 'up', name: 'long' }),
      }));
      setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'error') }));
      advanceErrors();
      assert.equal(calls.notifyTransfersComplete.length, 1);
      setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'queued') }));
      setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'done') }));
      setSnapshot((prev) => ({ ...prev, long: withStatus(prev.long, 'done') }));
      assert.equal(calls.notifyTransfersComplete.length, 2);
      assert.equal(calls.notifyTransfersComplete[1]?.succeeded, 2);
      assert.equal(calls.notifyTransfersComplete[1]?.failed, 0);
      assert.equal(calls.notifyTransfersComplete[1]?.title, 'Transfer Complete');
      assert.equal(calls.notifyTransfersComplete[1]?.body, '2 files transferred');
    }),
  ));

test('a failure that a retry fixed counts only as the success', () =>
  withNotificationTimers((advanceErrors) =>
    withHarness(async ({ setSnapshot, calls }) => {
      setSnapshot(() => ({
        a: makeTransferRow({ id: 'a', status: 'progress', direction: 'up', name: 'a' }),
        b: makeTransferRow({ id: 'b', status: 'progress', direction: 'up', name: 'b' }),
      }));
      setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'error') }));
      setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'queued') }));
      setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'done') }));
      setSnapshot((prev) => ({ ...prev, b: withStatus(prev.b, 'done') }));
      advanceErrors();
      assert.equal(calls.notifyTransfersComplete.length, 1);
      assert.equal(calls.notifyTransfersComplete[0]?.succeeded, 2);
      assert.equal(calls.notifyTransfersComplete[0]?.failed, 0);
      assert.equal(calls.notifyTransfersComplete[0]?.title, 'Transfer Complete');
    }),
  ));

test('a retry discards the old result before pausing or stopping', () =>
  withNotificationTimers((advanceErrors) =>
    withHarness(async ({ setSnapshot, calls }) => {
      for (const status of ['paused', 'stopped'] as const) {
        let batch!: ReturnType<typeof beginTransferBatch>;
        act(() => {
          batch = beginTransferBatch();
        });
        setSnapshot(() => ({
          a: makeTransferRow({ id: 'a', status: 'progress', direction: 'up', name: 'a' }),
        }));
        setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'error') }));
        setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'queued') }));
        setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, status) }));
        act(() => batch.end());
        advanceErrors();
        assert.equal(calls.notifyTransfersComplete.length, 0);
        setSnapshot(() => ({}));
      }
    }),
  ));

test('only the latest retry result reaches the notification', () =>
  withNotificationTimers(() =>
    withHarness(async ({ setSnapshot, calls }) => {
      for (const status of ['done', 'error'] as const) {
        let batch!: ReturnType<typeof beginTransferBatch>;
        act(() => {
          batch = beginTransferBatch();
        });
        setSnapshot(() => ({
          a: makeTransferRow({ id: 'a', status: 'progress', direction: 'up', name: 'a' }),
        }));
        setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'error') }));
        setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, 'queued') }));
        setSnapshot((prev) => ({ ...prev, a: withStatus(prev.a, status) }));
        act(() => batch.end());
        assert.equal(calls.notifyTransfersComplete.at(-1)?.succeeded, status === 'done' ? 1 : 0);
        assert.equal(calls.notifyTransfersComplete.at(-1)?.failed, status === 'error' ? 1 : 0);
      }
    }),
  ));

test('a long transfer that ends after a thousand short ones is kept and counted', () =>
  withNotificationTimers(() =>
    withHarness(async ({ setSnapshot, getSnapshot, calls }) => {
      const short = Array.from({ length: COMPLETED_RETENTION }, (_, i) => `s${i}`);
      setSnapshot(() =>
        Object.fromEntries([
          ['long', makeTransferRow({ id: 'long', status: 'progress', direction: 'up', name: 'l' })],
          ...short.map((id) => [
            id,
            makeTransferRow({ id, status: 'progress', direction: 'up', name: id, startedAt: 2 }),
          ]),
        ]),
      );
      setSnapshot((prev) =>
        Object.fromEntries(
          Object.entries(prev).map(([id, row]) => [
            id,
            id === 'long' ? row : withStatus(row, 'done'),
          ]),
        ),
      );
      setSnapshot((prev) => ({ ...prev, long: withStatus(prev.long, 'done') }));
      assert.equal(getSnapshot().long?.status, 'done');
      assert.equal(calls.notifyTransfersComplete.length, 1);
      assert.equal(calls.notifyTransfersComplete[0]?.succeeded, COMPLETED_RETENTION + 1);
    }),
  ));

const dropFiles = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    path: `D:\\drop\\f${i}`,
    name: `f${i}`,
    isDirectory: false,
  }));
const remoteDropTarget = {
  kind: 'remote' as const,
  status: 'connected' as const,
  connectionId: 'c1',
  protocol: 'sftp' as const,
  path: '/upload',
  entries: [],
};

test('a selection larger than one admission round notifies once, when all of it is done', () =>
  withNotificationTimers(() =>
    withHarness(async ({ getApi, mockApi, calls }) => {
      mockApi._nextUpload.resolve({ ok: true });
      await act(async () => {
        await getApi().handleOsDropFiles(remoteDropTarget, dropFiles(150));
      });
      assert.equal(calls.upload.length, 150);
      assert.equal(calls.notifyTransfersComplete.length, 1);
      assert.equal(calls.notifyTransfersComplete[0]?.succeeded, 150);
    }),
  ));

test('stopping everything also stops the part of a selection not yet admitted', async () => {
  await withHarness(async ({ getApi, mockApi, calls }) => {
    let batch!: Promise<unknown>;
    await act(async () => {
      batch = getApi().handleOsDropFiles(remoteDropTarget, dropFiles(150));
    });
    let settled = false;
    void batch.then(() => {
      settled = true;
    });
    const admitted = calls.upload.length;
    assert.ok(admitted > 0 && admitted < 150);
    await act(async () => {
      getApi().stopAllTransfers();
    });
    assert.equal(settled, false);
    await act(async () => {
      mockApi._nextUpload.resolve({ ok: false, error: 'Cancelled', errorCode: 'cancelled' });
      await batch;
    });
    assert.equal(calls.upload.length, admitted);
  });
});

test('a progress event flushed after a folder walk settles cannot strand its row', async () => {
  await withHarness(async ({ getApi, mockApi, getSnapshot, emitProgress }) => {
    let attemptId = '';
    mockApi.transfer.recursive = async (intent) => {
      attemptId = intent.id;
      return { ok: true, outcome: 'complete', scanned: 2, completed: 2, errors: [] };
    };
    await act(async () => {
      await getApi().copyEntries(localFolderMove());
    });
    const id = Object.keys(getSnapshot())[0]!;
    assert.equal(getSnapshot()[id]!.status, 'done');

    // The backend batches in-progress payloads behind a flush timer, so the
    // walk's last one arrives after the command that sent it has resolved.
    act(() => {
      emitProgress({ id: attemptId, connectionId: '', status: 'progress', bytes: 8, total: 8 });
    });
    assert.equal(getSnapshot()[id]!.status, 'done');

    // Stop would otherwise mark a revived row 'cancelling' and wait forever
    // for an attempt the backend has already forgotten.
    await act(async () => {
      await getApi().stopTransfer(id);
    });
    assert.equal(getSnapshot()[id]!.status, 'done');
  });
});

test('a retry against a full queue leaves the row exactly as it was', async () => {
  await withHarness(async ({ getApi, getSnapshot, setSnapshot, calls }) => {
    const failed = makeTransferRow({
      id: 'failed',
      direction: 'down',
      protocol: 'sftp',
      name: 'x',
      bytes: 300,
      total: 1000,
      status: 'error',
      errorMessage: 'Connection lost',
      errorCode: 'connectionLost',
      connectionId: 'c1',
      remoteFile: '/x',
      localTarget: 'C:/x',
      startedAt: 1,
      attemptId: 'old-attempt',
    });
    setSnapshot(() => ({
      failed,
      ...Object.fromEntries(
        Array.from({ length: PENDING_TRANSFER_LIMIT }, (_, index) => [
          `busy-${index}`,
          makeTransferRow({
            id: `busy-${index}`,
            direction: 'down',
            protocol: 'sftp',
            name: `busy-${index}`,
            status: 'queued',
            connectionId: 'c2',
            remoteFile: `/busy-${index}`,
            localTarget: `C:/busy-${index}`,
            startedAt: 2,
          }),
        ]),
      ),
    }));
    await act(async () => {
      await assert.rejects(getApi().retryTransfer('failed'), /queue is full/);
    });
    assert.deepEqual(getSnapshot().failed, failed);
    assert.equal(calls.download.length, 0);
  });
});

test('a retry stopped while it waits for overwrite approval never starts', async () => {
  let answer!: (_decision: { action: 'overwrite' }) => void;
  await withHarness(
    async ({ getApi, getSnapshot, setSnapshot, mockApi, calls }) => {
      mockApi.fsLocal.list = async (path = '') => ({
        ok: true,
        path,
        entries: [{ name: 'x', isDirectory: false }],
      });
      setSnapshot(() => ({
        failed: makeTransferRow({
          id: 'failed',
          direction: 'down',
          protocol: 'sftp',
          name: 'x',
          status: 'error',
          connectionId: 'c1',
          remoteFile: '/x',
          localTarget: 'C:/x',
          startedAt: 1,
        }),
      }));
      let retry!: Promise<void>;
      act(() => {
        retry = getApi().retryTransfer('failed');
      });
      await act(async () => {
        await Promise.resolve();
      });
      assert.equal(getSnapshot().failed?.status, 'queued');
      await act(async () => {
        await getApi().stopTransfer('failed');
      });
      await act(async () => {
        answer({ action: 'overwrite' });
        await retry;
      });
      assert.equal(calls.download.length, 0, 'a stopped retry must not start the download');
      assert.equal(getSnapshot().failed?.status, 'stopped');
    },
    {
      confirmOverwrite: () =>
        new Promise<{ action: 'overwrite' }>((resolve) => {
          answer = resolve;
        }),
    },
  );
});

for (const policy of ['ask', 'skip', 'overwrite'] as const) {
  test('batch ' + policy + ' handles local case collisions and keeps new files', async () => {
    const confirm = vi.fn().mockResolvedValue({ action: 'overwrite' });
    await withHarness(
      async ({ getApi, mockApi }) => {
        const rename = vi.fn().mockResolvedValue({ ok: true });
        mockApi.fsLocal.rename = rename;
        mockApi.fsLocal.list = async (path = '') => ({ ok: true, path, entries: [] });
        const sourcePane = {
          ...localDropTarget,
          path: 'C:\\source',
          entries: ['exists.txt', 'new.txt'].map((name) => ({ name, isDirectory: false })),
        };
        const targetPane = {
          ...localDropTarget,
          entries: [{ name: 'EXISTS.txt', isDirectory: false }],
        };
        let result!: Awaited<ReturnType<TransfersApi['copyEntries']>>;
        await act(async () => {
          result = await getApi().copyEntries({
            sourcePane,
            targetPane,
            names: ['exists.txt', 'new.txt'],
            move: true,
          });
        });
        assert.deepEqual(
          rename.mock.calls.map((call) => call[0]),
          policy === 'skip'
            ? ['C:\\source\\new.txt']
            : ['C:\\source\\exists.txt', 'C:\\source\\new.txt'],
        );
        assert.equal(confirm.mock.calls.length, policy === 'ask' ? 1 : 0);
        assert.equal(result.sourceRetained, policy === 'skip');
        assert.equal(result.skipped, policy === 'skip' ? 1 : 0);
        assert.ok(
          rename.mock.calls.every(
            (call) => call[2] === (call[0].includes('exists') && policy !== 'skip'),
          ),
        );
      },
      { overwriteAction: policy, confirmOverwrite: confirm },
    );
  });
}

for (const operation of ['copy', 'drop', 'move'] as const) {
  test(operation + ' waits for batch approval and cancellation touches nothing', async () => {
    const question = createDeferred<{ action: 'skip' }>();
    const confirm = vi.fn(() => question.promise);
    await withHarness(
      async ({ getApi, mockApi }) => {
        const entry = { name: 'file.txt', isDirectory: false };
        const pane = { ...localDropTarget, entries: [entry] };
        const copy = vi.fn().mockResolvedValue({ ok: true });
        const rename = vi.fn().mockResolvedValue({ ok: true });
        mockApi.fsLocal.copyFile = copy;
        mockApi.fsLocal.rename = rename;
        mockApi.fsLocal.list = async (path = '') => ({ ok: true, path, entries: [entry] });
        let pending!: Promise<Awaited<ReturnType<TransfersApi['copyEntries']>>>;
        await act(async () => {
          pending =
            operation === 'copy'
              ? getApi().copyEntries({
                  sourcePane: { ...pane, path: 'C:\\source' },
                  targetPane: pane,
                  names: ['file.txt'],
                })
              : operation === 'drop'
                ? getApi().handleOsDropFiles(pane, [{ ...entry, path: 'C:\\source\\file.txt' }])
                : getApi().moveWithinPane(pane, ['file.txt'], 'sub', () => {});
        });
        assert.equal(confirm.mock.calls.length, 1);
        assert.equal(copy.mock.calls.length + rename.mock.calls.length, 0);
        await act(async () => {
          question.resolve({ action: 'skip' });
          const result = await pending;
          assert.equal(result.skipped, 1);
          assert.equal(result.sourceRetained, operation === 'move');
        });
        assert.equal(copy.mock.calls.length + rename.mock.calls.length, 0);
      },
      { confirmOverwrite: confirm },
    );
  });
}

test('batch skip-all and failed destination listing never start work', async () => {
  await withHarness(
    async ({ getApi, mockApi, errors, calls }) => {
      const entry = { name: 'exists', isDirectory: false };
      const pane = { ...localDropTarget, entries: [entry] };
      const copy = vi.fn();
      mockApi.fsLocal.copyFile = copy;
      let result!: Awaited<ReturnType<TransfersApi['copyEntries']>>;
      await act(async () => {
        result = await getApi().copyEntries({
          sourcePane: pane,
          targetPane: pane,
          names: ['exists'],
        });
      });
      assert.equal(result.skipped, 1);
      mockApi.fsLocal.list = async (path = '') => ({
        ok: false,
        path,
        entries: [],
        errorCode: 'notFound',
        error: 'Missing',
      });
      await act(async () => {
        result = await getApi().handleOsDropFiles(pane, [{ ...entry, path: 'D:\\exists' }], 'sub');
      });
      assert.equal(result.ok, false);
      assert.match(errors[0]!, /not found/i);
      assert.equal(copy.mock.calls.length + calls.upload.length, 0);
    },
    { overwriteAction: 'skip' },
  );
});

test('batch names preserve remote case and resolve folder conflicts upfront by mode', async () => {
  const previousApi = window.api;
  const entries = [{ name: 'EXISTS', isDirectory: false }, folderEntry];
  window.api = {
    ...tauriApi,
    session: { ...tauriApi.session, list: vi.fn().mockResolvedValue({ ok: true, entries }) },
  };
  const confirm = vi.fn().mockResolvedValue({ action: 'mergeSkip' });
  const { result, unmount } = renderHook(() =>
    useOverwriteApproval({ confirmOverwrite: confirm }, vi.fn()),
  );
  try {
    const target = {
      kind: 'remote' as const,
      connectionId: 'c1',
      path: '/',
      entries,
    };
    const sources = [{ name: 'exists', isDirectory: false }, folderEntry];
    assert.deepEqual(
      await result.current.approveBatch(target, undefined, ['exists', 'folder'], sources),
      {
        names: ['exists', 'folder'],
        overwrites: [],
        skipExisting: ['folder'],
        conflictPolicies: { folder: 'skip' },
        copies: {},
      },
    );
    assert.deepEqual(confirm.mock.calls, [['folder', 0, { kind: 'folder' }]]);
    // Native rename (Move to) never merges existing folders.
    confirm.mockClear();
    assert.deepEqual(
      await result.current.approveBatch(target, undefined, ['exists', 'folder'], sources, 'ignore'),
      { names: ['exists', 'folder'], overwrites: [], skipExisting: [], copies: {} },
    );
    assert.equal(confirm.mock.calls.length, 0);
  } finally {
    unmount();
    window.api = previousApi;
  }
});

test('batch rejects file-folder mismatches and still copies the other names', async () => {
  const confirm = vi.fn().mockResolvedValue({ action: 'overwrite' });
  await withHarness(
    async ({ getApi, mockApi, errors }) => {
      const copy = vi.fn().mockResolvedValue({ ok: true });
      mockApi.fsLocal.copyFile = copy;
      mockApi.fsLocal.validateCopy = async () => ({ ok: true });
      const sources = [
        { name: 'one', isDirectory: true },
        { name: 'two', isDirectory: false },
        { name: 'new', isDirectory: false },
      ];
      const targets = [
        { name: 'one', isDirectory: false },
        { name: 'two', isDirectory: true },
      ];
      mockApi.fsLocal.list = async (path = '') => ({ ok: true, path, entries: targets });
      await act(async () => {
        await getApi().copyEntries({
          sourcePane: { ...localDropTarget, path: 'C:\\source', entries: sources },
          targetPane: { ...localDropTarget, entries: targets },
          names: ['one', 'two', 'new'],
        });
      });
      assert.equal(confirm.mock.calls.length, 0);
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /one/);
      assert.match(errors[0]!, /two/);
      assert.match(errors[0]!, /a file and a folder can't replace each other/);
      assert.deepEqual(copy.mock.calls, [['C:\\source\\new', 'C:\\target\\new', false]]);
    },
    { confirmOverwrite: confirm },
  );
});

for (const kind of ['local', 'remote'] as const) {
  test('Move to uses ' + kind + ' rename, continues after failure and refreshes once', async () => {
    const confirm = vi.fn().mockResolvedValue({ action: 'overwrite' });
    await withHarness(
      async ({ getApi, mockApi, errors }) => {
        const entries = [
          { name: 'one', isDirectory: false },
          { name: 'two', isDirectory: true },
        ];
        const local = kind === 'local';
        const pane = {
          kind,
          path: local ? 'C:\\root' : '/root',
          connectionId: local ? null : 'session',
          entries,
        };
        const rename = vi
          .fn()
          .mockResolvedValueOnce({ ok: false, error: 'denied', errorCode: 'permissionDenied' })
          .mockResolvedValue({ ok: true });
        const refresh = vi.fn();
        if (local) {
          mockApi.fsLocal.rename = rename;
          mockApi.fsLocal.list = async (path = '') => ({ ok: true, path, entries: [entries[0]!] });
        } else {
          mockApi.session.rename = rename;
          mockApi.session.list = async () => ({ ok: true, entries: [entries[0]!] });
        }
        await act(async () => {
          await getApi().moveWithinPane(pane, ['one', 'two'], 'target', refresh);
        });
        assert.deepEqual(confirm.mock.calls, [
          [
            'one',
            0,
            {
              source: { path: local ? 'C:\\root\\one' : '/root/one' },
              destination: { path: local ? 'C:\\root\\target\\one' : '/root/target/one' },
            },
          ],
        ]);
        assert.deepEqual(
          rename.mock.calls,
          local
            ? [
                ['C:\\root\\one', 'C:\\root\\target\\one', true],
                ['C:\\root\\two', 'C:\\root\\target\\two', false],
              ]
            : [
                ['session', '/root/one', '/root/target/one', true],
                ['session', '/root/two', '/root/target/two', false],
              ],
        );
        assert.equal(errors.length, 1);
        assert.equal(refresh.mock.calls.length, 1);
      },
      { confirmOverwrite: confirm },
    );
  });
}

test('a cut with skipped conflicts stays on the clipboard after the other files move', async () => {
  await withHarness(
    async ({ getApi, mockApi }) => {
      const tab = makeTab('tab');
      Object.assign(tab.panes.a, {
        path: 'C:/source',
        entries: ['old', 'new'].map((name) => ({ name, isDirectory: false })),
        selected: new Set(['old', 'new']),
      });
      Object.assign(tab.panes.b, {
        kind: 'local',
        path: 'C:/target',
        entries: [{ name: 'OLD', isDirectory: false }],
      });
      const rename = vi.fn().mockResolvedValue({ ok: true });
      mockApi.fsLocal.rename = rename;
      mockApi.fsLocal.list = async (path = '') => ({ ok: true, path, entries: [] });
      const clipboard = renderHook(() =>
        useFileClipboard({
          browser: {
            panes: tab.panes,
            canCopyBetween: () => true,
            refreshPaneIfAt: async () => {},
          },
          transfers: getApi(),
        }),
      );
      try {
        act(() => clipboard.result.current.cutToClipboard('a', tab.panes.a));
        await act(async () => clipboard.result.current.pasteClipboard('b', tab.panes.b));
        assert.equal(rename.mock.calls.length, 1);
        assert.ok(rename.mock.calls[0]?.[0].endsWith('new'));
        assert.equal(clipboard.result.current.canPaste(tab.panes.b), true);
      } finally {
        clipboard.unmount();
      }
    },
    { overwriteAction: 'skip' },
  );
});

test('Move to replaces a target only after explicit approval', async () => {
  const confirm = vi.fn().mockResolvedValue({ action: 'overwrite' });
  await withHarness(
    async ({ getApi, mockApi }) => {
      const entry = { name: 'file', isDirectory: false };
      const pane = { ...localDropTarget, entries: [entry] };
      const rename = vi.fn().mockResolvedValue({ ok: true });
      mockApi.fsLocal.rename = rename;
      mockApi.fsLocal.list = async (path = '') => ({ ok: true, path, entries: [] });
      await act(async () => {
        await getApi().moveWithinPane(pane, ['file'], 'sub', () => {});
      });
      assert.equal(rename.mock.calls[0]?.[2], false);
      assert.equal(confirm.mock.calls.length, 0);
      mockApi.fsLocal.list = async (path = '') => ({ ok: true, path, entries: [entry] });
      await act(async () => {
        await getApi().moveWithinPane(pane, ['file'], 'sub', () => {});
      });
      assert.equal(rename.mock.calls[1]?.[2], true);
      assert.equal(confirm.mock.calls.length, 1);
    },
    { confirmOverwrite: confirm },
  );
});

test('local copies appear in Transfers while running and keep their final result', async () => {
  await withHarness(
    async ({ getApi, mockApi, getSnapshot }) => {
      const pending = createDeferred<CommandResult>();
      mockApi.fsLocal.validateCopy = async () => ({ ok: true });
      mockApi.fsLocal.copyFile = vi
        .fn()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValue({ ok: true });
      let operation!: Promise<unknown>;
      await act(async () => {
        operation = getApi().handleOsDropFiles(localDropTarget, [
          { path: 'C:\\source\\a.txt', name: 'a.txt', isDirectory: false, size: 42 },
        ]);
      });
      const row = Object.values(getSnapshot())[0]!;
      assert.equal(row.direction, 'local');
      assert.equal(row.status, 'progress');
      await act(async () => {
        pending.resolve({ ok: false, error: 'Disk full', errorCode: 'storageFull' });
        await operation;
      });
      assert.equal(getSnapshot()[row.id]?.status, 'error');
      assert.equal(getSnapshot()[row.id]?.errorCode, 'storageFull');
      // The row says it in the interface language, not in the backend's words.
      assert.equal(getSnapshot()[row.id]?.errorMessage, friendlyError({ code: 'storageFull' }));
      assert.notEqual(getSnapshot()[row.id]?.errorMessage, 'Disk full');
      await act(async () => {
        await Promise.all([getApi().retryTransfer(row.id), getApi().retryTransfer(row.id)]);
      });
      assert.equal(getSnapshot()[row.id]?.status, 'done');
      assert.equal(getSnapshot()[row.id]?.bytes, 42);
      assert.equal(Object.keys(getSnapshot()).length, 1);
      assert.equal(vi.mocked(mockApi.fsLocal.copyFile).mock.calls.length, 2);
    },
    { overwriteAction: 'overwrite' },
  );
});

test('mixed file and folder conflicts resolve upfront in one flow before transfers start', async () => {
  const firstAnswer = createDeferred<NameConflictDecision>();
  const secondAnswer = createDeferred<NameConflictDecision>();
  const prompts: Array<[string, number, NameConflictPromptOptions | undefined]> = [];
  const confirmOverwrite = vi.fn(
    (name: string, remaining: number, options?: NameConflictPromptOptions) => {
      prompts.push([name, remaining, options]);
      return prompts.length === 1 ? firstAnswer.promise : secondAnswer.promise;
    },
  );
  await withHarness(
    async ({ getApi, mockApi }) => {
      const entries = [
        { name: 'file.txt', isDirectory: false, size: 1 },
        { name: 'v1.2', isDirectory: true },
      ];
      let listCalls = 0;
      mockApi.fsLocal.list = async (path = '') => {
        listCalls++;
        return { ok: true, path, entries };
      };
      mockApi.fsLocal.validateCopy = async () => ({ ok: true });
      const copy = vi.fn().mockResolvedValue({ ok: true });
      const recursive = vi.fn().mockResolvedValue({
        ok: true,
        outcome: 'complete',
        scanned: 1,
        completed: 1,
        errors: [],
      });
      mockApi.fsLocal.copyFile = copy;
      mockApi.transfer.recursive = recursive;
      let run!: Promise<unknown>;
      await act(async () => {
        run = getApi().copyEntries({
          sourcePane: { ...localDropTarget, path: 'C:\\source', entries },
          targetPane: { ...localDropTarget, entries },
          names: ['file.txt', 'v1.2'],
        });
        await Promise.resolve();
      });
      // First prompt warns that remaining conflicts include a folder; nothing starts yet.
      assert.deepEqual(prompts, [
        [
          'file.txt',
          1,
          {
            remainingIncludesFolders: true,
            source: { path: 'C:\\source\\file.txt', size: 1 },
            destination: { path: 'C:\\target\\file.txt', size: 1 },
          },
        ],
      ]);
      assert.equal(copy.mock.calls.length, 0);
      assert.equal(recursive.mock.calls.length, 0);

      // Answering only the file still holds transfers until the folder prompt settles.
      await act(async () => {
        firstAnswer.resolve({ action: 'overwrite', applyToAll: false });
        await Promise.resolve();
      });
      assert.deepEqual(prompts[1], [
        'v1.2',
        0,
        {
          kind: 'folder',
          source: { path: 'C:\\source\\v1.2' },
          destination: { path: 'C:\\target\\v1.2' },
        },
      ]);
      assert.equal(copy.mock.calls.length, 0);
      assert.equal(recursive.mock.calls.length, 0);

      await act(async () => {
        secondAnswer.resolve({ action: 'mergeSkip', applyToAll: false });
        await run;
      });
      // One upfront live listing shared by all items; no second listing when launching folder.
      assert.equal(listCalls, 1);
      assert.deepEqual(copy.mock.calls, [['C:\\source\\file.txt', 'C:\\target\\file.txt', true]]);
      assert.equal(recursive.mock.calls.length, 1);
      const intent = recursive.mock.calls[0]![0] as RecursiveIntent;
      assert.equal(intent.target.path, 'C:\\target\\v1.2');
      assert.equal(intent.overwrite, false);
      assert.equal(intent.skipExisting, true);
    },
    { confirmOverwrite },
  );
});

for (const scenario of [
  { order: 'fileFirst', action: 'overwrite' },
  { order: 'fileFirst', action: 'copy' },
  { order: 'fileFirst', action: 'skip' },
  { order: 'folderFirst', action: 'overwrite' },
  { order: 'folderFirst', action: 'copy' },
  { order: 'folderFirst', action: 'skip' },
  { order: 'folderFirst', action: 'mergeSkip' },
] as const) {
  test(`Apply to all in a mixed batch (${scenario.order} -> ${scenario.action}) resolves both files and folders in one prompt`, async () => {
    const confirmCalls: Array<[string, number, NameConflictPromptOptions | undefined]> = [];
    const confirmOverwrite = vi.fn(
      async (name: string, remaining: number, options?: NameConflictPromptOptions) => {
        confirmCalls.push([name, remaining, options]);
        return { action: scenario.action, applyToAll: true };
      },
    );
    await withHarness(
      async ({ getApi, mockApi }) => {
        const entries =
          scenario.order === 'fileFirst'
            ? [
                { name: 'file.txt', isDirectory: false, size: 1 },
                { name: 'v1.2', isDirectory: true },
              ]
            : [
                { name: 'v1.2', isDirectory: true },
                { name: 'file.txt', isDirectory: false, size: 1 },
              ];
        mockApi.fsLocal.list = async (path = '') => ({ ok: true, path, entries });
        mockApi.fsLocal.validateCopy = async () => ({ ok: true });
        const copy = vi.fn().mockResolvedValue({ ok: true });
        const recursive = vi.fn().mockResolvedValue({
          ok: true,
          outcome: 'complete',
          scanned: 1,
          completed: 1,
          errors: [],
        });
        mockApi.fsLocal.copyFile = copy;
        mockApi.transfer.recursive = recursive;
        await act(async () => {
          await getApi().copyEntries({
            sourcePane: { ...localDropTarget, path: 'C:\\source', entries },
            targetPane: { ...localDropTarget, entries },
            names: entries.map((entry) => entry.name),
          });
        });
        assert.equal(confirmCalls.length, 1);
        assert.deepEqual(
          confirmCalls[0],
          scenario.order === 'fileFirst'
            ? [
                'file.txt',
                1,
                {
                  remainingIncludesFolders: true,
                  source: { path: 'C:\\source\\file.txt', size: 1 },
                  destination: { path: 'C:\\target\\file.txt', size: 1 },
                },
              ]
            : [
                'v1.2',
                1,
                {
                  kind: 'folder',
                  source: { path: 'C:\\source\\v1.2' },
                  destination: { path: 'C:\\target\\v1.2' },
                },
              ],
        );
        if (scenario.action === 'overwrite') {
          assert.deepEqual(copy.mock.calls, [
            ['C:\\source\\file.txt', 'C:\\target\\file.txt', true],
          ]);
          const intent = recursive.mock.calls[0]![0] as RecursiveIntent;
          assert.equal(intent.target.path, 'C:\\target\\v1.2');
          assert.equal(intent.overwrite, true);
          assert.equal(intent.skipExisting, false);
        } else if (scenario.action === 'copy') {
          assert.deepEqual(copy.mock.calls, [
            ['C:\\source\\file.txt', 'C:\\target\\file (copy).txt', false],
          ]);
          const intent = recursive.mock.calls[0]![0] as RecursiveIntent;
          assert.equal(intent.target.path, 'C:\\target\\v1.2 (copy)');
          assert.equal(intent.overwrite, false);
          assert.equal(intent.skipExisting, false);
        } else if (scenario.action === 'skip') {
          assert.equal(copy.mock.calls.length, 0);
          assert.equal(recursive.mock.calls.length, 0);
        } else {
          // mergeSkip on folder keeps existing sibling file untouched (skipped).
          assert.equal(copy.mock.calls.length, 0);
          const intent = recursive.mock.calls[0]![0] as RecursiveIntent;
          assert.equal(intent.target.path, 'C:\\target\\v1.2');
          assert.equal(intent.overwrite, false);
          assert.equal(intent.skipExisting, true);
        }
      },
      { confirmOverwrite },
    );
  });
}

test('OS drop routes folder mergeSkip, copy, duplicate folder basenames and Object.prototype names in one listing', async () => {
  const decisions: NameConflictDecision[] = [
    { action: 'mergeSkip' },
    { action: 'copy' },
    { action: 'copy' },
    { action: 'overwrite' },
  ];
  let decisionIndex = 0;
  const confirmOverwrite = vi.fn(async () => decisions[decisionIndex++]!);
  await withHarness(
    async ({ getApi, mockApi }) => {
      const existing = [
        { name: 'assets', isDirectory: true },
        { name: 'release.2026', isDirectory: true },
        { name: 'constructor', isDirectory: true },
      ];
      let listCalls = 0;
      mockApi.session.list = async () => {
        listCalls++;
        return { ok: true, entries: existing };
      };
      const intents: RecursiveIntent[] = [];
      mockApi.transfer.recursive = async (intent) => {
        intents.push(intent);
        return { ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] };
      };
      await act(async () => {
        await getApi().handleOsDropFiles(
          {
            ...remoteDropTarget,
            entries: existing,
          },
          [
            { path: 'D:\\a\\assets', name: 'assets', isDirectory: true },
            { path: 'D:\\b\\assets', name: 'assets', isDirectory: true },
            { path: 'D:\\drop\\release.2026', name: 'release.2026', isDirectory: true },
            { path: 'D:\\drop\\constructor', name: 'constructor', isDirectory: true },
          ],
        );
      });
      assert.equal(listCalls, 1);
      assert.equal(confirmOverwrite.mock.calls.length, 4);
      const bySource = new Map(intents.map((intent) => [intent.source.path, intent]));
      assert.equal(bySource.get('D:\\a\\assets')?.target.path, '/upload/assets');
      assert.equal(bySource.get('D:\\a\\assets')?.overwrite, false);
      assert.equal(bySource.get('D:\\a\\assets')?.skipExisting, true);
      assert.equal(bySource.get('D:\\b\\assets')?.target.path, '/upload/assets (copy)');
      assert.equal(bySource.get('D:\\b\\assets')?.overwrite, false);
      assert.equal(bySource.get('D:\\b\\assets')?.skipExisting, false);
      assert.equal(
        bySource.get('D:\\drop\\release.2026')?.target.path,
        '/upload/release.2026 (copy)',
      );
      assert.equal(bySource.get('D:\\drop\\constructor')?.target.path, '/upload/constructor');
      assert.equal(bySource.get('D:\\drop\\constructor')?.overwrite, true);
    },
    { confirmOverwrite },
  );
});

test('mixed remote folder move warns of folders, never overwrites an existing remote folder via applyToAll, and preserves dotted copy names', async () => {
  const promptCalls: Array<[string, number, NameConflictPromptOptions | undefined]> = [];
  const confirmOverwrite = vi.fn(
    async (name: string, remaining: number, options?: NameConflictPromptOptions) => {
      promptCalls.push([name, remaining, options]);
      return promptCalls.length === 1
        ? { action: 'overwrite' as const, applyToAll: true }
        : { action: 'copy' as const };
    },
  );
  await withHarness(
    async ({ getApi, mockApi }) => {
      const entries = [
        { name: 'a.txt', isDirectory: false, size: 1 },
        { name: 'v1.2', isDirectory: true },
      ];
      mockApi.session.list = async () => ({ ok: true, entries });
      const rename = vi.fn().mockResolvedValue({ ok: true });
      mockApi.session.rename = rename;
      const submitted: RecursiveIntent[] = [];
      mockApi.transfer.recursive = async (intent) => {
        submitted.push(intent);
        return { ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] };
      };
      await act(async () => {
        await getApi().copyEntries({
          sourcePane: {
            kind: 'remote',
            status: 'connected',
            connectionId: 'c1',
            protocol: 'webdav',
            path: '/source',
            entries,
          },
          targetPane: {
            kind: 'remote',
            status: 'connected',
            connectionId: 'c1',
            protocol: 'webdav',
            path: '/target',
            entries: [],
          },
          names: ['a.txt', 'v1.2'],
          move: true,
        });
      });
      // First prompt warns of remaining folder; second still prompts explicitly with allowMerge: false
      // because file overwrite must never recursively wipe a WebDAV folder via MOVE Overwrite: T.
      assert.deepEqual(promptCalls, [
        [
          'a.txt',
          1,
          {
            remainingIncludesFolders: true,
            source: { path: '/source/a.txt', size: 1 },
            destination: { path: '/target/a.txt', size: 1 },
          },
        ],
        [
          'v1.2',
          0,
          {
            kind: 'folder',
            allowMerge: false,
            source: { path: '/source/v1.2' },
            destination: { path: '/target/v1.2' },
          },
        ],
      ]);
      assert.deepEqual(rename.mock.calls, [['c1', '/source/a.txt', '/target/a.txt', true]]);
      assert.equal(submitted.length, 1);
      assert.equal(submitted[0]?.target.path, '/target/v1.2 (copy)');
      assert.equal(submitted[0]?.overwrite, false);
    },
    { confirmOverwrite },
  );
});

test('retrying a stopped dotted remote folder move preserves dots in the copy name', async () => {
  const confirmOverwrite = vi.fn(
    async (_path: string, _remaining: number, _options?: NameConflictPromptOptions) => ({
      action: 'copy' as const,
    }),
  );
  await withHarness(
    async ({ getApi, mockApi, setSnapshot }) => {
      mockApi.session.list = async () => ({
        ok: true,
        entries: [{ name: 'v1.2', isDirectory: true }],
      });
      const submitted: RecursiveIntent[] = [];
      mockApi.transfer.recursive = async (intent) => {
        submitted.push(intent);
        return { ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] };
      };
      setSnapshot(() => ({
        r1: {
          id: 'r1',
          direction: 'recursive',
          name: '/source/v1.2',
          intent: {
            id: 'r1',
            source: { kind: 'remote', connectionId: 'c1', path: '/source/v1.2' },
            target: { kind: 'remote', connectionId: 'c1', path: '/target/v1.2' },
            moving: true,
            overwrite: false,
            skipExisting: false,
          },
          bytes: 0,
          status: 'stopped',
          startedAt: 1,
        },
      }));
      await act(async () => {
        await getApi().retryTransfer('r1');
      });
      assert.deepEqual(confirmOverwrite.mock.calls, [
        [
          '/target/v1.2',
          0,
          {
            kind: 'folder',
            allowMerge: false,
            source: { path: '/source/v1.2' },
            destination: { path: '/target/v1.2' },
          },
        ],
      ]);
      assert.equal(submitted[0]?.target.path, '/target/v1.2 (copy)');
      assert.equal(submitted[0]?.overwrite, false);
    },
    { confirmOverwrite },
  );
});

test('Move to never prompts to merge an existing folder or renames over it', async () => {
  const confirmOverwrite = vi.fn().mockResolvedValue({ action: 'overwrite' });
  await withHarness(
    async ({ getApi, mockApi }) => {
      const rename = vi.fn().mockResolvedValue({
        ok: false,
        error: 'Already exists',
        errorCode: 'alreadyExists',
      });
      mockApi.session.rename = rename;
      mockApi.session.list = async () => ({
        ok: true,
        entries: [{ name: 'assets', isDirectory: true }],
      });
      await act(async () => {
        await getApi().moveWithinPane(
          {
            kind: 'remote',
            path: '/root',
            connectionId: 'c1',
            entries: [{ name: 'assets', isDirectory: true }],
          },
          ['assets'],
          'sub',
          () => {},
        );
      });
      assert.equal(confirmOverwrite.mock.calls.length, 0);
      assert.deepEqual(rename.mock.calls, [['c1', '/root/assets', '/root/sub/assets', false]]);
    },
    { confirmOverwrite },
  );
});

test('retryAllTransfers shares one applyToAll decision across stopped files and folders', async () => {
  const confirmCalls: Array<[string, number, NameConflictPromptOptions | undefined]> = [];
  const confirmOverwrite = vi.fn(
    async (name: string, remaining: number, options?: NameConflictPromptOptions) => {
      confirmCalls.push([name, remaining, options]);
      return { action: 'overwrite' as const, applyToAll: true };
    },
  );
  await withHarness(
    async ({ getApi, setSnapshot, mockApi }) => {
      mockApi.fsLocal.list = async () => ({
        ok: true,
        path: 'C:\\target',
        entries: [
          { name: 'a.txt', isDirectory: false, size: 1, modified: '' },
          { name: 'folder', isDirectory: true },
        ],
      });
      const downloads: Array<{ target: string; overwrite: boolean | undefined }> = [];
      mockApi.transfer.download = async (_conn, _id, _remote, localTarget, _resume, overwrite) => {
        downloads.push({ target: localTarget, overwrite });
        return { ok: true };
      };
      const recursives: RecursiveIntent[] = [];
      mockApi.transfer.recursive = async (intent) => {
        recursives.push(intent);
        return { ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] };
      };
      setSnapshot(() => ({
        f1: {
          id: 'f1',
          direction: 'down',
          name: 'a.txt',
          connectionId: 'c1',
          protocol: 'sftp',
          remoteFile: '/a.txt',
          localTarget: 'C:\\target\\a.txt',
          status: 'stopped',
          bytes: 0,
          total: 10,
          startedAt: 0,
        },
        d1: {
          id: 'd1',
          direction: 'recursive',
          name: '/folder',
          intent: {
            id: 'd1',
            source: { kind: 'remote', connectionId: 'c1', path: '/folder' },
            target: { kind: 'local', path: 'C:\\target\\folder' },
            moving: false,
            overwrite: false,
            skipExisting: false,
          },
          bytes: 0,
          status: 'stopped',
          startedAt: 1,
        },
      }));
      await act(async () => {
        await getApi().retryAllTransfers();
      });
      assert.equal(confirmCalls.length, 1);
      assert.deepEqual(confirmCalls[0], [
        'C:\\target\\a.txt',
        1,
        {
          remainingIncludesFolders: true,
          source: { path: '/a.txt', size: 10 },
          destination: { path: 'C:\\target\\a.txt', size: 1 },
        },
      ]);
      assert.deepEqual(downloads, [{ target: 'C:\\target\\a.txt', overwrite: true }]);
      assert.equal(recursives.length, 1);
      assert.equal(recursives[0]?.overwrite, true);
      assert.equal(recursives[0]?.skipExisting, false);
    },
    { overwriteAction: 'ask', confirmOverwrite },
  );
});

for (const action of ['mergeSkip', 'copy'] as const) {
  test(`retryAllTransfers applies folder ${action} + applyToAll across stopped folders and files`, async () => {
    const confirmOverwrite = vi.fn(async () => ({ action, applyToAll: true }));
    await withHarness(
      async ({ getApi, setSnapshot, mockApi }) => {
        mockApi.fsLocal.list = async () => ({
          ok: true,
          path: 'C:\\target',
          entries: [
            { name: 'v1.2', isDirectory: true },
            { name: 'a.txt', isDirectory: false, size: 1, modified: '' },
          ],
        });
        const downloads: string[] = [];
        mockApi.transfer.download = async (_conn, _id, _remote, localTarget) => {
          downloads.push(localTarget);
          return { ok: true };
        };
        const recursives: RecursiveIntent[] = [];
        mockApi.transfer.recursive = async (intent) => {
          recursives.push(intent);
          return { ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] };
        };
        setSnapshot(() => ({
          d1: {
            id: 'd1',
            direction: 'recursive',
            name: '/v1.2',
            intent: {
              id: 'd1',
              source: { kind: 'remote', connectionId: 'c1', path: '/v1.2' },
              target: { kind: 'local', path: 'C:\\target\\v1.2' },
              moving: false,
              overwrite: false,
              skipExisting: false,
            },
            bytes: 0,
            status: 'stopped',
            startedAt: 0,
          },
          f1: {
            id: 'f1',
            direction: 'down',
            name: 'a.txt',
            connectionId: 'c1',
            protocol: 'sftp',
            remoteFile: '/a.txt',
            localTarget: 'C:\\target\\a.txt',
            status: 'stopped',
            bytes: 0,
            total: 10,
            startedAt: 1,
          },
        }));
        await act(async () => {
          await getApi().retryAllTransfers();
        });
        assert.equal(confirmOverwrite.mock.calls.length, 1);
        assert.equal(recursives.length, 1);
        if (action === 'mergeSkip') {
          assert.equal(recursives[0]?.target.path, 'C:\\target\\v1.2');
          assert.equal(recursives[0]?.overwrite, false);
          assert.equal(recursives[0]?.skipExisting, true);
          assert.deepEqual(downloads, []);
        } else {
          assert.equal(recursives[0]?.target.path, 'C:\\target\\v1.2 (copy)');
          assert.equal(recursives[0]?.overwrite, false);
          assert.equal(recursives[0]?.skipExisting, false);
          assert.deepEqual(downloads, ['C:\\target\\a (copy).txt']);
        }
      },
      { overwriteAction: 'ask', confirmOverwrite },
    );
  });
}

test('approveTarget decrements batch remaining counters even when listing or type check fails', async () => {
  const previousApi = window.api;
  const list = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, error: 'Offline' })
    .mockResolvedValueOnce({
      ok: true,
      entries: [{ name: 'a.txt', isDirectory: false }],
    });
  window.api = { ...tauriApi, session: { ...tauriApi.session, list } };
  const confirm = vi.fn().mockResolvedValue({ action: 'overwrite' });
  const { result, unmount } = renderHook(() =>
    useOverwriteApproval({ confirmOverwrite: confirm }, vi.fn()),
  );
  try {
    const batch = {
      remaining: 2,
      remainingFolders: 1,
      occupiedByParent: new Map<string, Set<string>>(),
      listingsByParent: new Map(),
    };
    await assert.rejects(() =>
      result.current.approveTarget(
        { kind: 'remote', connectionId: 'c1', path: '/bad/folder', isDirectory: true, merge: true },
        batch,
      ),
    );
    await result.current.approveTarget(
      { kind: 'remote', connectionId: 'c1', path: '/ok/a.txt' },
      batch,
    );
    assert.deepEqual(confirm.mock.calls, [['/ok/a.txt', 0]]);
  } finally {
    unmount();
    window.api = previousApi;
  }
});

test('one batch can copy, overwrite and skip different files without replacing a copy target', async () => {
  const decisions = { 'copy.txt': 'copy', 'replace.txt': 'overwrite', 'skip.txt': 'skip' } as const;
  const confirm = vi.fn(async (name: string, _remaining: number) => ({
    action: decisions[name as keyof typeof decisions],
  }));
  await withHarness(
    async ({ getApi, mockApi }) => {
      const sources = [...Object.keys(decisions), 'new.txt'].map((name) => ({
        name,
        isDirectory: false,
      }));
      const copy = vi.fn().mockResolvedValue({ ok: true });
      mockApi.fsLocal.copyFile = copy;
      mockApi.fsLocal.validateCopy = async () => ({ ok: true });
      await act(async () => {
        await getApi().copyEntries({
          sourcePane: { ...localDropTarget, path: 'C:\\source', entries: sources },
          targetPane: {
            ...localDropTarget,
            entries: [...sources.slice(0, 3), { name: 'COPY (copy).TXT', isDirectory: false }],
          },
          names: sources.map((entry) => entry.name),
        });
      });
      assert.deepEqual(copy.mock.calls, [
        ['C:\\source\\copy.txt', 'C:\\target\\copy (copy 2).txt', false],
        ['C:\\source\\replace.txt', 'C:\\target\\replace.txt', true],
        ['C:\\source\\new.txt', 'C:\\target\\new.txt', false],
      ]);
      assert.deepEqual(
        confirm.mock.calls.map((call) => [call[0], call[1]]),
        [
          ['copy.txt', 2],
          ['replace.txt', 1],
          ['skip.txt', 0],
        ],
      );
    },
    { confirmOverwrite: confirm },
  );
});

test('Apply to all reuses the copy decision and reserves every generated name', async () => {
  const confirm = vi.fn().mockResolvedValue({ action: 'copy', applyToAll: true });
  const { result, unmount } = renderHook(() =>
    useOverwriteApproval({ confirmOverwrite: confirm }, vi.fn()),
  );
  try {
    const approved = await result.current.approveBatch(
      {
        kind: 'local',
        path: 'C:\\target',
        entries: [
          { name: 'a.txt', isDirectory: false },
          { name: 'b.txt', isDirectory: false },
          { name: 'a (copy).txt', isDirectory: false },
        ],
      },
      undefined,
      ['a.txt', 'b.txt'],
      [
        { name: 'a.txt', isDirectory: false },
        { name: 'b.txt', isDirectory: false },
      ],
    );
    assert.deepEqual(approved, {
      names: ['a.txt', 'b.txt'],
      overwrites: [],
      skipExisting: [],
      copies: { 'a.txt': 'a (copy 2).txt', 'b.txt': 'b (copy).txt' },
    });
    assert.equal(confirm.mock.calls.length, 1);
  } finally {
    unmount();
  }
});

test('copy decisions reach download and server-to-server destinations with overwrite disabled', async () => {
  for (const targetKind of ['local', 'remote'] as const) {
    await withHarness(
      async ({ getApi, mockApi }) => {
        const download = vi.fn().mockResolvedValue({ ok: true });
        const remoteCopy = vi.fn().mockResolvedValue({ ok: true });
        mockApi.transfer.download = download;
        mockApi.transfer.remoteCopy = remoteCopy;
        mockApi.session.list = async () => ({
          ok: true,
          entries: [{ name: 'file.txt', isDirectory: false }],
        });
        mockApi.fsLocal.list = async (path = '') => ({
          ok: true,
          path,
          entries: [{ name: 'file.txt', isDirectory: false }],
        });
        await act(async () => {
          await getApi().copyEntries({
            sourcePane: {
              kind: 'remote',
              status: 'connected',
              connectionId: 'source',
              protocol: 'sftp',
              path: '/source',
              entries: [{ name: 'file.txt', isDirectory: false }],
            },
            targetPane: {
              kind: targetKind,
              status: 'connected',
              connectionId: targetKind === 'remote' ? 'target' : null,
              protocol: targetKind === 'remote' ? 'sftp' : null,
              path: targetKind === 'remote' ? '/target' : 'C:\\target',
              entries: [{ name: 'file.txt', isDirectory: false }],
            },
            names: ['file.txt'],
          });
        });
        if (targetKind === 'local') {
          assert.equal(download.mock.calls[0]?.[3], 'C:\\target\\file (copy).txt');
          assert.equal(download.mock.calls[0]?.[5], false);
        } else {
          assert.equal(remoteCopy.mock.calls[0]?.[4], '/target/file (copy).txt');
          assert.equal(remoteCopy.mock.calls[0]?.[5], false);
        }
      },
      { confirmOverwrite: async () => ({ action: 'copy' }) },
    );
  }
});

test('copy decisions reach OS uploads and Move with overwrite disabled', async () => {
  await withHarness(
    async ({ getApi, mockApi, calls }) => {
      mockApi._nextUpload.resolve({ ok: true });
      await act(async () => {
        await getApi().handleOsDropFiles(
          {
            ...remoteDropTarget,
            entries: [{ name: 'file.txt', isDirectory: false }],
          },
          [{ path: 'D:\\drop\\file.txt', name: 'file.txt', isDirectory: false }],
        );
      });
      assert.equal(calls.upload[0]?.remoteTarget, '/upload/file (copy).txt');
      assert.equal(calls.upload[0]?.overwrite, false);

      const rename = vi.fn().mockResolvedValue({ ok: true });
      mockApi.fsLocal.rename = rename;
      mockApi.fsLocal.list = async (path = '') => ({
        ok: true,
        path,
        entries: [{ name: 'file.txt', isDirectory: false }],
      });
      await act(async () => {
        await getApi().moveWithinPane(
          { ...localDropTarget, entries: [{ name: 'file.txt', isDirectory: false }] },
          ['file.txt'],
          'sub',
          () => {},
        );
      });
      assert.deepEqual(rename.mock.calls[0], [
        'C:\\target\\file.txt',
        'C:\\target\\sub\\file (copy).txt',
        false,
      ]);
    },
    { confirmOverwrite: async () => ({ action: 'copy' }) },
  );
});

for (const direction of ['up', 'down', 'copy', 'local'] as const) {
  test(`rejected ${direction} IPC settles initial and retried rows as error`, async () => {
    await withHarness(
      async ({ getApi, mockApi, getSnapshot, errors }) => {
        let message = 'IPC lost';
        const fail = async (): Promise<CommandResult> => {
          throw new Error(message);
        };
        mockApi.transfer.upload = fail;
        mockApi.transfer.download = fail;
        mockApi.transfer.remoteCopy = fail;
        mockApi.fsLocal.validateCopy = async () => ({ ok: true });
        mockApi.fsLocal.copyFile = fail;

        await act(async () => {
          if (direction === 'up') {
            await getApi().runUpload('c1', 'sftp', 'C:\\src\\a.txt', 'a.txt', '/dst', 10, true);
          } else if (direction === 'down') {
            await getApi().runDownload('c1', 'sftp', '/src/a.txt', 'a.txt', 'C:\\dst', true, true);
          } else if (direction === 'local') {
            await getApi().handleOsDropFiles(localDropTarget, [
              { path: 'C:\\src\\a.txt', name: 'a.txt', isDirectory: false, size: 10 },
            ]);
          } else {
            await getApi().copyEntries({
              sourcePane: {
                kind: 'remote',
                status: 'connected',
                connectionId: 'c1',
                protocol: 'sftp',
                path: '/src',
                entries: [{ name: 'a.txt', isDirectory: false, size: 10 }],
              },
              targetPane: {
                kind: 'remote',
                status: 'connected',
                connectionId: 'c2',
                protocol: 'sftp',
                path: '/dst',
                entries: [],
              },
              names: ['a.txt'],
            });
          }
        });

        const row = Object.values(getSnapshot())[0]!;
        assert.equal(row.status, 'error');
        assert.match(row.errorMessage ?? '', /IPC lost/);
        assert.equal(errors.length, 1);

        message = 'Retry IPC lost';
        await act(async () => {
          await getApi().retryTransfer(row.id);
        });
        assert.equal(getSnapshot()[row.id]?.status, 'error');
        assert.match(getSnapshot()[row.id]?.errorMessage ?? '', /Retry IPC lost/);
      },
      { overwriteAction: 'overwrite' },
    );
  });
}

for (const direction of ['local', 'up'] as const) {
  test(`rejected overwrite check during ${direction} retry settles the row as error`, async () => {
    await withHarness(async ({ getApi, mockApi, getSnapshot, setSnapshot }) => {
      mockApi.fsLocal.list = async () => {
        throw new Error('Listing failed');
      };
      mockApi.session.list = async () => {
        throw new Error('Listing failed');
      };
      setSnapshot(() => ({
        t1:
          direction === 'local'
            ? {
                id: 't1',
                direction: 'local',
                name: 'a.txt',
                localFile: 'C:\\src\\a.txt',
                localTarget: 'C:\\dst\\a.txt',
                bytes: 0,
                total: 10,
                status: 'stopped',
                startedAt: 1,
              }
            : makeTransferRow({
                id: 't1',
                direction: 'up',
                name: 'a.txt',
                status: 'stopped',
                connectionId: 'c1',
                localFile: 'C:\\src\\a.txt',
                remoteTarget: '/dst/a.txt',
              }),
      }));
      await act(async () => {
        await getApi().retryTransfer('t1');
      });
      assert.equal(getSnapshot().t1?.status, 'error');
      assert.match(getSnapshot().t1?.errorMessage ?? '', /Listing failed/);
    });
  });
}

for (const direction of ['local', 'up'] as const) {
  for (const decision of ['overwrite', 'skip'] as const) {
    test(`removing a ${direction} row during retry confirmation (${decision}) leaves no ghost row or IPC`, async () => {
      const answer = createDeferred<{ action: 'overwrite' | 'skip' }>();
      const confirmOverwrite = vi.fn(
        (_path: string, _remaining: number, _options?: NameConflictPromptOptions) => answer.promise,
      );
      await withHarness(
        async ({ getApi, mockApi, getSnapshot, setSnapshot }) => {
          const copyFile = vi.fn().mockResolvedValue({ ok: true });
          const upload = vi.fn().mockResolvedValue({ ok: true });
          mockApi.fsLocal.copyFile = copyFile;
          mockApi.transfer.upload = upload;
          mockApi.fsLocal.list = async (path = '') => ({
            ok: true,
            path,
            entries: [{ name: 'a.txt', isDirectory: false }],
          });
          mockApi.session.list = async () => ({
            ok: true,
            entries: [{ name: 'a.txt', isDirectory: false }],
          });
          setSnapshot(() => ({
            t1:
              direction === 'local'
                ? {
                    id: 't1',
                    direction: 'local',
                    name: 'a.txt',
                    localFile: 'C:\\src\\a.txt',
                    localTarget: 'C:\\dst\\a.txt',
                    bytes: 0,
                    total: 10,
                    status: 'stopped',
                    startedAt: 1,
                  }
                : makeTransferRow({
                    id: 't1',
                    direction: 'up',
                    name: 'a.txt',
                    status: 'stopped',
                    connectionId: 'c1',
                    localFile: 'C:\\src\\a.txt',
                    remoteTarget: '/dst/a.txt',
                  }),
          }));
          let retrying!: Promise<void>;
          await act(async () => {
            retrying = getApi().retryTransfer('t1');
            await Promise.resolve();
          });
          assert.equal(confirmOverwrite.mock.calls.length, 1);
          setSnapshot(() => ({}));
          await act(async () => {
            answer.resolve({ action: decision });
            await retrying;
          });
          assert.deepEqual(getSnapshot(), {});
          assert.equal(copyFile.mock.calls.length, 0);
          assert.equal(upload.mock.calls.length, 0);
        },
        { confirmOverwrite },
      );
    });
  }
}

for (const decision of ['overwrite', 'skip'] as const) {
  test(`removing a recursive row during merge confirmation (${decision}) leaves no ghost row or backend walk`, async () => {
    const answer = createDeferred<NameConflictDecision>();
    const confirmOverwrite = vi.fn(() => answer.promise);
    await withHarness(
      async ({ getApi, mockApi, getSnapshot, setSnapshot }) => {
        const recursive = vi.fn().mockResolvedValue({
          ok: true,
          outcome: 'complete',
          scanned: 1,
          completed: 1,
          errors: [],
        });
        mockApi.transfer.recursive = recursive;
        mockApi.fsLocal.list = async (path = '') => ({
          ok: true,
          path,
          entries: [folderEntry],
        });
        setSnapshot(() => ({
          t1: {
            id: 't1',
            direction: 'recursive',
            name: 'C:\\source\\folder',
            intent: {
              id: 't1',
              source: { kind: 'local', path: 'C:\\source\\folder' },
              target: { kind: 'local', path: 'C:\\target\\folder' },
              moving: false,
              overwrite: false,
              skipExisting: false,
            },
            bytes: 0,
            status: 'stopped',
            startedAt: 1,
          },
        }));
        let retrying!: Promise<void>;
        await act(async () => {
          retrying = getApi().retryTransfer('t1');
          await Promise.resolve();
        });
        assert.equal(confirmOverwrite.mock.calls.length, 1);
        setSnapshot(() => ({}));
        await act(async () => {
          answer.resolve({ action: decision });
          await retrying;
        });
        assert.deepEqual(getSnapshot(), {});
        assert.equal(recursive.mock.calls.length, 0);
      },
      { confirmOverwrite },
    );
  });
}

test('a stale recursive attempt finishing does not break cancelling a superseding retry', async () => {
  const mergePrompt = createDeferred<NameConflictDecision>();
  const confirmOverwrite = vi.fn(() => mergePrompt.promise);
  await withHarness(
    async ({ getApi, mockApi, getSnapshot }) => {
      adoptClosedConnections('c1', 'server A');
      const firstWalk = createDeferred<RecursiveReport>();
      const recursive = vi.fn().mockReturnValueOnce(firstWalk.promise);
      mockApi.transfer.recursive = recursive;
      mockApi.transfer.cancelRecursive = async () => {};

      const options = {
        ...localFolderMove(),
        move: false,
        targetPane: {
          kind: 'remote' as const,
          status: 'connected' as const,
          connectionId: 'c1',
          protocol: 'sftp' as const,
          path: '/target',
          entries: [],
        },
      };
      let firstRun!: Promise<unknown>;
      await act(async () => {
        firstRun = getApi().copyEntries(options);
        await Promise.resolve();
      });
      const row = Object.values(getSnapshot())[0]!;
      assert.equal(recursive.mock.calls.length, 1);

      await act(async () => {
        await getApi().stopTransfersForConnection('c1');
        adoptClosedConnections('c2', 'server A');
      });
      assert.equal(getSnapshot()[row.id]?.status, 'stopped');

      mockApi.session.list = async () => ({ ok: true, entries: [folderEntry] });
      let retryRun!: Promise<void>;
      await act(async () => {
        retryRun = getApi().retryTransfer(row.id);
        await Promise.resolve();
      });
      assert.equal(confirmOverwrite.mock.calls.length, 1);

      // The old attempt finishes unwinding while the retry waits on merge consent.
      await act(async () => {
        firstWalk.resolve({ ok: false, outcome: 'partial', scanned: 1, completed: 0, errors: [] });
        await firstRun;
      });

      // Stopping the superseding retry must still abort its waiting controller.
      await act(async () => {
        await getApi().stopTransfer(row.id);
        mergePrompt.resolve({ action: 'overwrite' });
        await retryRun;
      });
      assert.equal(recursive.mock.calls.length, 1);
      assert.equal(getSnapshot()[row.id]?.status, 'stopped');
    },
    { confirmOverwrite },
  );
});

test('a rejected cancel IPC restores a running row and pause cannot downgrade a stop', async () => {
  await withHarness(
    async ({ getApi, mockApi, getSnapshot, emitProgress }) => {
      const upload = createDeferred<CommandResult>();
      mockApi.transfer.upload = () => upload.promise;
      let shouldFailCancel = true;
      mockApi.transfer.cancel = async () => {
        if (shouldFailCancel) throw new Error('Cancel IPC lost');
        return { ok: true };
      };

      let running!: Promise<unknown>;
      await act(async () => {
        running = getApi().runUpload('c1', 'sftp', 'C:\\src\\a.txt', 'a.txt', '/dst', 100, true);
        await Promise.resolve();
      });
      const row = Object.values(getSnapshot())[0]!;
      act(() => {
        emitProgress({ id: row.attemptId!, connectionId: 'c1', status: 'progress', bytes: 20 });
        flushTransferUpdates();
      });
      assert.equal(getSnapshot()[row.id]?.status, 'progress');

      await act(async () => {
        await assert.rejects(() => getApi().stopTransfer(row.id), /Cancel IPC lost/);
      });
      assert.equal(getSnapshot()[row.id]?.status, 'progress');

      shouldFailCancel = false;
      await act(async () => {
        await getApi().stopTransfer(row.id);
        await getApi().pauseTransfer(row.id);
      });
      assert.equal(getSnapshot()[row.id]?.status, 'cancelling');

      await act(async () => {
        upload.resolve({ ok: false, error: 'Cancelled', errorCode: 'cancelled' });
        await running;
      });
      assert.equal(getSnapshot()[row.id]?.status, 'stopped');
    },
    { overwriteAction: 'overwrite' },
  );
});

test('a local copy whose row disappears before completion does not resurrect a ghost row', async () => {
  await withHarness(
    async ({ getApi, mockApi, getSnapshot, setSnapshot }) => {
      const pending = createDeferred<CommandResult>();
      mockApi.fsLocal.validateCopy = async () => ({ ok: true });
      mockApi.fsLocal.copyFile = () => pending.promise;
      let operation!: Promise<unknown>;
      await act(async () => {
        operation = getApi().handleOsDropFiles(localDropTarget, [
          { path: 'C:\\source\\a.txt', name: 'a.txt', isDirectory: false, size: 42 },
        ]);
      });
      assert.equal(Object.keys(getSnapshot()).length, 1);
      setSnapshot(() => ({}));
      await act(async () => {
        pending.resolve({ ok: true });
        await operation;
      });
      assert.deepEqual(getSnapshot(), {});
    },
    { overwriteAction: 'overwrite' },
  );
});
test('remote folder move with Keep both passes the renamed destination to recursive transfer', async () => {
  await withHarness(
    async ({ getApi, mockApi }) => {
      const submitted: RecursiveIntent[] = [];
      mockApi.transfer.recursive = async (intent) => {
        submitted.push(intent);
        return { ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] };
      };
      mockApi.session.list = async () => ({
        ok: true,
        entries: [folderEntry],
      });
      await act(async () => {
        await getApi().copyEntries({
          sourcePane: {
            kind: 'remote',
            status: 'connected',
            connectionId: 'c1',
            protocol: 'sftp',
            path: '/source',
            entries: [folderEntry],
          },
          targetPane: {
            kind: 'remote',
            status: 'connected',
            connectionId: 'c1',
            protocol: 'sftp',
            path: '/target',
            entries: [folderEntry],
          },
          names: ['folder'],
          move: true,
        });
      });
      assert.equal(submitted.length, 1);
      assert.deepEqual(submitted[0]?.target, {
        kind: 'remote',
        connectionId: 'c1',
        path: '/target/folder (copy)',
      });
      assert.equal(submitted[0]?.moving, true);
      assert.equal(submitted[0]?.overwrite, false);
    },
    { confirmOverwrite: async () => ({ action: 'copy' }) },
  );
});

test('runDownload seeds total on queued rows from known remote size and ignores invalid sizes', async () => {
  await withHarness(async ({ getApi, mockApi, getSnapshot }) => {
    let firstRun!: ReturnType<TransfersApi['runDownload']>;
    let invalidRun!: ReturnType<TransfersApi['runDownload']>;
    await act(async () => {
      firstRun = getApi().runDownload(
        'c1',
        'sftp',
        '/remote/a.bin',
        'a.bin',
        'C:\\local',
        true,
        true,
        8192,
      );
      invalidRun = getApi().runDownload(
        'c1',
        'sftp',
        '/remote/b.bin',
        'b.bin',
        'C:\\local',
        true,
        true,
        -1,
      );
      await Promise.resolve();
    });
    const rows = Object.values(getSnapshot());
    const first = rows.find((r) => r.name === 'a.bin');
    const invalidRow = rows.find((r) => r.name === 'b.bin');
    assert.equal(first?.status, 'queued');
    assert.equal(first?.total, 8192);
    assert.equal(invalidRow?.status, 'queued');
    assert.equal(invalidRow?.total, undefined);
    await act(async () => {
      mockApi._nextDownload.resolve({ ok: true });
      await Promise.all([firstRun, invalidRun]);
    });
  });
});

test('reusing an earlier failed download refreshes total when the new listing knows the size', async () => {
  await withHarness(async ({ getApi, mockApi, getSnapshot, setSnapshot }) => {
    setSnapshot(() => ({
      prior: makeTransferRow({
        id: 'prior',
        direction: 'down',
        protocol: 'sftp',
        name: 'a.bin',
        bytes: 0,
        total: undefined,
        status: 'error',
        connectionId: 'c1',
        remoteFile: '/remote/a.bin',
        localTarget: 'C:\\local\\a.bin',
      }),
    }));
    let retryRun!: ReturnType<TransfersApi['runDownload']>;
    await act(async () => {
      retryRun = getApi().runDownload(
        'c1',
        'sftp',
        '/remote/a.bin',
        'a.bin',
        'C:\\local',
        true,
        true,
        4096,
      );
      await Promise.resolve();
    });
    const row = getSnapshot().prior;
    assert.equal(row?.status, 'queued');
    assert.equal(row?.total, 4096);
    await act(async () => {
      mockApi._nextDownload.resolve({ ok: true });
      await retryRun;
    });
  });
});

test('mixed batch upload with an overwrite queues all batch files together without a second listing roundtrip', async () => {
  await withHarness(
    async ({ getApi, mockApi, calls, getSnapshot }) => {
      let listCalls = 0;
      // Leave session.list pending: if non-conflicting files still called approveTarget,
      // small.txt would queue alone while big.bin stalled behind the listing roundtrip.
      const pendingList = createDeferred<Awaited<ReturnType<typeof tauriApi.session.list>>>();
      const listOverride = () => {
        listCalls += 1;
        return pendingList.promise;
      };
      mockApi.session.list = listOverride;
      window.api.session = { ...window.api.session, list: listOverride };

      let batchPromise!: ReturnType<TransfersApi['copyEntries']>;
      await act(async () => {
        batchPromise = getApi().copyEntries({
          sourcePane: {
            kind: 'local',
            status: 'connected',
            connectionId: null,
            protocol: null,
            path: 'C:\\local',
            entries: [
              { name: 'small.txt', isDirectory: false, size: 2048 },
              { name: 'big.bin', isDirectory: false, size: 100_000_000 },
            ],
          },
          targetPane: {
            kind: 'remote',
            status: 'connected',
            connectionId: 'c1',
            protocol: 'sftp',
            path: '/upload',
            entries: [{ name: 'small.txt', isDirectory: false, size: 2048 }],
          },
          names: ['small.txt', 'big.bin'],
        });
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // approveBatch already checked targetPane.entries; non-conflicting files must not re-list
      // while the overwriting file races ahead and skews the overall progress denominator.
      assert.equal(listCalls, 0);
      const rows = Object.values(getSnapshot());
      assert.equal(rows.length, 2);
      assert.equal(
        rows.reduce((sum, row) => sum + (row.total ?? 0), 0),
        100_002_048,
      );
      const byTarget = new Map(calls.upload.map((call) => [call.remoteTarget, call]));
      assert.equal(byTarget.get('/upload/small.txt')?.overwrite, true);
      assert.equal(byTarget.get('/upload/big.bin')?.overwrite, false);

      await act(async () => {
        mockApi._nextUpload.resolve({ ok: true });
        await batchPromise;
      });
    },
    { confirmOverwrite: async () => ({ action: 'overwrite' }) },
  );
});

test('overwriteAction overwrite authorizes replacing files even when the cached target listing is stale', async () => {
  await withHarness(
    async ({ getApi, mockApi, calls }) => {
      let batchPromise!: ReturnType<TransfersApi['copyEntries']>;
      await act(async () => {
        batchPromise = getApi().copyEntries({
          sourcePane: {
            kind: 'local',
            status: 'connected',
            connectionId: null,
            protocol: null,
            path: 'C:\\local',
            entries: [{ name: 'stale.bin', isDirectory: false, size: 4096 }],
          },
          targetPane: {
            kind: 'remote',
            status: 'connected',
            connectionId: 'c1',
            protocol: 'sftp',
            path: '/upload',
            entries: [],
          },
          names: ['stale.bin'],
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.equal(calls.upload.length, 1);
      assert.equal(calls.upload[0]?.overwrite, true);
      await act(async () => {
        mockApi._nextUpload.resolve({ ok: true });
        await batchPromise;
      });
    },
    { overwriteAction: 'overwrite' },
  );
});

test('re-downloading a stopped row resets bytes to 0 while a paused row keeps its partial progress', async () => {
  await withHarness(async ({ getApi, getSnapshot, setSnapshot, mockApi }) => {
    setSnapshot(() => ({
      stoppedDown: makeTransferRow({
        id: 'stoppedDown',
        direction: 'down',
        protocol: 'sftp',
        name: 'archive.tar',
        bytes: 400,
        total: 1000,
        status: 'stopped',
        connectionId: 'c1',
        remoteFile: '/remote/archive.tar',
        localTarget: 'C:\\local\\archive.tar',
        startedAt: 1,
      }),
      pausedDown: makeTransferRow({
        id: 'pausedDown',
        direction: 'down',
        protocol: 'sftp',
        name: 'video.mp4',
        bytes: 600,
        total: 1000,
        status: 'paused',
        connectionId: 'c1',
        remoteFile: '/remote/video.mp4',
        localTarget: 'C:\\local\\video.mp4',
        startedAt: 2,
      }),
    }));

    let stoppedPromise!: ReturnType<TransfersApi['runDownload']>;
    let pausedPromise!: ReturnType<TransfersApi['runDownload']>;
    await act(async () => {
      stoppedPromise = getApi().runDownload(
        'c1',
        'sftp',
        '/remote/archive.tar',
        'archive.tar',
        'C:\\local',
        true,
        'create',
        1000,
      );
      pausedPromise = getApi().runDownload(
        'c1',
        'sftp',
        '/remote/video.mp4',
        'video.mp4',
        'C:\\local',
        true,
        'create',
        1000,
      );
      await Promise.resolve();
    });

    assert.equal(getSnapshot().stoppedDown?.bytes, 0);
    assert.equal(getSnapshot().pausedDown?.bytes, 600);

    await act(async () => {
      mockApi._nextDownload.resolve({ ok: true });
      await Promise.all([stoppedPromise, pausedPromise]);
    });
  });
});

test('approveBatch resolves 10k conflicts with keepBoth + applyToAll preserving order and NFC/case keys', async () => {
  const previousApi = window.api;
  const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Macintosh');
  const count = 10_000;
  const sources = Array.from({ length: count }, (_, i) => ({
    name: i === 0 ? 'cafe\u0301.txt' : `file-${i}.txt`,
    isDirectory: false,
  }));
  const targetEntries = Array.from({ length: count }, (_, i) => ({
    name: i === 0 ? 'CAF\u00c9.txt' : `FILE-${i}.txt`,
    isDirectory: false,
    size: 10,
  }));
  // Add a type conflict that must be filtered out and reported.
  sources.push({ name: 'folder-conflict', isDirectory: true });
  targetEntries.push({ name: 'FOLDER-CONFLICT', isDirectory: false, size: 1 });
  window.api = {
    ...tauriApi,
    fsLocal: {
      ...tauriApi.fsLocal,
      list: vi.fn().mockResolvedValue({ ok: true, path: '/dst', entries: targetEntries }),
    },
  };
  const names = sources.map((entry) => entry.name);
  const reportError = vi.fn();
  const confirmOverwrite = vi.fn().mockResolvedValue({ action: 'keepBoth', applyToAll: true });
  const { result, unmount } = renderHook(() =>
    useOverwriteApproval({ overwriteAction: 'ask', confirmOverwrite }, reportError),
  );
  try {
    const approval = await result.current.approveBatch(
      { kind: 'local', path: '/dst', entries: targetEntries },
      null,
      names,
      sources,
    );
    assert.equal(confirmOverwrite.mock.calls.length, 1);
    assert.equal(reportError.mock.calls.length, 1);
    assert.equal(approval.names.length, count);
    assert.equal(approval.names[0], 'cafe\u0301.txt');
    assert.equal(approval.names[count - 1], `file-${count - 1}.txt`);
    assert.equal(approval.copies['cafe\u0301.txt'], 'cafe\u0301 (copy).txt');
    assert.equal(approval.copies['file-1.txt'], 'file-1 (copy).txt');
    assert.deepEqual(approval.overwrites, []);
  } finally {
    unmount();
    userAgent.mockRestore();
    window.api = previousApi;
  }
});

test('OS drop with duplicate filenames from different folders transfers both without losing either', async () => {
  const confirm = vi.fn().mockResolvedValue({ action: 'keepBoth' });
  await withHarness(
    async ({ getApi, mockApi, errors }) => {
      const copies: string[][] = [];
      const uploads: string[][] = [];
      mockApi.fsLocal.validateCopy = async () => ({ ok: true });
      mockApi.fsLocal.copyFile = async (source, destination) => {
        copies.push([source, destination]);
        return { ok: true };
      };
      mockApi.transfer.upload = async (_conn, _id, localPath, remotePath) => {
        uploads.push([localPath, remotePath]);
        return { ok: true };
      };
      const sameNamed = [
        { path: 'C:\\A\\report.csv', name: 'report.csv', isDirectory: false, size: 10 },
        { path: 'C:\\B\\report.csv', name: 'report.csv', isDirectory: false, size: 20 },
      ];
      await act(async () => {
        await getApi().handleOsDropFiles(localDropTarget, sameNamed);
      });
      assert.deepEqual(copies, [
        ['C:\\A\\report.csv', 'C:\\target\\report.csv'],
        ['C:\\B\\report.csv', 'C:\\target\\report (copy).csv'],
      ]);

      const remoteTarget: Parameters<TransfersApi['handleOsDropFiles']>[0] = {
        kind: 'remote',
        status: 'connected',
        connectionId: 'conn-1',
        protocol: 'sftp',
        path: '/remote',
        entries: [],
      };
      await act(async () => {
        await getApi().handleOsDropFiles(remoteTarget, sameNamed);
      });
      assert.deepEqual(uploads, [
        ['C:\\A\\report.csv', '/remote/report.csv'],
        ['C:\\B\\report.csv', '/remote/report (copy).csv'],
      ]);
      assert.equal(confirm.mock.calls.length, 2);
      assert.deepEqual(errors, []);
    },
    { overwriteAction: 'ask', confirmOverwrite: confirm },
  );
});

test('stopping a paused single-file transfer stays cancelling until cancel completes and blocks retry', async () => {
  await withHarness(async ({ getApi, getSnapshot, calls, mockApi }) => {
    const { id, runPromise } = await startStuckUpload(getApi, getSnapshot);
    await act(async () => {
      await getApi().pauseTransfer(id);
      mockApi._nextUpload.resolve({ ok: false, errorCode: 'cancelled' });
      await runPromise;
    });
    assert.equal(getSnapshot()[id]!.status, 'paused');

    const finishCancel = createDeferred<CommandResult>();
    mockApi.transfer.cancel = (connectionId, transferId, intent) => {
      calls.cancel.push({ connectionId, id: transferId, intent });
      return finishCancel.promise;
    };

    let stopPromise!: Promise<void>;
    await act(async () => {
      stopPromise = getApi().stopTransfer(id);
      await Promise.resolve();
    });
    assert.equal(getSnapshot()[id]!.status, 'cancelling');

    await act(async () => {
      await getApi().retryTransfer(id);
    });
    assert.equal(calls.upload.length, 1);

    await act(async () => {
      finishCancel.resolve({ ok: true });
      await stopPromise;
    });
    assert.equal(getSnapshot()[id]!.status, 'stopped');
  });
});

test('retryAllTransfers passes batch remaining count for applyToAll, respects admission limit, and refreshes once', async () => {
  const confirmCalls: Array<{ name: string; remaining: number }> = [];
  const confirm = vi.fn(async (name: string, remaining: number) => {
    confirmCalls.push({ name, remaining });
    return { action: 'copy' as const, applyToAll: true };
  });
  await withHarness(
    async ({ getApi, setSnapshot, mockApi }) => {
      const downloads: string[] = [];
      mockApi.fsLocal.list = async () => ({
        ok: true,
        path: 'C:\\target',
        entries: [
          { name: 'a.txt', isDirectory: false, size: 1, modified: '' },
          { name: 'b.txt', isDirectory: false, size: 1, modified: '' },
          { name: 'c.txt', isDirectory: false, size: 1, modified: '' },
        ],
      });
      mockApi.transfer.download = async (_conn, _id, _remote, localTarget) => {
        downloads.push(localTarget);
        return { ok: true };
      };
      setSnapshot(() => ({
        r1: {
          id: 'r1',
          direction: 'down',
          name: 'a.txt',
          connectionId: 'c1',
          protocol: 'sftp',
          remoteFile: '/a.txt',
          localTarget: 'C:\\target\\a.txt',
          status: 'stopped',
          bytes: 0,
          total: 10,
          startedAt: 0,
        },
        r2: {
          id: 'r2',
          direction: 'down',
          name: 'b.txt',
          connectionId: 'c1',
          protocol: 'sftp',
          remoteFile: '/b.txt',
          localTarget: 'C:\\target\\b.txt',
          status: 'stopped',
          bytes: 0,
          total: 10,
          startedAt: 0,
        },
        r3: {
          id: 'r3',
          direction: 'down',
          name: 'c.txt',
          connectionId: 'c1',
          protocol: 'sftp',
          remoteFile: '/c.txt',
          localTarget: 'C:\\target\\c.txt',
          status: 'stopped',
          bytes: 0,
          total: 10,
          startedAt: 0,
        },
      }));
      const refresh = vi.fn();
      await act(async () => {
        await getApi().retryAllTransfers(refresh);
      });
      assert.equal(confirmCalls.length, 1);
      assert.equal(confirmCalls[0]!.remaining, 2);
      assert.deepEqual(downloads, [
        'C:\\target\\a (copy).txt',
        'C:\\target\\b (copy).txt',
        'C:\\target\\c (copy).txt',
      ]);
      assert.equal(refresh.mock.calls.length, 1);
    },
    { overwriteAction: 'ask', confirmOverwrite: confirm },
  );
});

test('batch retry reuses a single remote folder listing across all retried files in that folder', async () => {
  await withHarness(
    async ({ getApi, mockApi }) => {
      let listCalls = 0;
      const uploaded: string[] = [];
      mockApi.session.list = async () => {
        listCalls += 1;
        return { ok: true, entries: [] };
      };
      mockApi.transfer.upload = async (_conn, _id, _local, remotePath) => {
        uploaded.push(remotePath);
        return { ok: true };
      };
      setTransfersStore(() => ({
        f1: {
          id: 'f1',
          direction: 'up',
          name: 'one.txt',
          connectionId: 'c1',
          protocol: 'ftp',
          localFile: 'C:\\one.txt',
          remoteTarget: '/IN/one.txt',
          status: 'error',
          bytes: 0,
          startedAt: 0,
        },
        f2: {
          id: 'f2',
          direction: 'up',
          name: 'two.txt',
          connectionId: 'c1',
          protocol: 'ftp',
          localFile: 'C:\\two.txt',
          remoteTarget: '/IN/two.txt',
          status: 'error',
          bytes: 0,
          startedAt: 0,
        },
        f3: {
          id: 'f3',
          direction: 'up',
          name: 'three.txt',
          connectionId: 'c1',
          protocol: 'ftp',
          localFile: 'C:\\three.txt',
          remoteTarget: '/IN/three.txt',
          status: 'error',
          bytes: 0,
          startedAt: 0,
        },
      }));
      await act(async () => {
        await getApi().retryAllTransfers();
      });
      assert.equal(listCalls, 1);
      assert.equal(uploaded.length, 3);
    },
    { overwriteAction: 'ask' },
  );
});

test('retryAllTransfers retries retryable failed and stopped rows while another transfer stays active and skips dead connections', async () => {
  await withHarness(
    async ({ getApi, mockApi }) => {
      const uploaded: string[] = [];
      mockApi.session.list = async () => ({ ok: true, entries: [] });
      mockApi.transfer.upload = async (_conn, _id, _local, remotePath) => {
        uploaded.push(remotePath);
        return { ok: true };
      };
      setTransfersStore(() => ({
        active: {
          id: 'active',
          direction: 'up',
          name: 'still-running.txt',
          connectionId: 'c1',
          protocol: 'ftp',
          localFile: 'C:\\still-running.txt',
          remoteTarget: '/IN/still-running.txt',
          status: 'progress',
          bytes: 50,
          total: 100,
          startedAt: 0,
        },
        err1: {
          id: 'err1',
          direction: 'up',
          name: 'err1.txt',
          connectionId: 'c1',
          protocol: 'ftp',
          localFile: 'C:\\err1.txt',
          remoteTarget: '/IN/err1.txt',
          status: 'error',
          bytes: 0,
          startedAt: 1,
        },
        stop1: {
          id: 'stop1',
          direction: 'up',
          name: 'stop1.txt',
          connectionId: 'c1',
          protocol: 'ftp',
          localFile: 'C:\\stop1.txt',
          remoteTarget: '/IN/stop1.txt',
          status: 'stopped',
          bytes: 0,
          startedAt: 2,
        },
        dead: {
          id: 'dead',
          direction: 'up',
          name: 'dead.txt',
          connectionId: 'c-dead',
          protocol: 'ftp',
          localFile: 'C:\\dead.txt',
          remoteTarget: '/IN/dead.txt',
          status: 'error',
          bytes: 0,
          startedAt: 3,
        },
      }));
      markConnectionDead('c-dead');

      await act(async () => {
        await getApi().retryAllTransfers();
      });

      assert.deepEqual(uploaded.sort(), ['/IN/err1.txt', '/IN/stop1.txt']);
      assert.equal(getTransferRow('active')?.status, 'progress');
      assert.equal(getTransferRow('err1')?.status, 'done');
      assert.equal(getTransferRow('stop1')?.status, 'done');
      assert.equal(getTransferRow('dead')?.status, 'error');
    },
    { overwriteAction: 'ask' },
  );
});

test('removeTransfer dismisses a single settled row without removing active rows or sibling failures', async () => {
  await withHarness(
    async ({ getApi, mockApi }) => {
      const uploaded: string[] = [];
      mockApi.session.list = async () => ({ ok: true, entries: [] });
      mockApi.transfer.upload = async (_conn, _id, _local, remotePath) => {
        uploaded.push(remotePath);
        return { ok: true };
      };
      setTransfersStore(() => ({
        running: {
          id: 'running',
          direction: 'up',
          name: 'live.bin',
          connectionId: 'c1',
          protocol: 'sftp',
          localFile: 'C:\\live.bin',
          remoteTarget: '/live.bin',
          status: 'progress',
          bytes: 10,
          total: 100,
          startedAt: 0,
        },
        keep: {
          id: 'keep',
          direction: 'up',
          name: 'keep.txt',
          connectionId: 'c1',
          protocol: 'sftp',
          localFile: 'C:\\keep.txt',
          remoteTarget: '/keep.txt',
          status: 'stopped',
          bytes: 0,
          startedAt: 1,
        },
        dismiss: {
          id: 'dismiss',
          direction: 'up',
          name: 'dismiss.txt',
          connectionId: 'c1',
          protocol: 'sftp',
          localFile: 'C:\\dismiss.txt',
          remoteTarget: '/dismiss.txt',
          status: 'stopped',
          bytes: 0,
          startedAt: 2,
        },
      }));

      act(() => {
        getApi().removeTransfer('running');
        getApi().removeTransfer('dismiss');
      });

      assert.equal(getTransferRow('running')?.status, 'progress');
      assert.equal(getTransferRow('dismiss'), undefined);
      assert.equal(getTransferRow('keep')?.status, 'stopped');
      assert.equal(getApi().retryableTransfersCount, 1);

      await act(async () => {
        await getApi().retryAllTransfers();
      });

      assert.deepEqual(uploaded, ['/keep.txt']);
      assert.equal(getTransferRow('keep')?.status, 'done');
    },
    { overwriteAction: 'ask' },
  );
});

test('retry notifies onRemoteListingFailed when pre-retry remote listing loses the connection', async () => {
  const lostCalls: Array<{ connectionId: string; errorCode?: string | undefined }> = [];
  await withHarness(
    async ({ getApi, mockApi }) => {
      mockApi.session.list = async () => ({
        ok: false,
        errorCode: 'connectionLost',
        error: 'No active connection to the server',
        entries: [],
      });
      setTransfersStore(() => ({
        f1: {
          id: 'f1',
          direction: 'up',
          name: 'one.txt',
          connectionId: 'c1',
          protocol: 'ftp',
          localFile: 'C:\\one.txt',
          remoteTarget: '/IN/one.txt',
          status: 'error',
          bytes: 0,
          startedAt: 0,
        },
      }));
      await act(async () => {
        await getApi().retryTransfer('f1');
      });
      assert.equal(lostCalls.length, 1);
      assert.equal(lostCalls[0]!.connectionId, 'c1');
      assert.equal(lostCalls[0]!.errorCode, 'connectionLost');
    },
    {
      overwriteAction: 'ask',
      onRemoteListingFailed: (connectionId, result) => {
        lostCalls.push({ connectionId, errorCode: result.errorCode });
      },
    },
  );
});

test('transfer timeout names the file and multiple failures aggregate into one summary banner', async () => {
  const reported: Array<{ message: string | undefined; owner: string | undefined }> = [];
  const withdrawn: Array<{ message: string; owner: string | undefined }> = [];
  resetTransfersStoreForTests();
  const { api: mockApi, emitProgress } = makeMockApi();
  const previousApi = window.api;
  window.api = {
    ...tauriApi,
    transfer: mockApi.transfer,
    session: mockApi.session,
    fsLocal: mockApi.fsLocal,
    notifications: mockApi.notifications,
  };
  let uploadCalls = 0;
  let pendingRetry: ReturnType<typeof createDeferred<CommandResult>> | null = null;
  mockApi.transfer.upload = async (_conn, attemptId) => {
    uploadCalls += 1;
    // Dispatch without bytes -> row enters waiting state until bytes move.
    emitProgress({ id: attemptId, connectionId: 'c1', status: 'progress' });
    flushTransferUpdates();
    if (uploadCalls <= 3) {
      return { ok: false, errorCode: 'timedOut', error: 'stalled' };
    }
    if (pendingRetry) {
      const outcome = await pendingRetry.promise;
      pendingRetry = null;
      return outcome;
    }
    emitProgress({ id: attemptId, connectionId: 'c1', status: 'progress', bytes: 10, total: 10 });
    flushTransferUpdates();
    return { ok: true };
  };
  const { result, unmount } = renderHook(() =>
    useTransfers({
      overwriteAction: 'overwrite',
      setErrorMessage: (message, owner) => {
        reported.push({ message, owner });
      },
      withdrawErrorMessage: (message, owner) => {
        withdrawn.push({ message, owner });
      },
    }),
  );
  try {
    await act(async () => {
      await result.current.runUpload('c1', 'ftp', 'C:\\one.jpg', 'one.jpg', '/IN', 100, true);
    });
    const firstRow = Object.values(getTransfersSnapshot())[0]!;
    assert.equal(firstRow.status, 'error');
    assert.equal(
      firstRow.errorMessage,
      'The server stopped responding while transferring "\u2068one.jpg\u2069".',
    );
    assert.equal(firstRow.waiting, undefined);
    assert.equal(reported.length, 1);
    assert.equal(reported[0]!.owner, 'transfers:failed');
    assert.equal(reported[0]!.message, firstRow.errorMessage);

    await act(async () => {
      await result.current.runUpload('c1', 'ftp', 'C:\\two.jpg', 'two.jpg', '/IN', 100, true);
    });
    assert.equal(reported.length, 2);
    assert.equal(reported[1]!.owner, 'transfers:failed');
    assert.equal(reported[1]!.message, '2 files were not transferred.');

    // Dismissing hides updates when a row is removed, until a new failure arrives.
    act(() => result.current.dismissFailedErrors());
    act(() => result.current.removeTransfer(firstRow.id));
    assert.equal(reported.length, 2);

    // A new failure re-opens the summary banner with the current failed count.
    await act(async () => {
      await result.current.runUpload('c1', 'ftp', 'C:\\three.jpg', 'three.jpg', '/IN', 100, true);
    });
    assert.equal(reported.length, 3);
    assert.equal(reported[2]!.owner, 'transfers:failed');
    assert.equal(reported[2]!.message, '2 files were not transferred.');

    // Retrying one failed row immediately removes it from the failed summary while it runs.
    const failedRows = Object.values(getTransfersSnapshot()).filter((r) => r.status === 'error');
    assert.equal(failedRows.length, 2);
    pendingRetry = createDeferred<CommandResult>();
    let retryFirst!: Promise<void>;
    await act(async () => {
      retryFirst = result.current.retryTransfer(failedRows[0]!.id);
      await Promise.resolve();
    });
    assert.equal(reported.length, 4);
    assert.equal(reported[3]!.owner, 'transfers:failed');
    assert.equal(reported[3]!.message, failedRows[1]!.errorMessage);

    // Stopping a retried row does not leave it in the failed banner.
    await act(async () => {
      pendingRetry?.resolve({ ok: false, errorCode: 'cancelled', error: 'stopped' });
      await retryFirst;
    });
    assert.equal(getTransferRow(failedRows[0]!.id)?.status, 'stopped');
    assert.equal(reported.length, 4);

    // Retrying the last failed file to success withdraws the summary cleanly.
    await act(async () => {
      await result.current.retryTransfer(failedRows[1]!.id);
    });
    assert.equal(getTransferRow(failedRows[1]!.id)?.status, 'done');
    assert.equal(withdrawn.length, 1);
    assert.equal(withdrawn[0]!.owner, 'transfers:failed');
    assert.equal(withdrawn[0]!.message, failedRows[1]!.errorMessage);
  } finally {
    unmount();
    resetTransfersStoreForTests();
    window.api = previousApi;
  }
});

test('dispatched remote transfer stays in waiting state until bytes move', async () => {
  await withHarness(async ({ getApi, mockApi, emitProgress, getSnapshot }) => {
    const upload = createDeferred<CommandResult>();
    mockApi.transfer.upload = () => upload.promise;
    let running!: Promise<unknown>;
    await act(async () => {
      running = getApi().runUpload('c1', 'ftp', 'C:\\a.bin', 'a.bin', '/IN', 500, true);
      await Promise.resolve();
    });
    const row = Object.values(getSnapshot())[0]!;
    assert.equal(row.status, 'queued');
    assert.equal(row.waiting, undefined);

    // Dispatch notice without bytes enters waiting state.
    act(() => {
      emitProgress({ id: row.attemptId!, connectionId: 'c1', status: 'progress' });
      flushTransferUpdates();
    });
    assert.equal(getSnapshot()[row.id]?.status, 'progress');
    assert.equal(getSnapshot()[row.id]?.waiting, true);

    // Zero-byte pre-transfer report (e.g. WebDAV PUT start) keeps waiting state.
    act(() => {
      emitProgress({
        id: row.attemptId!,
        connectionId: 'c1',
        status: 'progress',
        bytes: 0,
        total: 500,
      });
      flushTransferUpdates();
    });
    assert.equal(getSnapshot()[row.id]?.waiting, true);

    // First real byte clears waiting state.
    act(() => {
      emitProgress({
        id: row.attemptId!,
        connectionId: 'c1',
        status: 'progress',
        bytes: 64,
        total: 500,
      });
      flushTransferUpdates();
    });
    assert.equal(getSnapshot()[row.id]?.waiting, undefined);

    await act(async () => {
      upload.resolve({ ok: true });
      await running;
    });
    assert.equal(getSnapshot()[row.id]?.status, 'done');
  });
});

test('overwriteIfNewer upgrades coarse FTP mtime via fileMtime, fails closed on uncertain timestamps, and forwards conflictPolicy to folder merges', async () => {
  const prompts: Array<[string, number, NameConflictPromptOptions | undefined]> = [];
  const confirmOverwrite = vi.fn(
    async (name: string, remaining: number, options?: NameConflictPromptOptions) => {
      prompts.push([name, remaining, options]);
      return { action: 'skip' as const };
    },
  );
  await withHarness(
    async ({ getApi, mockApi, calls }) => {
      const mtimeRequests: string[] = [];
      mockApi.session.fileMtime = async (_conn, path) => {
        mtimeRequests.push(path);
        // Server supports MDTM for coarse-upgraded.txt (older than source -> auto-overwrite),
        // but returns null for coarse-unknown.txt (must fail closed and ask).
        if (path === '/srv/coarse-upgraded.txt') return '2026-06-01T10:00:00Z';
        return null;
      };
      const sourceEntries = [
        {
          name: 'newer.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-02T12:00:10Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'older.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-01T12:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'within-1s.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-02T12:00:01Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'coarse-upgraded.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-02T12:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'coarse-unknown.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-02T12:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
        { name: 'docs', isDirectory: true },
      ];
      const targetEntries = [
        {
          name: 'newer.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-02T12:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'older.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-02T12:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'within-1s.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-02T12:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'coarse-upgraded.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-01T00:00:00Z',
          modifiedAtPrecision: 'coarse' as const,
        },
        {
          name: 'coarse-unknown.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-01T00:00:00Z',
          modifiedAtPrecision: 'coarse' as const,
        },
        { name: 'docs', isDirectory: true },
      ];
      mockApi.session.list = async () => ({ ok: true, entries: targetEntries });
      mockApi.transfer.upload = async (
        connectionId,
        id,
        localFile,
        remoteTarget,
        resume,
        overwrite,
      ) => {
        calls.upload.push({ connectionId, id, localFile, remoteTarget, resume, overwrite });
        return { ok: true };
      };
      const submittedFolders: RecursiveIntent[] = [];
      mockApi.transfer.recursive = async (intent) => {
        submittedFolders.push(intent);
        return { ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] };
      };
      await act(async () => {
        await getApi().copyEntries({
          sourcePane: { ...localDropTarget, path: 'C:\\src', entries: sourceEntries },
          targetPane: {
            kind: 'remote',
            status: 'connected',
            connectionId: 'ftp1',
            protocol: 'ftp',
            path: '/srv',
            entries: targetEntries,
          },
          names: sourceEntries.map((e) => e.name),
        });
      });
      // fileMtime queried ONLY for the two coarse remote files, never for exact ones.
      assert.deepEqual(mtimeRequests.sort(), [
        '/srv/coarse-unknown.txt',
        '/srv/coarse-upgraded.txt',
      ]);
      // Only the 1s-boundary file and the still-coarse file prompted, both flagged uncertainTimestamp.
      assert.deepEqual(
        prompts.map(([name, remaining, opts]) => [name, remaining, opts?.uncertainTimestamp]),
        [
          ['within-1s.txt', 1, true],
          ['coarse-unknown.txt', 0, true],
        ],
      );
      // Strictly newer and MDTM-upgraded files auto-overwrote; older and skipped uncertain files did not.
      assert.deepEqual(calls.upload.map((u) => [u.remoteTarget, u.overwrite]).sort(), [
        ['/srv/coarse-upgraded.txt', true],
        ['/srv/newer.txt', true],
      ]);
      // Mergeable folder passed conflictPolicy directly without upfront prompt.
      assert.equal(submittedFolders.length, 1);
      assert.equal(submittedFolders[0]?.conflictPolicy, 'overwriteIfNewer');
      assert.equal(submittedFolders[0]?.overwrite, false);
    },
    { overwriteAction: 'overwriteIfNewer', confirmOverwrite },
  );
});

test('verified resumable partials offer Resume, route resume=true on Resume and false on Overwrite, and applyToAll Resume never skips verification', async () => {
  const prompts: Array<[string, number | undefined]> = [];
  const confirmOverwrite = vi.fn(
    async (name: string, _remaining: number, options?: NameConflictPromptOptions) => {
      prompts.push([name, options?.resumableBytes]);
      if (name === 'a.bin') return { action: 'resume' as const, applyToAll: true };
      return { action: 'overwrite' as const, applyToAll: false };
    },
  );
  await withHarness(
    async ({ getApi, mockApi, calls }) => {
      mockApi.transfer.checkResumable = async (_dir, _conn, _local, remotePath) =>
        remotePath === '/srv/a.bin' ? 4096 : null;
      mockApi.transfer.download = async (connectionId, id, remoteFile, localTarget, resume) => {
        calls.download.push({ connectionId, id, remoteFile, localTarget, resume });
        return { ok: true };
      };
      const entries = [
        {
          name: 'a.bin',
          isDirectory: false,
          size: 8192,
          modifiedAt: '2026-06-01T10:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'b.bin',
          isDirectory: false,
          size: 8192,
          modifiedAt: '2026-06-01T10:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
      ];
      await act(async () => {
        await getApi().copyEntries({
          sourcePane: {
            kind: 'remote',
            status: 'connected',
            connectionId: 's1',
            protocol: 'sftp',
            path: '/srv',
            entries,
          },
          targetPane: { ...localDropTarget, path: 'C:\\dst', entries },
          names: ['a.bin', 'b.bin'],
        });
      });
      // a.bin had verified partial (4096) and chose Resume+applyToAll; b.bin had no partial so it still prompted!
      assert.deepEqual(prompts, [
        ['a.bin', 4096],
        ['b.bin', undefined],
      ]);
      assert.deepEqual(calls.download.map((d) => [d.remoteFile, d.resume]).sort(), [
        ['/srv/a.bin', true],
        ['/srv/b.bin', false],
      ]);
    },
    { overwriteAction: 'ask', confirmOverwrite },
  );
});

test('dialog overwriteIfNewer with applyToAll re-evaluates remaining files fail-closed and merges remaining folders with overwriteIfNewer', async () => {
  const prompted: Array<[string, boolean | undefined]> = [];
  const confirmOverwrite = vi.fn(
    async (name: string, _remaining: number, options?: NameConflictPromptOptions) => {
      prompted.push([name, options?.uncertainTimestamp]);
      if (name === 'first.txt') return { action: 'overwriteIfNewer' as const, applyToAll: true };
      return { action: 'skip' as const };
    },
  );
  await withHarness(
    async ({ getApi, mockApi }) => {
      const copy = vi.fn().mockResolvedValue({ ok: true });
      const submittedFolders: RecursiveIntent[] = [];
      mockApi.fsLocal.copyFile = copy;
      mockApi.fsLocal.validateCopy = async () => ({ ok: true });
      mockApi.transfer.recursive = async (intent) => {
        submittedFolders.push(intent);
        return { ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] };
      };
      const sourceEntries = [
        {
          name: 'first.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-02T12:00:10Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'second-newer.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-02T12:00:10Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'third-older.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-01T12:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'fourth-same-sec.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-02T12:00:01Z',
          modifiedAtPrecision: 'exact' as const,
        },
        { name: 'sub', isDirectory: true },
      ];
      const targetEntries = [
        {
          name: 'first.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-02T12:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'second-newer.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-02T12:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'third-older.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-02T12:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'fourth-same-sec.txt',
          isDirectory: false,
          size: 10,
          modifiedAt: '2026-06-02T12:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
        { name: 'sub', isDirectory: true },
      ];
      mockApi.fsLocal.list = async (path = '') => ({ ok: true, path, entries: targetEntries });
      await act(async () => {
        await getApi().copyEntries({
          sourcePane: { ...localDropTarget, path: 'C:\\src', entries: sourceEntries },
          targetPane: { ...localDropTarget, path: 'C:\\dst', entries: targetEntries },
          names: sourceEntries.map((e) => e.name),
        });
      });
      // first.txt prompted once; second-newer auto-overwrote; third-older auto-skipped;
      // fourth-same-sec STILL prompted (fail-closed!); sub auto-merged with overwriteIfNewer.
      assert.deepEqual(prompted, [
        ['first.txt', undefined],
        ['fourth-same-sec.txt', true],
      ]);
      assert.deepEqual(copy.mock.calls.map((c) => [c[1], c[2]]).sort(), [
        ['C:\\dst\\first.txt', true],
        ['C:\\dst\\second-newer.txt', true],
      ]);
      assert.equal(submittedFolders.length, 1);
      assert.equal(submittedFolders[0]?.conflictPolicy, 'overwriteIfNewer');
    },
    { overwriteAction: 'ask', confirmOverwrite },
  );
});

test('retrying a stopped folder merge clears stale conflictPolicy when user chooses Merge and replace or Create a copy', async () => {
  for (const choice of ['overwrite', 'copy'] as const) {
    const confirmOverwrite = vi.fn().mockResolvedValue({ action: choice });
    await withHarness(
      async ({ getApi, setSnapshot, mockApi }) => {
        const submitted: RecursiveIntent[] = [];
        mockApi.fsLocal.list = async (path = '') => ({
          ok: true,
          path,
          entries: [{ name: 'docs', isDirectory: true }],
        });
        mockApi.transfer.recursive = async (intent) => {
          submitted.push(intent);
          return { ok: true, outcome: 'complete', scanned: 1, completed: 1, errors: [] };
        };
        setSnapshot(() => ({
          r1: {
            id: 'r1',
            direction: 'recursive',
            name: 'C:\\src\\docs',
            intent: {
              id: 'r1',
              source: { kind: 'local', path: 'C:\\src\\docs' },
              target: { kind: 'local', path: 'C:\\dst\\docs' },
              moving: false,
              overwrite: false,
              skipExisting: false,
              conflictPolicy: 'overwriteIfNewer',
            },
            bytes: 0,
            status: 'stopped',
            startedAt: 1,
          },
        }));
        await act(async () => {
          await getApi().retryTransfer('r1');
        });
        assert.equal(submitted.length, 1);
        assert.equal(submitted[0]?.conflictPolicy, undefined);
        assert.equal(submitted[0]?.overwrite, choice === 'overwrite');
        assert.equal(
          submitted[0]?.target.path,
          choice === 'overwrite' ? 'C:\\dst\\docs' : 'C:\\dst\\docs (copy)',
        );
      },
      { overwriteAction: 'ask', confirmOverwrite },
    );
  }
});

test('overwriteIfNewerOrDifferentSize replaces size-different files, fails closed on equal-size uncertain files, and enriches OS-dropped local files', async () => {
  const prompted: Array<[string, boolean | undefined]> = [];
  const confirmOverwrite = vi.fn(
    async (name: string, _remaining: number, options?: NameConflictPromptOptions) => {
      prompted.push([name, options?.uncertainTimestamp]);
      return { action: 'skip' as const };
    },
  );
  await withHarness(
    async ({ getApi, mockApi, calls }) => {
      mockApi.fsLocal.list = async (path = '') => ({
        ok: true,
        path,
        entries: [
          {
            name: 'diff-size.bin',
            isDirectory: false,
            size: 2048,
            modifiedAt: '2026-06-01T10:00:00Z',
            modifiedAtPrecision: 'exact' as const,
          },
          {
            name: 'same-size-newer.bin',
            isDirectory: false,
            size: 1024,
            modifiedAt: '2026-06-02T12:00:10Z',
            modifiedAtPrecision: 'exact' as const,
          },
          {
            name: 'same-size-uncertain.bin',
            isDirectory: false,
            size: 1024,
            modifiedAt: '2026-06-02T12:00:00Z',
            modifiedAtPrecision: 'exact' as const,
          },
        ],
      });
      mockApi.transfer.upload = async (
        connectionId,
        id,
        localFile,
        remoteTarget,
        resume,
        overwrite,
      ) => {
        calls.upload.push({ connectionId, id, localFile, remoteTarget, resume, overwrite });
        return { ok: true };
      };
      const targetEntries = [
        {
          name: 'diff-size.bin',
          isDirectory: false,
          size: 1024,
          modifiedAt: '2026-06-05T10:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'same-size-newer.bin',
          isDirectory: false,
          size: 1024,
          modifiedAt: '2026-06-02T12:00:00Z',
          modifiedAtPrecision: 'exact' as const,
        },
        {
          name: 'same-size-uncertain.bin',
          isDirectory: false,
          size: 1024,
          modifiedAt: '2026-06-02T12:00:00Z',
          modifiedAtPrecision: 'coarse' as const,
        },
      ];
      await act(async () => {
        await getApi().handleOsDropFiles(
          {
            kind: 'remote',
            status: 'connected',
            connectionId: 's1',
            protocol: 'ftp',
            path: '/srv',
            entries: targetEntries,
          },
          [
            { path: 'D:\\drop\\diff-size.bin', name: 'diff-size.bin', isDirectory: false },
            {
              path: 'D:\\drop\\same-size-newer.bin',
              name: 'same-size-newer.bin',
              isDirectory: false,
            },
            {
              path: 'D:\\drop\\same-size-uncertain.bin',
              name: 'same-size-uncertain.bin',
              isDirectory: false,
            },
          ],
        );
      });
      assert.deepEqual(prompted, [['same-size-uncertain.bin', true]]);
      assert.deepEqual(calls.upload.map((u) => [u.remoteTarget, u.overwrite]).sort(), [
        ['/srv/diff-size.bin', true],
        ['/srv/same-size-newer.bin', true],
      ]);
    },
    { overwriteAction: 'overwriteIfNewerOrDifferentSize', confirmOverwrite },
  );
});
