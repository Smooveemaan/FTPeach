import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  followLanded,
  scheduleRecursive,
} from '../../../src/features/transfers/recursiveSchedule.ts';
import {
  flushTransferUpdates,
  resetTransfersStoreForTests,
  setTransfersStore,
  updateTransferRow,
} from '../../../src/features/transfers/transferStore.ts';

function deferred<T = void>() {
  let resolve!: (_value: T | PromiseLike<T>) => void;
  let reject!: (_reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRecursiveRow(id: string, attemptId: string, landed?: number) {
  return {
    id,
    attemptId,
    direction: 'recursive' as const,
    name: `/src/${id}`,
    status: 'progress' as const,
    bytes: 0,
    startedAt: 1,
    ...(landed === undefined ? {} : { landed }),
    intent: {
      id: attemptId,
      source: { kind: 'remote' as const, path: `/src/${id}`, connectionId: 'c1' },
      target: { kind: 'local' as const, path: `/dst/${id}` },
      moving: false,
      overwrite: false,
    },
  };
}

describe('recursiveSchedule', () => {
  beforeEach(() => {
    resetTransfersStoreForTests();
  });

  it('dispatches the 3rd folder as soon as the fast 2nd slot frees without head-of-line blocking behind a slow 1st folder', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const thirdStarted = deferred<void>();
    const order: string[] = [];

    const p1 = scheduleRecursive(async () => {
      order.push('start-1');
      return first.promise;
    }, new AbortController().signal);

    const p2 = scheduleRecursive(async () => {
      order.push('start-2');
      return second.promise;
    }, new AbortController().signal);

    const p3 = scheduleRecursive(async () => {
      order.push('start-3');
      thirdStarted.resolve();
      return 'done-3';
    }, new AbortController().signal);

    assert.deepEqual(order, ['start-1', 'start-2']);

    // Finish the 2nd folder while the 1st is still blocked: 3rd must start immediately.
    second.resolve('done-2');
    assert.equal(await p2, 'done-2');
    await thirdStarted.promise;
    assert.equal(await p3, 'done-3');
    assert.deepEqual(order, ['start-1', 'start-2', 'start-3']);

    first.resolve('done-1');
    assert.equal(await p1, 'done-1');
  });

  it('cancels a waiting 3rd folder without consuming a slot or blocking the 4th folder', async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const ac3 = new AbortController();

    const p1 = scheduleRecursive(() => first.promise, new AbortController().signal);
    const p2 = scheduleRecursive(() => second.promise, new AbortController().signal);
    const p3 = scheduleRecursive(async () => 'never', ac3.signal);
    const p4 = scheduleRecursive(async () => 'ok-4', new AbortController().signal);

    ac3.abort();
    await assert.rejects(p3, /cancelled before dispatch/);

    second.resolve();
    await p2;
    assert.equal(await p4, 'ok-4');

    first.resolve();
    await p1;
  });

  it('followLanded refreshes the parent pane only once on landed > 0 and ignores unrelated rows and nested writes', async () => {
    setTransfersStore({
      walk1: makeRecursiveRow('walk1', 'att-1', 0),
      other: makeRecursiveRow('other', 'att-other', 0),
    });

    let calls = 0;
    const refreshGate = deferred<void>();
    const stop = followLanded('walk1', 'att-1', () => {
      calls++;
      return refreshGate.promise;
    });

    // Unrelated row updates must not trigger refresh.
    updateTransferRow('other', (row) => ({ ...row, landed: 1 }));
    flushTransferUpdates();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls, 0);

    // Root target folder appears (landed: 1): triggers exactly one refresh.
    updateTransferRow('walk1', (row) => ({ ...row, landed: 1 }));
    flushTransferUpdates();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls, 1);

    // Many nested files landing while refresh is still in flight and after it completes
    // must not overlap or re-trigger parent pane refreshes.
    for (let landed = 2; landed <= 20; landed++) {
      updateTransferRow('walk1', (row) => ({ ...row, landed }));
      flushTransferUpdates();
    }
    refreshGate.resolve();
    await new Promise((r) => setTimeout(r, 20));
    updateTransferRow('walk1', (row) => ({ ...row, landed: 21 }));
    flushTransferUpdates();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(calls, 1);
    stop();
  });
});
