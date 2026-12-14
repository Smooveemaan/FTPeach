import assert from 'node:assert/strict';
import test from 'node:test';
import { computeOverallTransferProgress } from '../../../src/features/transfers/transferProgress.ts';
import {
  addTransferRow,
  beginTransferBatch,
  COMPLETED_RETENTION,
  getBatchTransferIds,
  getEvictedBatchProgress,
  getTransfersSnapshot,
  hasActiveOpenTransferBatch,
  iterBatchTransferRows,
  resetTransfersStoreForTests,
  setTransfersStore,
  updateTransferRow,
} from '../../../src/features/transfers/transferStore.ts';
import type { TransferRow, TransferStatus } from '../../../src/features/transfers/transferStore.ts';

function row(id: string, status: TransferStatus, bytes: number, total?: number): TransferRow {
  return {
    id,
    name: `${id}.bin`,
    direction: 'down',
    protocol: 'sftp',
    connectionId: 'c1',
    remoteFile: `/${id}.bin`,
    localTarget: `C:\\${id}.bin`,
    status,
    bytes,
    total,
    startedAt: 1,
  };
}

test('overall progress stays quiet when idle or when only finished rows remain', () => {
  assert.equal(computeOverallTransferProgress([]), null);
  assert.equal(
    computeOverallTransferProgress([
      row('a', 'done', 100, 100),
      row('b', 'error', 40, 100),
      row('c', 'stopped', 20, 100),
    ]),
    null,
  );
});

test('overall progress stays monotonic as files finish and ignores earlier completed runs', () => {
  resetTransfersStoreForTests();
  try {
    // Old completed row from an earlier transfer.
    setTransfersStore({ old: row('old', 'done', 500, 500) });
    assert.equal(getBatchTransferIds().size, 0);

    // Start a 2-file batch (100 B each).
    setTransfersStore({
      old: row('old', 'done', 500, 500),
      a: row('a', 'progress', 50, 100),
      b: row('b', 'queued', 0, 100),
    });
    const first = computeOverallTransferProgress(Object.values(getTransfersSnapshot()), {
      batchIds: getBatchTransferIds(),
      getSpeed: (id) => (id === 'a' ? 25 : null),
    });
    assert.deepEqual(first, {
      state: 'active',
      percent: 25,
      bytes: 50,
      total: 200,
      doneCount: 0,
      totalCount: 2,
      speed: 25,
      remaining: 6,
    });

    // File a settles to done even if its last byte tick lagged behind total.
    updateTransferRow('a', (r) => ({ ...r, status: 'done', bytes: 95 }));
    updateTransferRow('b', (r) => ({ ...r, status: 'progress', bytes: 20 }));
    const second = computeOverallTransferProgress(Object.values(getTransfersSnapshot()), {
      batchIds: getBatchTransferIds(),
    });
    assert.equal(second?.percent, 60);
    assert.equal(second?.bytes, 120);
    assert.equal(second?.total, 200);
    assert.equal(second?.doneCount, 1);
    assert.equal(second?.totalCount, 2);

    // Pausing file b keeps batch progress at 60% in paused state.
    updateTransferRow('b', (r) => ({ ...r, status: 'paused' }));
    const paused = computeOverallTransferProgress(Object.values(getTransfersSnapshot()), {
      batchIds: getBatchTransferIds(),
    });
    assert.equal(paused?.state, 'paused');
    assert.equal(paused?.percent, 60);
    assert.equal(paused?.speed, null);
    assert.equal(paused?.remaining, null);

    // Completing file b clears the batch so the next batch starts clean.
    updateTransferRow('b', (r) => ({ ...r, status: 'done', bytes: 100 }));
    assert.equal(getBatchTransferIds().size, 0);
    assert.equal(
      computeOverallTransferProgress(Object.values(getTransfersSnapshot()), {
        batchIds: getBatchTransferIds(),
      }),
      null,
    );
  } finally {
    resetTransfersStoreForTests();
  }
});

test('unknown-size queued or running transfers make percent indeterminate without losing bytes or speed', () => {
  const result = computeOverallTransferProgress(
    [row('a', 'progress', 50, 100), row('b', 'queued', 0, undefined)],
    { getSpeed: (id) => (id === 'a' ? 10 : null) },
  );
  assert.deepEqual(result, {
    state: 'active',
    percent: null,
    bytes: 50,
    total: null,
    doneCount: 0,
    totalCount: 2,
    speed: 10,
    remaining: null,
  });
});

