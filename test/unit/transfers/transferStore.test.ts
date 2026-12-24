import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import {
  beginTransferBatch,
  getTransfersSnapshot,
  resetTransfersStoreForTests,
  setTransfersStore,
  subscribeTransfers,
  COMPLETED_RETENTION,
  transferForAttempt,
  activeTransferForTarget,
  canPauseTransfer,
  canRetryTransfer,
  markConnectionDead,
  adoptClosedConnections,
  transferConnectionIds,
  isConnectionDead,
  retainConnectionRequest,
  rememberConnectionLabels,
  rememberedConnectionLabel,
  updateTransferRow,
  getTransferSummarySnapshot,
  flushTransferUpdates,
  hasTransferCapacity,
  PENDING_TRANSFER_LIMIT,
} from '../../../src/features/transfers/transferStore.ts';
import type { TransferRow } from '../../../src/features/transfers/transferStore.ts';
import type { SiteProtocol } from '../../../src/shared/siteContracts.ts';

test('a fresh process starts without the previous transfer queue', () => {
  const store = new URL('../../../src/features/transfers/transferStore.ts', import.meta.url).href;
  const run = (code: string) =>
    execFileSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `import { setTransfersStore, getTransfersSnapshot } from ${JSON.stringify(store)}; ${code}`,
      ],
      { encoding: 'utf8' },
    ).trim();
  assert.equal(
    run(`
    setTransfersStore({ paused: { id: 'paused', name: 'file', direction: 'down',
      protocol: 'sftp', connectionId: 'server', remoteFile: '/file', localTarget: 'file',
      status: 'paused', bytes: 10, startedAt: 0 } });
    console.log(Object.keys(getTransfersSnapshot()).length);
  `),
    '1',
  );
  assert.equal(run('console.log(Object.keys(getTransfersSnapshot()).length);'), '0');
});

test('connection metadata follows live rows and pending responses through 10k disconnects', () => {
  resetTransfersStoreForTests();
  for (let index = 0; index < 10_000; index++) {
    const id = `connection-${index}`;
    const release = retainConnectionRequest(id);
    rememberConnectionLabels(new Map([[id, 'Server']]));
    markConnectionDead(id);
    rememberConnectionLabels(new Map());
    assert.equal(isConnectionDead(id), true);
    assert.equal(rememberedConnectionLabel(id), 'Server');
    release();
    assert.equal(isConnectionDead(id), false);
    assert.equal(rememberedConnectionLabel(id), undefined);
  }
});

test('a folder walk pauses only where the file it cuts short can carry on', () => {
  const walk = (
    target: 'local' | 'remote',
    targetProtocol?: 'sftp' | 'webdav',
    moving = false,
  ): TransferRow => ({
    id: 'walk',
    name: 'Folder',
    direction: 'recursive',
    status: 'progress',
    bytes: 0,
    startedAt: 0,
    targetProtocol,
    intent: {
      id: 'walk',
      source: { kind: 'remote', path: '/Folder', connectionId: 'a' },
      target:
        target === 'local'
          ? { kind: 'local', path: 'C:\\Folder' }
          : { kind: 'remote', path: '/Moved', connectionId: 'a' },
      moving,
      overwrite: false,
    },
  });
  assert.equal(canPauseTransfer(walk('local')), true, 'a download keeps its partial file');
  assert.equal(canPauseTransfer(walk('remote', 'sftp')), true);
  assert.equal(canPauseTransfer(walk('remote', 'webdav')), false, 'WebDAV restarts the file');
  assert.equal(canPauseTransfer(walk('remote')), false, 'an unknown target promises nothing');
  assert.equal(canPauseTransfer(walk('remote', 'sftp', true)), false, 'a move is one rename');
});

