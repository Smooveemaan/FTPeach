import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createFolderSizeStore,
  type FolderSizeApi,
  type FolderSizeSlotMeta,
} from '../../../src/features/file-browser/folderSizeStore.ts';
import {
  readyUnsubscribe,
  type FolderStats,
  type FolderStatsProgress,
  type FolderStatsResult,
} from '../../../src/platform/ipcContracts.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (_value: T) => void;
  reject: (_reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (_value: T) => void;
  let reject!: (_reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStats(totalBytes: number, overrides: Partial<FolderStats> = {}): FolderStats {
  return {
    folders: 1,
    files: 2,
    totalBytes,
    skippedLinks: 0,
    skippedUnreadable: 0,
    truncated: false,
    ...overrides,
  };
}

function createHarness(options?: { deferReady?: boolean }) {
  let uuidSeq = 0;
  vi.spyOn(crypto, 'randomUUID').mockImplementation(
    () => `00000000-0000-4000-8000-${String(++uuidSeq).padStart(12, '0')}`,
  );
  const localCalls = new Map<string, { path: string; d: Deferred<FolderStatsResult> }>();
  const remoteCalls = new Map<
    string,
    { connectionId: string; path: string; d: Deferred<FolderStatsResult> }
  >();
  let progressListener: ((_payload: FolderStatsProgress) => void) | null = null;
  let subscribeCount = 0;
  let unsubscribeCount = 0;
  const readyDeferred = options?.deferReady ? deferred<boolean>() : null;

  const cancelLocal = vi.fn<FolderSizeApi['cancelLocal']>(async () => ({ ok: true }));
  const cancelRemote = vi.fn<FolderSizeApi['cancelRemote']>(async () => ({ ok: true }));
  const countLocal = vi.fn<FolderSizeApi['countLocal']>((requestId, localPath) => {
    const d = deferred<FolderStatsResult>();
    localCalls.set(requestId, { path: localPath, d });
    return d.promise;
  });
  const countRemote = vi.fn<FolderSizeApi['countRemote']>((requestId, connectionId, remotePath) => {
    const d = deferred<FolderStatsResult>();
    remoteCalls.set(requestId, { connectionId, path: remotePath, d });
    return d.promise;
  });

  const api: FolderSizeApi = {
    countLocal,
    cancelLocal,
    countRemote,
    cancelRemote,
    onProgress: (cb) => {
      subscribeCount += 1;
      progressListener = cb;
      const stop = () => {
        unsubscribeCount += 1;
        if (progressListener === cb) progressListener = null;
      };
      return readyDeferred
        ? Object.assign(stop, { ready: readyDeferred.promise })
        : readyUnsubscribe(stop);
    },
  };

  const store = createFolderSizeStore(() => api);

  return {
    store,
    api,
    localCalls,
    remoteCalls,
    countLocal,
    countRemote,
    cancelLocal,
    cancelRemote,
    readyDeferred,
    get subscribeCount() {
      return subscribeCount;
    },
    get unsubscribeCount() {
      return unsubscribeCount;
    },
    emitProgress: (payload: FolderStatsProgress) => progressListener?.(payload),
  };
}

const LOCAL_META: FolderSizeSlotMeta = {
  kind: 'local',
  connectionId: null,
  path: 'C:\\work',
  disconnected: false,
  refreshedAt: 1,
};

const REMOTE_META: FolderSizeSlotMeta = {
  kind: 'remote',
  connectionId: 'conn-1',
  path: '/srv',
  disconnected: false,
  refreshedAt: 1,
};

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('folderSizeStore', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('bounds local concurrency to 4, streams live progress, and releases progress listener when idle', async () => {
    const h = createHarness();
    const names = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'];
    h.store.calculate('tab-1:a', LOCAL_META, names);

    await flushMicrotasks();
    expect(h.countLocal).toHaveBeenCalledTimes(4);
    expect(h.subscribeCount).toBe(1);
    expect(h.unsubscribeCount).toBe(0);
    expect(h.store.isAnyCounting('tab-1:a', ['f5'])).toBe(true);

    // Matching progress updates only the matching folder; unrelated request IDs are ignored.
    const [req1] = [...h.localCalls.keys()];
    h.emitProgress({
      requestId: 'unrelated-properties-id',
      folders: 9,
      files: 9,
      totalBytes: 9999,
      skippedLinks: 0,
      skippedUnreadable: 0,
    });
    h.emitProgress({
      requestId: req1!,
      folders: 1,
      files: 3,
      totalBytes: 2048,
      skippedLinks: 0,
      skippedUnreadable: 0,
    });
    expect(h.store.getSnapshot('tab-1:a').get('f1')).toEqual({
      status: 'counting',
      bytes: 2048,
      hasProgress: true,
    });

    // Finishing the first two jobs starts the queued 5th and 6th jobs.
    const initialIds = [...h.localCalls.keys()];
    h.localCalls.get(initialIds[0]!)!.d.resolve({ ok: true, stats: makeStats(4096) });
    h.localCalls.get(initialIds[1]!)!.d.resolve({ ok: true, stats: makeStats(8192) });
    await flushMicrotasks();
    expect(h.countLocal).toHaveBeenCalledTimes(6);

    // Resolve all remaining jobs and verify listener unsubscribes cleanly.
    for (const [id, call] of h.localCalls) {
      if (id !== initialIds[0] && id !== initialIds[1]) {
        call.d.resolve({ ok: true, stats: makeStats(1024) });
      }
    }
    await flushMicrotasks();
    expect(h.unsubscribeCount).toBe(1);
    expect(h.store.getSnapshot('tab-1:a').get('f1')).toEqual({
      status: 'done',
      stats: makeStats(4096),
    });
    expect(h.store.isAnyCounting('tab-1:a', names)).toBe(false);
  });

  test('bounds remote concurrency to 2 and cancels selectively without disturbing finished rows', async () => {
    const h = createHarness();
    h.store.calculate('tab-1:b', REMOTE_META, ['a', 'b', 'c']);
    await flushMicrotasks();
    expect(h.countRemote).toHaveBeenCalledTimes(2);

    const [reqA, reqB] = [...h.remoteCalls.keys()];
    h.remoteCalls.get(reqA!)!.d.resolve({ ok: true, stats: makeStats(500) });
    await flushMicrotasks();
    expect(h.countRemote).toHaveBeenCalledTimes(3);

    // Cancel only 'b'; 'a' stays done, 'b' is cleared and backend cancel is called, late results ignored.
    h.store.cancel('tab-1:b', ['b']);
    expect(h.cancelRemote).toHaveBeenCalledWith(reqB);
    expect(h.store.getSnapshot('tab-1:b').get('b')).toBeUndefined();
    expect(h.store.getSnapshot('tab-1:b').get('a')).toEqual({
      status: 'done',
      stats: makeStats(500),
    });

    h.emitProgress({
      requestId: reqB!,
      folders: 1,
      files: 1,
      totalBytes: 1234,
      skippedLinks: 0,
      skippedUnreadable: 0,
    });
    h.remoteCalls.get(reqB!)!.d.resolve({ ok: true, stats: makeStats(9999) });
    await flushMicrotasks();
    expect(h.store.getSnapshot('tab-1:b').get('b')).toBeUndefined();

    // Finish 'c'.
    const reqC = [...h.remoteCalls.keys()][2]!;
    h.remoteCalls.get(reqC)!.d.resolve({ ok: true, stats: makeStats(700) });
    await flushMicrotasks();
    expect(h.store.getSnapshot('tab-1:b').get('c')).toEqual({
      status: 'done',
      stats: makeStats(700),
    });
    expect(h.unsubscribeCount).toBe(1);
  });

  test('cancels queued jobs before ready resolves without invoking backend count', async () => {
    const h = createHarness({ deferReady: true });
    h.store.calculate('tab-1:a', LOCAL_META, ['slow']);
    h.store.cancel('tab-1:a', ['slow']);
    h.readyDeferred!.resolve(true);
    await flushMicrotasks();

    expect(h.countLocal).not.toHaveBeenCalled();
    expect(h.cancelLocal).not.toHaveBeenCalled();
    expect(h.store.getSnapshot('tab-1:a').size).toBe(0);
    expect(h.unsubscribeCount).toBe(1);
  });

  test('syncSlot invalidates and cancels on navigation, refresh, or disconnect; clearTab isolates tabs', async () => {
    const h = createHarness();
    h.store.calculate('tab-1:a', LOCAL_META, ['alpha']);
    h.store.calculate('tab-2:a', LOCAL_META, ['beta']);
    await flushMicrotasks();
    const [reqAlpha, reqBeta] = [...h.localCalls.keys()];

    // Refreshing tab-1:a cancels alpha and clears tab-1:a without touching tab-2:a.
    h.store.syncSlot('tab-1:a', { ...LOCAL_META, refreshedAt: 2 });
    expect(h.cancelLocal).toHaveBeenCalledWith(reqAlpha);
    expect(h.cancelLocal).not.toHaveBeenCalledWith(reqBeta);
    expect(h.store.getSnapshot('tab-1:a').size).toBe(0);
    expect(h.store.getSnapshot('tab-2:a').get('beta')?.status).toBe('counting');

    // Closing tab-2 cancels beta cleanly.
    h.store.clearTab('tab-2');
    expect(h.cancelLocal).toHaveBeenCalledWith(reqBeta);
    expect(h.store.getSnapshot('tab-2:a').size).toBe(0);

    // Resolve cancelled promises so finally runs and releases the progress subscription.
    h.localCalls.get(reqAlpha!)!.d.resolve({ ok: false, errorCode: 'cancelled' });
    h.localCalls.get(reqBeta!)!.d.resolve({ ok: false, errorCode: 'cancelled' });
    await flushMicrotasks();
    expect(h.unsubscribeCount).toBe(1);
  });

  test('recordResolved populates matching open panes from Properties and cancels duplicate active count', async () => {
    const h = createHarness();
    h.store.syncSlot('tab-1:a', LOCAL_META);
    h.store.syncSlot('tab-1:b', REMOTE_META);
    h.store.calculate('tab-1:a', LOCAL_META, ['Projects']);
    await flushMicrotasks();
    const [reqProjects] = [...h.localCalls.keys()];

    const stats = makeStats(65_536);
    h.store.recordResolved(
      { kind: 'local', name: 'Projects', path: 'C:\\work\\Projects', connectionId: null },
      stats,
    );

    expect(h.cancelLocal).toHaveBeenCalledWith(reqProjects);
    expect(h.store.getSnapshot('tab-1:a').get('Projects')).toEqual({ status: 'done', stats });
    expect(h.store.getSnapshot('tab-1:b').size).toBe(0);

    h.localCalls.get(reqProjects!)!.d.resolve({ ok: false, errorCode: 'cancelled' });
    await flushMicrotasks();
  });

  test('deduplicates identical batch errors, ignores cancelled errors, and recovers from rejected IPC calls', async () => {
    const h = createHarness();
    const onError = vi.fn();
    h.store.calculate(
      'tab-1:a',
      LOCAL_META,
      ['denied1', 'denied2', 'cancelled', 'throws'],
      onError,
    );
    await flushMicrotasks();

    const ids = [...h.localCalls.keys()];
    h.localCalls.get(ids[0]!)!.d.resolve({ ok: false, errorCode: 'permissionDenied' });
    h.localCalls.get(ids[1]!)!.d.resolve({ ok: false, errorCode: 'permissionDenied' });
    h.localCalls.get(ids[2]!)!.d.resolve({ ok: false, errorCode: 'cancelled' });
    h.localCalls.get(ids[3]!)!.d.reject(new Error('IPC boom'));
    await flushMicrotasks();

    const snap = h.store.getSnapshot('tab-1:a');
    expect(snap.get('denied1')?.status).toBe('error');
    expect(snap.get('denied2')?.status).toBe('error');
    expect(snap.get('cancelled')).toBeUndefined();
    expect(snap.get('throws')).toEqual({ status: 'error', message: 'IPC boom' });
    // Two identical permissionDenied errors report once; IPC boom reports separately.
    expect(onError).toHaveBeenCalledTimes(2);
    expect(h.unsubscribeCount).toBe(1);
  });

  test('clearTab with a mounted listener and in-flight job prunes the slot once cancelled and ignores future recordResolved', async () => {
    const h = createHarness();
    const unsub = h.store.subscribe('tab-9:a', vi.fn());
    h.store.syncSlot('tab-9:a', LOCAL_META);
    h.store.calculate('tab-9:a', LOCAL_META, ['Projects']);
    await flushMicrotasks();
    const [reqId] = [...h.localCalls.keys()];

    // Closing the tab synchronously before React unmounts cancels the job and clears slot metadata.
    h.store.clearTab('tab-9');
    expect(h.cancelLocal).toHaveBeenCalledWith(reqId);
    unsub();
    h.localCalls.get(reqId!)!.d.resolve({ ok: false, errorCode: 'cancelled' });
    await flushMicrotasks();

    // A later Properties resolution for the same path must not resurrect the closed tab's slot.
    h.store.recordResolved(
      { kind: 'local', name: 'Projects', path: 'C:\\work\\Projects', connectionId: null },
      makeStats(4096),
    );
    expect(h.store.getSnapshot('tab-9:a').size).toBe(0);
    expect(h.unsubscribeCount).toBe(1);
  });

  test('enforces global concurrency cap of 12 across multiple panes and pumps queued work when slots free', async () => {
    const h = createHarness();
    h.store.calculate('t1:a', LOCAL_META, ['a1', 'a2', 'a3', 'a4']);
    h.store.calculate('t2:a', LOCAL_META, ['b1', 'b2', 'b3', 'b4']);
    h.store.calculate('t3:a', LOCAL_META, ['c1', 'c2', 'c3', 'c4']);
    h.store.calculate('t4:a', LOCAL_META, ['d1', 'd2']);
    await flushMicrotasks();
    expect(h.countLocal).toHaveBeenCalledTimes(12);

    const firstId = [...h.localCalls.keys()][0]!;
    h.localCalls.get(firstId)!.d.resolve({ ok: true, stats: makeStats(100) });
    await flushMicrotasks();
    expect(h.countLocal).toHaveBeenCalledTimes(13);

    for (const [id, call] of h.localCalls) {
      if (id !== firstId) call.d.resolve({ ok: true, stats: makeStats(100) });
    }
    await flushMicrotasks();
    expect(h.countLocal).toHaveBeenCalledTimes(14);
    for (const call of h.localCalls.values()) {
      call.d.resolve({ ok: true, stats: makeStats(100) });
    }
    await flushMicrotasks();
    expect(h.unsubscribeCount).toBe(1);
  });
});
