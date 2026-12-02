import { act, renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { useQuitWhenIdle } from '../../../src/app/quit/useQuitWhenIdle.ts';
import {
  getTransferSummarySnapshot,
  resetTransfersStoreForTests,
  setTransfersStore,
} from '../../../src/features/transfers/transferStore.ts';
import type { TransferRow } from '../../../src/features/transfers/transferStore.ts';
import { setAsyncFailureSink } from '../../../src/shared/asyncFailure.ts';

vi.mock('../../../src/platform/api/index.ts', () => ({ api: {} }));

function setup(
  hasActiveTransfers: boolean,
  overrides: {
    quit?: (_preserveEdits: boolean) => Promise<unknown>;
    installUpdate?: () => Promise<unknown>;
  } = {},
) {
  const quit = vi.fn(overrides.quit ?? (async () => ({ ok: true })));
  const installUpdate = vi.fn(overrides.installUpdate ?? (async () => ({ ok: true })));
  const view = renderHook(
    ({ active }: { active: boolean }) =>
      useQuitWhenIdle({ hasActiveTransfers: active, quit, installUpdate }),
    { initialProps: { active: hasActiveTransfers } },
  );
  return {
    ...view,
    quit,
    installUpdate,
    setActive: (active: boolean) => view.rerender({ active }),
  };
}

test('a quit with nothing running goes straight through', () => {
  const view = setup(false);
  act(() => view.result.current.request());
  expect(view.quit).toHaveBeenCalledOnce();
  expect(view.result.current.promptOpen).toBe(false);
});

test('unsynced edits require explicit recovery consent even without transfers', () => {
  const view = setup(false);
  act(() => view.result.current.request(2));
  expect(view.result.current.promptOpen).toBe(true);
  expect(view.result.current.unsyncedEdits).toBe(2);
  expect(view.quit).not.toHaveBeenCalled();
  act(() => view.result.current.dismiss());
  expect(view.quit).not.toHaveBeenCalled();
  act(() => view.result.current.request(2));
  act(() => view.result.current.quitNow());
  expect(view.quit).toHaveBeenCalledExactlyOnceWith(true);
});

test('finishing transfers does not silently dismiss the unsynced edits warning', () => {
  const view = setup(true);
  act(() => view.result.current.request(1));
  view.setActive(false);
  expect(view.result.current.promptOpen).toBe(true);
  expect(view.quit).not.toHaveBeenCalled();
});

test('waiting for transfers still asks about edits before exiting', () => {
  const view = setup(true);
  act(() => view.result.current.request(1));
  act(() => view.result.current.quitWhenIdle());
  view.setActive(false);
  expect(view.result.current.pending).toBe(false);
  expect(view.result.current.promptOpen).toBe(true);
  expect(view.quit).not.toHaveBeenCalled();
});

test('backend recheck can report a new edit after the transfers finished', () => {
  const view = setup(true);
  act(() => view.result.current.request());
  act(() => view.result.current.quitWhenIdle());
  view.setActive(false);
  expect(view.quit).toHaveBeenCalledExactlyOnceWith(false);
  act(() => view.result.current.request(1));
  expect(view.result.current.promptOpen).toBe(true);
  act(() => view.result.current.quitNow());
  expect(view.quit).toHaveBeenLastCalledWith(true);
});

test('a quit with transfers running asks first', () => {
  const view = setup(true);
  act(() => view.result.current.request());
  expect(view.result.current.promptOpen).toBe(true);
  expect(view.quit).not.toHaveBeenCalled();

  act(() => view.result.current.dismiss());
  expect(view.result.current.promptOpen).toBe(false);
  view.setActive(false);
  expect(view.quit).not.toHaveBeenCalled();
});

test('quit now closes the question and quits once', () => {
  const view = setup(true);
  act(() => view.result.current.request());
  act(() => view.result.current.quitNow());
  act(() => view.result.current.quitNow());
  expect(view.result.current.promptOpen).toBe(false);
  expect(view.quit).toHaveBeenCalledOnce();
});

test('quitting when idle waits for the transfers, including ones started meanwhile', () => {
  const view = setup(true);
  act(() => view.result.current.request());
  act(() => view.result.current.quitWhenIdle());
  expect(view.result.current.pending).toBe(true);
  expect(view.result.current.promptOpen).toBe(false);
  expect(view.quit).not.toHaveBeenCalled();

  // A transfer started while waiting keeps the queue active.
  view.setActive(true);
  expect(view.quit).not.toHaveBeenCalled();
  view.setActive(false);
  expect(view.quit).toHaveBeenCalledOnce();
});

test('paused and failed transfers do not hold the quit up', () => {
  const row = (id: string, status: TransferRow['status']): TransferRow => ({
    id,
    status,
    direction: 'down',
    protocol: 'sftp',
    name: id,
    connectionId: 'c',
    remoteFile: `/${id}`,
    localTarget: `C:\\${id}`,
    bytes: 1,
    total: 2,
    startedAt: 0,
  });
  const rows = { paused: row('paused', 'paused'), failed: row('failed', 'error') };
  const view = setup(true);
  act(() => view.result.current.request());
  act(() => view.result.current.quitWhenIdle());
  resetTransfersStoreForTests();
  setTransfersStore(rows);
  view.setActive(getTransferSummarySnapshot().hasActiveTransfers);
  resetTransfersStoreForTests();
  expect(view.quit).toHaveBeenCalledOnce();
});

test('cancelling stops waiting', () => {
  const view = setup(true);
  act(() => view.result.current.request());
  act(() => view.result.current.quitWhenIdle());
  act(() => view.result.current.cancel());
  expect(view.result.current.pending).toBe(false);
  view.setActive(false);
  expect(view.quit).not.toHaveBeenCalled();
});

test('a question left open quits once the transfers are gone', () => {
  const view = setup(true);
  act(() => view.result.current.request());
  view.setActive(false);
  expect(view.result.current.promptOpen).toBe(false);
  expect(view.quit).toHaveBeenCalledOnce();
});

test('installUpdate runs immediately when idle and asks first while transfers or edits are active', () => {
  const idleView = setup(false);
  act(() => idleView.result.current.requestInstallUpdate());
  expect(idleView.installUpdate).toHaveBeenCalledOnce();
  expect(idleView.quit).not.toHaveBeenCalled();
  expect(idleView.result.current.promptOpen).toBe(false);

  const busyView = setup(true);
  act(() => busyView.result.current.requestInstallUpdate());
  expect(busyView.result.current.promptOpen).toBe(true);
  expect(busyView.installUpdate).not.toHaveBeenCalled();
  act(() => busyView.result.current.quitNow());
  expect(busyView.installUpdate).toHaveBeenCalledOnce();
  expect(busyView.quit).not.toHaveBeenCalled();

  const editsView = setup(false);
  act(() => editsView.result.current.requestInstallUpdate(1));
  expect(editsView.result.current.promptOpen).toBe(true);
  expect(editsView.installUpdate).not.toHaveBeenCalled();
  act(() => editsView.result.current.dismiss());
  expect(editsView.installUpdate).not.toHaveBeenCalled();
  act(() => editsView.result.current.request());
  expect(editsView.quit).toHaveBeenCalledOnce();
});

test('installUpdate can wait until active transfers finish or be cancelled', () => {
  const waitView = setup(true);
  act(() => waitView.result.current.requestInstallUpdate());
  act(() => waitView.result.current.quitWhenIdle());
  expect(waitView.result.current.pending).toBe(true);
  expect(waitView.installUpdate).not.toHaveBeenCalled();
  waitView.setActive(false);
  expect(waitView.installUpdate).toHaveBeenCalledOnce();
  expect(waitView.quit).not.toHaveBeenCalled();

  const cancelView = setup(true);
  act(() => cancelView.result.current.requestInstallUpdate());
  act(() => cancelView.result.current.quitWhenIdle());
  act(() => cancelView.result.current.cancel());
  cancelView.setActive(false);
  expect(cancelView.installUpdate).not.toHaveBeenCalled();
});

test('a failed installUpdate outcome reports the error and allows retrying', async () => {
  const failures: unknown[] = [];
  const dispose = setAsyncFailureSink((error) => failures.push(error));
  try {
    let calls = 0;
    const view = setup(false, {
      installUpdate: async () => {
        calls += 1;
        return calls === 1
          ? { ok: false, error: 'Updater busy', errorCode: 'UPDATER_BUSY' }
          : { ok: true };
      },
    });
    act(() => view.result.current.requestInstallUpdate());
    await act(async () => {
      await Promise.resolve();
    });
    expect(failures).toEqual([{ code: 'UPDATER_BUSY', message: 'Updater busy' }]);

    act(() => view.result.current.requestInstallUpdate());
    expect(view.installUpdate).toHaveBeenCalledTimes(2);
  } finally {
    dispose();
  }
});

test('a quit request overrides an open installUpdate prompt', () => {
  const view = setup(true);
  act(() => view.result.current.requestInstallUpdate());
  expect(view.result.current.promptOpen).toBe(true);
  act(() => view.result.current.request());
  expect(view.result.current.promptOpen).toBe(true);
  act(() => view.result.current.quitNow());
  expect(view.quit).toHaveBeenCalledOnce();
  expect(view.installUpdate).not.toHaveBeenCalled();
});