test('retention limits completed history while preserving active and retryable rows and indexes', () => {
  const row = (id: string, status: TransferRow['status']): TransferRow => ({
    id,
    attemptId: `attempt-${id}`,
    direction: 'down',
    protocol: 'sftp',
    name: id,
    connectionId: 'session',
    remoteFile: id,
    localTarget: `C:\\target\\${id}`,
    status,
    bytes: 0,
    startedAt: Number(id) || 0,
  });
  const rows = Object.fromEntries(
    Array.from({ length: 10_000 }, (_, i) => [String(i), row(String(i), 'done')]),
  );
  rows.active = row('active', 'progress');
  rows.failed = row('failed', 'error');
  setTransfersStore(rows);
  assert.equal(Object.keys(getTransfersSnapshot()).length, COMPLETED_RETENTION + 2);
  assert.equal(transferForAttempt('attempt-active')?.id, 'active');
  assert.equal(activeTransferForTarget('local:c:/target/active')?.id, 'active');
  assert.equal(getTransfersSnapshot().failed?.status, 'error');
  assert.equal(transferForAttempt('attempt-0'), undefined);
  setTransfersStore((current) => ({
    ...current,
    active: { ...current.active!, attemptId: 'new-attempt', status: 'done' },
  }));
  assert.equal(transferForAttempt('attempt-active'), undefined);
  assert.equal(activeTransferForTarget('local:c:/target/active'), undefined);
  resetTransfersStoreForTests();
});

test('a connection marked dead can never be retried into again, on either side of a copy', () => {
  resetTransfersStoreForTests();
  const upload: TransferRow = {
    id: 'up',
    direction: 'up',
    protocol: 'sftp',
    name: 'up',
    connectionId: 'gone',
    localFile: 'C:\\local\\up',
    remoteTarget: '/up',
    status: 'stopped',
    bytes: 0,
    startedAt: 0,
  };
  const copy: TransferRow = {
    id: 'copy',
    direction: 'copy',
    protocol: 'sftp',
    name: 'copy',
    sourceConnectionId: 'alive',
    targetConnectionId: 'gone',
    sourcePath: '/src',
    remoteTarget: '/dst',
    status: 'stopped',
    bytes: 0,
    startedAt: 0,
  };
  assert.equal(canRetryTransfer(upload), true);
  assert.equal(canRetryTransfer(copy), true);
  setTransfersStore({ upload, copy });

  let notifications = 0;
  const unsubscribe = subscribeTransfers(() => {
    notifications += 1;
  });
  markConnectionDead('gone');

  assert.equal(canRetryTransfer(upload), false);
  // Dead on either end is enough to sink it, even though 'alive' never was.
  assert.equal(canRetryTransfer(copy), false);
  // Rows already sitting at error/stopped are untouched by the teardown, so the
  // set growing is the only thing that can tell them to grey out their Retry.
  assert.equal(notifications, 1);
  markConnectionDead('gone');
  assert.equal(notifications, 1, 'remarking a known-dead connection redraws nothing');
  unsubscribe();
  resetTransfersStoreForTests();
});

test('a new connection to the same account takes over the finished rows a closed one left', () => {
  resetTransfersStoreForTests();
  const row = (id: string, connectionId: string, status: TransferRow['status']): TransferRow => ({
    id,
    direction: 'up',
    protocol: 'sftp',
    name: id,
    connectionId,
    localFile: `C:\\${id}`,
    remoteTarget: `/${id}`,
    status,
    bytes: 0,
    startedAt: 0,
  });
  const walk: TransferRow = {
    id: 'walk',
    direction: 'recursive',
    name: 'walk',
    status: 'stopped',
    bytes: 0,
    startedAt: 0,
    intent: {
      id: 'walk',
      source: { kind: 'local', path: 'C:\\walk' },
      target: { kind: 'remote', path: '/walk', connectionId: 'lost' },
      moving: false,
      overwrite: false,
    },
  };
  adoptClosedConnections('lost', 'server A');
  adoptClosedConnections('elsewhere', 'server B');
  setTransfersStore({
    failed: row('failed', 'lost', 'error'),
    other: row('other', 'elsewhere', 'error'),
    walk,
  });
  markConnectionDead('lost');
  markConnectionDead('elsewhere');
  assert.equal(canRetryTransfer(getTransfersSnapshot().failed!), false);

  adoptClosedConnections('again', 'server A');

  const rows = getTransfersSnapshot();
  assert.equal(canRetryTransfer(rows.failed!), true);
  assert.deepEqual(transferConnectionIds(rows.failed!), ['again']);
  assert.deepEqual(transferConnectionIds(rows.walk!), ['again']);
  // Another server's rows stay with their own closed connection.
  assert.deepEqual(transferConnectionIds(rows.other!), ['elsewhere']);
  assert.equal(canRetryTransfer(rows.other!), false);
  resetTransfersStoreForTests();
});