test('stopped and failed rows leave the active batch denominator while remaining work continues', () => {
  resetTransfersStoreForTests();
  try {
    setTransfersStore({
      a: row('a', 'progress', 50, 100),
      b: row('b', 'queued', 0, 100),
      c: row('c', 'queued', 0, 100),
    });
    updateTransferRow('a', (r) => ({ ...r, status: 'done', bytes: 100 }));
    updateTransferRow('b', (r) => ({ ...r, status: 'stopped' }));
    updateTransferRow('c', (r) => ({ ...r, status: 'progress', bytes: 50 }));

    const progress = computeOverallTransferProgress(Object.values(getTransfersSnapshot()), {
      batchIds: getBatchTransferIds(),
    });
    assert.equal(progress?.percent, 75);
    assert.equal(progress?.doneCount, 1);
    assert.equal(progress?.totalCount, 2);

    // A failed row also leaves the denominator so remaining files can still reach 100%.
    updateTransferRow('c', (r) => ({ ...r, status: 'error' }));
    assert.equal(getBatchTransferIds().size, 0);
    assert.equal(
      computeOverallTransferProgress(Object.values(getTransfersSnapshot()), {
        batchIds: getBatchTransferIds(),
      }),
      null,
    );
  } finally {
    resetTransfersStoreForTests();
  }
});

test('open streaming batches keep completed rows counted between sequential items', () => {
  resetTransfersStoreForTests();
  try {
    const batch = beginTransferBatch();
    // Before any row has landed, an empty open batch stays quiet instead of flashing indeterminate.
    assert.equal(
      computeOverallTransferProgress([], {
        batchIds: getBatchTransferIds(),
        hasActiveOpenBatch: true,
      }),
      null,
    );
    setTransfersStore({ a: row('a', 'progress', 0, 100) });
    updateTransferRow('a', (r) => ({ ...r, status: 'done', bytes: 100 }));
    assert.equal(hasActiveOpenTransferBatch(), true);
    assert.equal(getBatchTransferIds().has('a'), true);

    const between = computeOverallTransferProgress(Object.values(getTransfersSnapshot()), {
      batchIds: getBatchTransferIds(),
      hasActiveOpenBatch: hasActiveOpenTransferBatch(),
    });
    assert.equal(between?.state, 'active');
    assert.equal(between?.percent, null);
    assert.equal(between?.bytes, 100);
    assert.equal(between?.doneCount, 1);

    setTransfersStore({ ...getTransfersSnapshot(), b: row('b', 'progress', 50, 100) });
    const next = computeOverallTransferProgress(Object.values(getTransfersSnapshot()), {
      batchIds: getBatchTransferIds(),
      hasActiveOpenBatch: hasActiveOpenTransferBatch(),
    });
    assert.equal(next?.percent, 75);
    assert.equal(next?.doneCount, 1);
    assert.equal(next?.totalCount, 2);

    updateTransferRow('b', (r) => ({ ...r, status: 'done', bytes: 100 }));
    batch.end();
    assert.equal(getBatchTransferIds().size, 0);
  } finally {
    resetTransfersStoreForTests();
  }
});

test('zero-byte batches avoid division by zero and cancelling-only rows report cancelling state', () => {
  const zeroBytes = computeOverallTransferProgress(
    [row('a', 'done', 0, 0), row('b', 'progress', 0, 0)],
    { batchIds: new Set(['a', 'b']) },
  );
  assert.equal(zeroBytes?.percent, null);
  assert.equal(zeroBytes?.doneCount, 1);
  assert.equal(zeroBytes?.totalCount, 2);

  const cancelling = computeOverallTransferProgress([row('a', 'cancelling', 40, 100)]);
  assert.equal(cancelling?.state, 'cancelling');
  assert.equal(cancelling?.percent, 40);

  // Remaining zero-byte row keeps overall progress capped at 99% with no 00:00 ETA.
  const trailingZeroByte = computeOverallTransferProgress(
    [row('a', 'done', 100, 100), row('b', 'queued', 0, 0)],
    { batchIds: new Set(['a', 'b']), getSpeed: () => 50 },
  );
  assert.equal(trailingZeroByte?.percent, 99);
  assert.equal(trailingZeroByte?.remaining, null);
});

test('backend total=0 sentinel with flowing bytes is treated as unknown size, not 0 B', () => {
  const mixed = computeOverallTransferProgress([
    row('known', 'progress', 50, 100),
    row('stream', 'progress', 250, 0),
  ]);
  assert.equal(mixed?.percent, null);
  assert.equal(mixed?.total, null);
  assert.equal(mixed?.bytes, 300);

  const settled = computeOverallTransferProgress(
    [row('stream', 'done', 250, 0), row('known', 'progress', 50, 100)],
    { batchIds: new Set(['stream', 'known']) },
  );
  assert.equal(settled?.bytes, 300);
  assert.equal(settled?.total, 350);
  assert.equal(settled?.percent, 85);
});