test('transfer store does not notify subscribers for identity updates', () => {
  resetTransfersStoreForTests();
  let notifications = 0;
  const unsubscribe = subscribeTransfers(() => {
    notifications += 1;
  });

  setTransfersStore((current) => current);
  assert.equal(notifications, 0);

  setTransfersStore({ ...getTransfersSnapshot() });
  assert.equal(notifications, 0);
  unsubscribe();
});

test('row updates preserve old snapshots and do not publish unchanged values', () => {
  resetTransfersStoreForTests();
  const row: TransferRow = {
    id: 'hot',
    attemptId: 'attempt',
    name: 'hot',
    direction: 'down',
    protocol: 'sftp',
    connectionId: 'c',
    remoteFile: '/hot',
    localTarget: 'C:/hot',
    status: 'progress',
    bytes: 0,
    startedAt: 1,
  };
  setTransfersStore({ hot: row });
  const before = getTransfersSnapshot();
  const summary = getTransferSummarySnapshot();
  let calls = 0;
  const stop = subscribeTransfers(() => calls++);
  updateTransferRow('hot', (current) => ({ ...current, bytes: 10 }));
  assert.equal(before.hot?.bytes, 0);
  assert.equal(getTransfersSnapshot().hot?.bytes, 10);
  assert.equal(getTransferSummarySnapshot(), summary);
  updateTransferRow('hot', (current) => ({ ...current, bytes: 10 }));
  assert.equal(calls, 1);
  updateTransferRow('hot', (current) => ({ ...current, attemptId: 'retry', status: 'paused' }));
  assert.equal(transferForAttempt('attempt'), undefined);
  assert.equal(transferForAttempt('retry')?.status, 'paused');
  assert.equal(activeTransferForTarget('local:c:/hot'), undefined);
  assert.equal(getTransferSummarySnapshot().activeTransfersCount, 0);
  assert.equal(getTransferSummarySnapshot().hasPausedTransfers, true);
  stop();
});

test('a progress burst publishes once and terminal updates flush immediately', () => {
  resetTransfersStoreForTests();
  const row: TransferRow = {
    id: 'a',
    name: 'a',
    direction: 'down',
    protocol: 'sftp',
    connectionId: 'c',
    remoteFile: '/a',
    localTarget: 'C:/a',
    status: 'progress',
    bytes: 0,
    startedAt: 1,
  };
  setTransfersStore({ a: row });
  let calls = 0;
  const stop = subscribeTransfers(() => calls++);
  for (let bytes = 1; bytes <= 100; bytes++)
    updateTransferRow('a', (current) => ({ ...current, bytes }), true);
  assert.equal(calls, 0);
  assert.equal(transferForAttempt('a')?.bytes, 100);
  updateTransferRow('a', (current) => ({ ...current, status: 'stopped' }));
  assert.equal(calls, 1);
  flushTransferUpdates();
  assert.equal(calls, 1);
  assert.equal(transferForAttempt('a')?.status, 'stopped');
  stop();
});

test('random lifecycle updates keep indexes and counters equal to a full scan', () => {
  resetTransfersStoreForTests();
  let seed = 7829;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const statuses = [
    'queued',
    'progress',
    'paused',
    'cancelling',
    'stopped',
    'error',
    'done',
  ] as const;
  for (let step = 0; step < 2000; step++) {
    const id = String(random() % 100);
    const status = statuses[random() % statuses.length]!;
    const previous = getTransfersSnapshot()[id];
    if (previous && random() % 4 === 0) {
      setTransfersStore((state) => {
        const next = { ...state };
        delete next[id];
        return next;
      });
    } else if (previous) {
      updateTransferRow(id, (row) => ({ ...row, status, attemptId: `${id}-${step}`, bytes: step }));
    } else {
      setTransfersStore((state) => ({
        ...state,
        [id]: {
          id,
          name: id,
          direction: 'down',
          protocol: 'sftp',
          connectionId: 'c',
          remoteFile: id,
          localTarget: `C:/${id}`,
          startedAt: step,
          status,
          bytes: 0,
        },
      }));
    }
    const rows = Object.values(getTransfersSnapshot());
    const active = rows.filter((row) => ['queued', 'progress', 'cancelling'].includes(row.status));
    const summary = getTransferSummarySnapshot();
    assert.equal(summary.activeTransfersCount, active.length);
    assert.equal(
      summary.hasPausedTransfers,
      rows.some((row) => row.status === 'paused'),
    );
    assert.equal(
      summary.hasCompletedTransfers,
      rows.some((row) => ['done', 'stopped'].includes(row.status)),
    );
    assert.equal(
      summary.hasFailedTransfers,
      rows.some((row) => row.status === 'error'),
    );
    for (const row of rows) {
      assert.equal(transferForAttempt(row.attemptId || row.id), row);
      assert.equal(
        activeTransferForTarget(`local:c:/${row.id}`),
        active.includes(row) ? row : undefined,
      );
    }
    if (previous?.attemptId && previous.attemptId !== getTransfersSnapshot()[id]?.attemptId)
      assert.equal(transferForAttempt(previous.attemptId), undefined);
  }
});

test('admission budget refuses new work without evicting queued or paused rows', () => {
  resetTransfersStoreForTests();
  const rows = Object.fromEntries(
    Array.from({ length: PENDING_TRANSFER_LIMIT }, (_, index) => {
      const id = String(index);
      const row: TransferRow = {
        id,
        name: id,
        direction: 'down',
        protocol: 'sftp',
        connectionId: 'c',
        remoteFile: id,
        localTarget: id,
        status: 'queued',
        bytes: 0,
        startedAt: index,
      };
      return [id, row];
    }),
  );
  setTransfersStore(rows);
  assert.equal(hasTransferCapacity(), false);
  assert.equal(Object.keys(getTransfersSnapshot()).length, PENDING_TRANSFER_LIMIT);
  updateTransferRow('0', (row) => ({ ...row, status: 'paused' }));
  assert.equal(hasTransferCapacity(), true);
  assert.equal(getTransfersSnapshot()['0']?.status, 'paused');
});

test('settling a colliding target does not hide another active owner', () => {
  resetTransfersStoreForTests();
  const row: TransferRow = {
    id: 'a',
    name: 'a',
    direction: 'down',
    protocol: 'sftp',
    connectionId: 'c',
    remoteFile: '/a',
    localTarget: 'C:/shared',
    status: 'progress',
    bytes: 0,
    startedAt: 1,
  };
  setTransfersStore({ a: row, b: { ...row, id: 'b' } });
  updateTransferRow('a', (row) => ({ ...row, status: 'error' }));
  assert.equal(activeTransferForTarget('local:c:/shared')?.id, 'b');
});

test('retention caps failures apart from successes, including a row that just failed', () => {
  resetTransfersStoreForTests();
  const row = (id: string, status: TransferRow['status'], startedAt: number): TransferRow => ({
    id,
    direction: 'down',
    protocol: 'sftp',
    name: id,
    connectionId: 'session',
    remoteFile: id,
    localTarget: `C:\target\${id}`,
    status,
    bytes: 0,
    startedAt,
  });
  const rows: Record<string, TransferRow> = {};
  for (let i = 0; i < 1500; i++) {
    rows[`done-${i}`] = row(`done-${i}`, 'done', i);
    rows[`failed-${i}`] = row(`failed-${i}`, i % 2 ? 'error' : 'stopped', i);
  }
  rows.active = row('active', 'progress', 5000);
  setTransfersStore(rows);
  const snapshot = getTransfersSnapshot();
  assert.equal(Object.keys(snapshot).length, COMPLETED_RETENTION * 2 + 1);
  assert.equal(snapshot['failed-499'], undefined);
  assert.ok(snapshot['failed-500']);
  assert.ok(snapshot['done-500'], 'successes never displace failures, nor the reverse');

  updateTransferRow('active', (current) => ({ ...current, status: 'error' }));
  const after = getTransfersSnapshot();
  assert.equal(after.active?.status, 'error');
  assert.equal(after['failed-500'], undefined, 'the oldest failure makes room');
  assert.equal(Object.keys(after).length, COMPLETED_RETENTION * 2);
});

function summaryOf(rows: Record<string, TransferRow>) {
  resetTransfersStoreForTests();
  setTransfersStore(rows);
  return getTransferSummarySnapshot();
}

function upload(id: string, protocol: SiteProtocol, status: TransferRow['status']): TransferRow {
  return {
    id,
    direction: 'up',
    protocol,
    name: id,
    connectionId: 'c',
    localFile: `C:\\${id}`,
    remoteTarget: `/${id}`,
    status,
    bytes: 0,
    startedAt: 0,
  };
}