test('cancelling active rows alongside paused rows reports cancelling state', () => {
  const result = computeOverallTransferProgress([
    row('a', 'cancelling', 40, 100),
    row('b', 'paused', 20, 100),
  ]);
  assert.equal(result?.state, 'cancelling');
  assert.equal(result?.percent, 30);
});

test('long batches keep evicted completed rows counted beyond retention limit', () => {
  resetTransfersStoreForTests();
  try {
    const initial: Record<string, TransferRow> = {
      active: row('active', 'progress', 0, 100),
    };
    for (let i = 0; i < COMPLETED_RETENTION + 5; i += 1) {
      initial[`f${i}`] = row(`f${i}`, 'queued', 0, 100);
    }
    setTransfersStore(initial);
    // Complete all f* rows so retention evicts 5 of them while active keeps the batch alive.
    setTransfersStore((prev) => {
      const next: Record<string, TransferRow> = { active: prev.active! };
      for (let i = 0; i < COMPLETED_RETENTION + 5; i += 1) {
        next[`f${i}`] = { ...prev[`f${i}`]!, status: 'done', bytes: 100 };
      }
      return next;
    });
    assert.deepEqual(getEvictedBatchProgress(), { count: 5, bytes: 500 });
    const progress = computeOverallTransferProgress(Object.values(getTransfersSnapshot()), {
      batchIds: getBatchTransferIds(),
      evictedDone: getEvictedBatchProgress(),
    });
    assert.equal(progress?.doneCount, COMPLETED_RETENTION + 5);
    assert.equal(progress?.totalCount, COMPLETED_RETENTION + 6);
    assert.equal(progress?.bytes, (COMPLETED_RETENTION + 5) * 100);
    assert.equal(progress?.total, (COMPLETED_RETENTION + 6) * 100);
    assert.equal(progress?.percent, 99);

    updateTransferRow('active', (r) => ({ ...r, status: 'done', bytes: 100 }));
    assert.deepEqual(getEvictedBatchProgress(), { count: 0, bytes: 0 });
  } finally {
    resetTransfersStoreForTests();
  }
});

test('iterBatchTransferRows computes identical progress across add, pause, stop and finish without exposing full snapshot', () => {
  resetTransfersStoreForTests();
  try {
    // Seed 500 old completed rows that must not be scanned by iterBatchTransferRows.
    const old: Record<string, TransferRow> = {};
    for (let i = 0; i < 500; i += 1) old[`old-${i}`] = row(`old-${i}`, 'done', 100, 100);
    setTransfersStore(old);

    addTransferRow(row('a', 'queued', 0, 100));
    addTransferRow(row('b', 'queued', 0, 200));
    addTransferRow(row('c', 'queued', 0, 100));
    assert.equal([...iterBatchTransferRows()].length, 3);

    updateTransferRow('a', (r) => ({ ...r, status: 'progress', bytes: 50 }));
    updateTransferRow('b', (r) => ({ ...r, status: 'paused', bytes: 100 }));
    updateTransferRow('c', (r) => ({ ...r, status: 'stopped', bytes: 0 }));
    const mid = computeOverallTransferProgress(iterBatchTransferRows(), {
      batchIds: getBatchTransferIds(),
      evictedDone: getEvictedBatchProgress(),
    });
    assert.equal(mid?.state, 'active');
    assert.equal(mid?.bytes, 150);
    assert.equal(mid?.total, 300);
    assert.equal(mid?.percent, 50);
    assert.equal(mid?.totalCount, 2);

    updateTransferRow('a', (r) => ({ ...r, status: 'done', bytes: 100 }));
    const pausedOnly = computeOverallTransferProgress(iterBatchTransferRows(), {
      batchIds: getBatchTransferIds(),
      evictedDone: getEvictedBatchProgress(),
    });
    assert.equal(pausedOnly?.state, 'paused');
    assert.equal(pausedOnly?.doneCount, 1);
    assert.equal(pausedOnly?.totalCount, 2);
    assert.equal(pausedOnly?.bytes, 200);

    updateTransferRow('b', (r) => ({ ...r, status: 'done', bytes: 200 }));
    assert.equal([...iterBatchTransferRows()].length, 0);
    assert.equal(
      computeOverallTransferProgress(iterBatchTransferRows(), {
        batchIds: getBatchTransferIds(),
      }),
      null,
    );
  } finally {
    resetTransfersStoreForTests();
  }
});