test('transfer summary ignores byte-only detail and exposes command capabilities', () => {
  const summary = summaryOf({
    upload: upload('upload', 'webdav', 'progress'),
    download: {
      id: 'download',
      direction: 'down',
      protocol: 'sftp',
      name: 'download',
      connectionId: 'c',
      remoteFile: '/download',
      localTarget: 'C:\\download',
      status: 'paused',
      bytes: 20,
      startedAt: 0,
    },
    failed: upload('failed', 'ftp', 'error'),
  });
  assert.equal(summary.transfersEmpty, false);
  assert.equal(summary.hasActiveTransfers, true);
  assert.equal(summary.activeTransfersCount, 1);
  assert.equal(summary.hasPausableTransfers, false, 'a WebDAV upload cannot pause');
  assert.equal(summary.pauseUnsupportedByWebdav, true, 'only a WebDAV upload is active');
  assert.equal(summary.hasPausedTransfers, true);
  assert.equal(summary.hasCompletedTransfers, false);
  assert.equal(summary.hasFailedTransfers, true);
  assert.equal(summary.canResumeAllTransfers, true);
  assert.equal(summary.hasRetryableTransfers, true);
  assert.equal(summary.retryableTransfersCount, 1);
  resetTransfersStoreForTests();
});

test('resume-all takes the shared button once nothing left running can pause', () => {
  const webdav = upload('webdav', 'webdav', 'progress');
  const ftp = upload('ftp', 'ftp', 'paused');
  const sftp = (status: 'paused' | 'progress' | 'cancelling') => upload('sftp', 'sftp', status);

  assert.equal(
    summaryOf({ webdav, ftp, sftp: sftp('paused') }).canResumeAllTransfers,
    true,
    'a WebDAV upload still running must not lock the paused rows out',
  );
  assert.equal(
    summaryOf({ webdav, ftp, sftp: sftp('progress') }).canResumeAllTransfers,
    false,
    'a row pause-all can still reach keeps the button on Pause',
  );
  assert.equal(
    summaryOf({ webdav, ftp, sftp: sftp('cancelling') }).canResumeAllTransfers,
    false,
    'a pause still winding down would be skipped by resume-all',
  );
  assert.equal(summaryOf({ webdav }).canResumeAllTransfers, false);
  resetTransfersStoreForTests();
});

test('pauseUnsupportedByWebdav is true only when every active non-pausable transfer is a WebDAV upload', () => {
  const webdavFile = upload('dav-file', 'webdav', 'progress');
  const webdavFolder: TransferRow = {
    id: 'dav-folder',
    direction: 'recursive',
    name: 'docs',
    targetProtocol: 'webdav',
    intent: {
      id: 'dav-folder',
      source: { kind: 'local', path: 'C:\\docs' },
      target: { kind: 'remote', connectionId: 'c', path: '/docs' },
      moving: false,
      overwrite: true,
    },
    status: 'progress',
    bytes: 0,
    startedAt: 0,
  };
  const localCopy: TransferRow = {
    id: 'local-1',
    direction: 'local',
    name: 'a.bin',
    localFile: 'C:\\a.bin',
    localTarget: 'D:\\a.bin',
    status: 'progress',
    bytes: 0,
    startedAt: 0,
  };
  const relayCopy: TransferRow = {
    id: 'relay-1',
    direction: 'copy',
    protocol: 'sftp',
    name: 'b.bin',
    sourceConnectionId: 'c1',
    targetConnectionId: 'c2',
    sourcePath: '/a/b.bin',
    remoteTarget: '/b/b.bin',
    status: 'progress',
    bytes: 0,
    startedAt: 0,
  };
  const serverMove: TransferRow = {
    id: 'move-1',
    direction: 'recursive',
    name: 'dir',
    targetProtocol: 'webdav',
    intent: {
      id: 'move-1',
      source: { kind: 'remote', connectionId: 'c', path: '/a/dir' },
      target: { kind: 'remote', connectionId: 'c', path: '/b/dir' },
      moving: true,
      overwrite: true,
    },
    status: 'progress',
    bytes: 0,
    startedAt: 0,
  };

  assert.equal(summaryOf({ webdavFile }).pauseUnsupportedByWebdav, true);
  assert.equal(summaryOf({ webdavFolder }).pauseUnsupportedByWebdav, true);
  assert.equal(summaryOf({ webdavFile, webdavFolder }).pauseUnsupportedByWebdav, true);
  assert.equal(summaryOf({ localCopy }).pauseUnsupportedByWebdav, false);
  assert.equal(summaryOf({ relayCopy }).pauseUnsupportedByWebdav, false);
  assert.equal(summaryOf({ serverMove }).pauseUnsupportedByWebdav, false);
  assert.equal(summaryOf({ webdavFile, localCopy }).pauseUnsupportedByWebdav, false);
  assert.equal(
    summaryOf({ webdavFile, sftp: upload('sftp-1', 'sftp', 'progress') }).pauseUnsupportedByWebdav,
    false,
  );
  resetTransfersStoreForTests();
});

test('an empty queue and a row on a dead connection summarize as nothing to do', () => {
  assert.deepEqual(summaryOf({}), {
    transfersEmpty: true,
    hasCompletedTransfers: false,
    hasFailedTransfers: false,
    hasActiveTransfers: false,
    activeTransfersCount: 0,
    hasPausableTransfers: false,
    pauseUnsupportedByWebdav: false,
    hasPausedTransfers: false,
    pausedTransfersCount: 0,
    canResumeAllTransfers: false,
    hasRetryableTransfers: false,
    retryableTransfersCount: 0,
    succeededTransfersCount: 0,
  });
  setTransfersStore({
    failed: upload('failed', 'sftp', 'error'),
    stopped: upload('stopped', 'sftp', 'stopped'),
  });
  assert.equal(getTransferSummarySnapshot().hasRetryableTransfers, true);
  assert.equal(getTransferSummarySnapshot().retryableTransfersCount, 2);
  markConnectionDead('c');
  assert.equal(getTransferSummarySnapshot().hasRetryableTransfers, false);
  assert.equal(getTransferSummarySnapshot().retryableTransfersCount, 0);
  resetTransfersStoreForTests();
});

test('open transfer batches hold hasActiveTransfers across item gaps without flagging empty batches', () => {
  resetTransfersStoreForTests();

  // An empty batch (e.g. cancelled before admitting any file) must never look active.
  const empty = beginTransferBatch();
  assert.equal(getTransferSummarySnapshot().hasActiveTransfers, false);
  empty.end();
  assert.equal(getTransferSummarySnapshot().hasActiveTransfers, false);

  // Once a batch has admitted an active row, hasActiveTransfers stays true
  // between sequential items until the batch closes.
  const batch = beginTransferBatch();
  setTransfersStore({ a: upload('a', 'sftp', 'progress') });
  assert.equal(getTransferSummarySnapshot().hasActiveTransfers, true);
  assert.equal(getTransferSummarySnapshot().activeTransfersCount, 1);

  // An unrelated empty batch opened while another transfer is already running
  // must not keep hasActiveTransfers stuck true once the active batch ends.
  const overlappingEmpty = beginTransferBatch();
  updateTransferRow('a', (row) => ({ ...row, status: 'done' }));
  assert.equal(getTransferSummarySnapshot().activeTransfersCount, 0);
  assert.equal(getTransferSummarySnapshot().hasActiveTransfers, true);

  batch.end();
  assert.equal(getTransferSummarySnapshot().hasActiveTransfers, false);
  overlappingEmpty.end();
  assert.equal(getTransferSummarySnapshot().hasActiveTransfers, false);
  resetTransfersStoreForTests();
});

test('drag-out capabilities and target keys follow whether the destination path is known', () => {
  resetTransfersStoreForTests();
  const base = {
    direction: 'down' as const,
    dragOut: true as const,
    protocol: 'sftp' as const,
    connectionId: 'c',
    name: 'photo.jpg',
    remoteFile: '/remote/photo.jpg',
    bytes: 0,
    startedAt: 1,
  };
  const unknownTarget: TransferRow = { ...base, id: 'win-file', status: 'progress' };
  const macFile: TransferRow = {
    ...base,
    id: 'mac-file',
    localTarget: '/Users/dev/Desktop/photo.jpg',
    status: 'progress',
  };
  const macFolder: TransferRow = {
    ...base,
    id: 'mac-folder',
    name: 'Album',
    remoteFile: '/remote/Album',
    localTarget: '/Users/dev/Desktop/Album',
    isDirectory: true,
    status: 'progress',
  };

  assert.equal(canPauseTransfer(unknownTarget), false);
  assert.equal(canPauseTransfer(macFile), true);
  assert.equal(canPauseTransfer(macFolder), false);

  assert.equal(canRetryTransfer({ ...unknownTarget, status: 'stopped' }), false);
  assert.equal(canRetryTransfer({ ...macFile, status: 'stopped' }), true);
  assert.equal(canRetryTransfer({ ...macFolder, status: 'stopped' }), true);

  setTransfersStore({ 'mac-file': macFile, 'win-file': unknownTarget });
  assert.equal(activeTransferForTarget('local:/users/dev/desktop/photo.jpg')?.id, 'mac-file');
  assert.equal(getTransferSummarySnapshot().hasPausableTransfers, true);

  setTransfersStore({ 'mac-folder': { ...macFolder, status: 'stopped' } });
  assert.equal(getTransferSummarySnapshot().hasPausableTransfers, false);
  assert.equal(getTransferSummarySnapshot().hasRetryableTransfers, true);

  markConnectionDead('c');
  assert.equal(canRetryTransfer({ ...macFile, status: 'stopped' }), false);
  assert.equal(getTransferSummarySnapshot().hasRetryableTransfers, false);
  resetTransfersStoreForTests();
});

test('finishedAt is stamped when entering terminal states and cleared when retried', () => {
  resetTransfersStoreForTests();
  const row: TransferRow = {
    id: 'ts-row',
    attemptId: 'a1',
    name: 'video.mp4',
    direction: 'up',
    protocol: 'ftp',
    connectionId: 'c',
    localFile: 'C:/video.mp4',
    remoteTarget: '/video.mp4',
    status: 'progress',
    bytes: 0,
    startedAt: 100,
  };
  setTransfersStore({ 'ts-row': row });
  assert.equal(getTransfersSnapshot()['ts-row']?.finishedAt, undefined);

  const beforeFail = Date.now();
  updateTransferRow('ts-row', (current) => ({
    ...current,
    status: 'error',
    errorMessage: 'Timed out',
  }));
  const failedAt = getTransfersSnapshot()['ts-row']?.finishedAt;
  assert.equal(typeof failedAt, 'number');
  assert.ok(failedAt! >= beforeFail);

  // Subsequent terminal updates preserve finishedAt when omitted.
  updateTransferRow('ts-row', (current) => ({ ...current, bytes: 50, finishedAt: undefined }));
  assert.equal(getTransfersSnapshot()['ts-row']?.finishedAt, failedAt);

  // Retrying clears finishedAt until the new attempt settles.
  updateTransferRow('ts-row', (current) => ({ ...current, attemptId: 'a2', status: 'queued' }));
  assert.equal(getTransfersSnapshot()['ts-row']?.finishedAt, undefined);

  updateTransferRow('ts-row', (current) => ({ ...current, status: 'done', finishedAt: 987654 }));
  assert.equal(getTransfersSnapshot()['ts-row']?.finishedAt, 987654);
  resetTransfersStoreForTests();
});

test('succeededTransfersCount increments only on live transitions to done and ignores clears or failures', () => {
  resetTransfersStoreForTests();
  const baseRow: TransferRow = {
    id: 'done-seed',
    name: 'seed.txt',
    direction: 'up',
    protocol: 'sftp',
    connectionId: 'c1',
    localFile: 'C:/seed.txt',
    remoteTarget: '/seed.txt',
    status: 'done',
    bytes: 10,
    total: 10,
    startedAt: 1,
  };
  // Seeding an already-done row (e.g. visual fixtures) does not count as a live completion.
  setTransfersStore({ 'done-seed': baseRow });
  assert.equal(getTransferSummarySnapshot().succeededTransfersCount, 0);

  // Active row failing or stopping does not increment succeededTransfersCount.
  const active: TransferRow = { ...baseRow, id: 'live', name: 'live.txt', status: 'progress' };
  setTransfersStore({ live: active });
  updateTransferRow('live', (row) => ({ ...row, status: 'error', errorMessage: 'boom' }));
  updateTransferRow('live', (row) => ({ ...row, status: 'queued' }));
  updateTransferRow('live', (row) => ({ ...row, status: 'stopped' }));
  assert.equal(getTransferSummarySnapshot().succeededTransfersCount, 0);

  // Live transition to done increments monotonically and survives clearing finished rows.
  updateTransferRow('live', (row) => ({ ...row, status: 'queued' }));
  updateTransferRow('live', (row) => ({ ...row, status: 'done' }));
  assert.equal(getTransferSummarySnapshot().succeededTransfersCount, 1);

  setTransfersStore({});
  assert.equal(getTransferSummarySnapshot().succeededTransfersCount, 1);
  resetTransfersStoreForTests();
});
