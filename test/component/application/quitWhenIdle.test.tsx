import { act, render, renderHook, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import '../../../src/i18n/index.ts';
import QuitDialog from '../../../src/app/quit/QuitDialog.tsx';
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
    hasPausedTransfers?: boolean;
    pausedTransfersCount?: number;
    quit?: (_preserveEdits: boolean) => Promise<unknown>;
    installUpdate?: (_preserveEdits: boolean) => Promise<unknown>;
  } = {},
) {
  const quit = vi.fn(overrides.quit ?? (async () => ({ ok: true })));
  const installUpdate = vi.fn(overrides.installUpdate ?? (async () => ({ ok: true })));
  const initialPausedCount =
    overrides.pausedTransfersCount ?? (overrides.hasPausedTransfers ? 1 : 0);
  const view = renderHook(
    ({ active, pausedCount }: { active: boolean; pausedCount: number }) =>
      useQuitWhenIdle({
        hasActiveTransfers: active,
        hasPausedTransfers: pausedCount > 0,
        pausedTransfersCount: pausedCount,
        quit,
        installUpdate,
      }),
    { initialProps: { active: hasActiveTransfers, pausedCount: initialPausedCount } },
  );
  return {
    ...view,
    quit,
    installUpdate,
    setActive: (active: boolean) => view.rerender({ active, pausedCount: initialPausedCount }),
    setTransfers: (active: boolean, paused: boolean | number) =>
      view.rerender({ active, pausedCount: typeof paused === 'number' ? paused : paused ? 1 : 0 }),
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

test('paused transfers prompt on quit and stay open until confirmed, while quitWhenIdle stops them after active transfers finish', () => {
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
  resetTransfersStoreForTests();
  try {
    setTransfersStore(rows);
    const summary = getTransferSummarySnapshot();
    expect(summary.hasActiveTransfers).toBe(false);
    expect(summary.hasPausedTransfers).toBe(true);
    expect(summary.pausedTransfersCount).toBe(1);

    // Paused-only queue prompts instead of silently exiting (both quit and installUpdate).
    const pausedOnly = setup(false, { hasPausedTransfers: true });
    act(() => pausedOnly.result.current.request());
    expect(pausedOnly.result.current.promptOpen).toBe(true);
    expect(pausedOnly.quit).not.toHaveBeenCalled();
    act(() => pausedOnly.result.current.quitNow());
    expect(pausedOnly.quit).toHaveBeenCalledExactlyOnceWith(false);

    const pausedUpdate = setup(false, { hasPausedTransfers: true });
    act(() => pausedUpdate.result.current.requestInstallUpdate());
    expect(pausedUpdate.result.current.promptOpen).toBe(true);
    expect(pausedUpdate.installUpdate).not.toHaveBeenCalled();

    // Active + paused: leaving the prompt open when active finishes still waits for consent on paused rows.
    const mixedPrompt = setup(true, { hasPausedTransfers: true });
    act(() => mixedPrompt.result.current.request());
    mixedPrompt.setTransfers(false, true);
    expect(mixedPrompt.result.current.promptOpen).toBe(true);
    expect(mixedPrompt.quit).not.toHaveBeenCalled();

    // Active + paused: choosing quitWhenIdle exits as soon as active transfers finish.
    const mixedWait = setup(true, { hasPausedTransfers: true });
    act(() => mixedWait.result.current.request());
    act(() => mixedWait.result.current.quitWhenIdle());
    mixedWait.setTransfers(summary.hasActiveTransfers, summary.hasPausedTransfers);
    expect(mixedWait.quit).toHaveBeenCalledOnce();
  } finally {
    resetTransfersStoreForTests();
  }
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

test('installUpdate forwards preserveEdits after consent for unsynced edits', () => {
  const view = setup(false);
  act(() => view.result.current.requestInstallUpdate(2));
  expect(view.result.current.promptOpen).toBe(true);
  expect(view.installUpdate).not.toHaveBeenCalled();
  act(() => view.result.current.quitNow());
  expect(view.installUpdate).toHaveBeenCalledExactlyOnceWith(true);
});

test('QuitDialog lists paused transfers and keeps initial focus on Cancel whenever paused rows or edits exist', () => {
  const handlers = { onQuitNow: vi.fn(), onQuitWhenIdle: vi.fn(), onCancel: vi.fn() };

  // Paused only: no wait button, safe focus on Cancel.
  const pausedOnly = render(<QuitDialog count={0} pausedCount={2} {...handlers} />);
  expect(screen.queryByRole('button', { name: 'Quit when transfers finish' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByText(/2 transfers are paused/i)).toBeTruthy();
  pausedOnly.unmount();

  // Active + paused: wait button shown, warning mentions stopping paused transfers, safe focus on Cancel.
  const mixed = render(<QuitDialog count={1} pausedCount={2} {...handlers} />);
  expect(screen.getByRole('button', { name: 'Quit when transfers finish' })).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByText(/quitting after active transfers finish will stop them/i)).toBeTruthy();
  mixed.unmount();

  // Active only: wait button is lossless and gets initial focus.
  const activeOnly = render(<QuitDialog count={2} pausedCount={0} {...handlers} />);
  expect(document.activeElement).toBe(
    screen.getByRole('button', { name: 'Quit when transfers finish' }),
  );
  // If active transfers are paused while the dialog stays open, focus recovers to Cancel.
  activeOnly.rerender(<QuitDialog count={0} pausedCount={2} {...handlers} />);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
  activeOnly.unmount();
});

test('pausing an active transfer while waiting to quit re-opens the prompt instead of exiting silently', () => {
  const view = setup(true, { pausedTransfersCount: 0 });
  act(() => view.result.current.request());
  act(() => view.result.current.quitWhenIdle());
  expect(view.result.current.pending).toBe(true);

  // User pauses the running transfer instead of letting it finish.
  view.setTransfers(false, 1);
  expect(view.quit).not.toHaveBeenCalled();
  expect(view.result.current.pending).toBe(false);
  expect(view.result.current.promptOpen).toBe(true);
});

test('repeated installUpdate clicks while in flight do not overlap, and pending unsynced edits are preserved', () => {
  const inFlight = setup(false, { installUpdate: () => new Promise(() => {}) });
  act(() => inFlight.result.current.requestInstallUpdate());
  act(() => inFlight.result.current.requestInstallUpdate());
  expect(inFlight.installUpdate).toHaveBeenCalledTimes(1);

  const pendingEdits = setup(true);
  act(() => pendingEdits.result.current.request(2));
  act(() => pendingEdits.result.current.quitWhenIdle());
  act(() => pendingEdits.result.current.requestInstallUpdate());
  expect(pendingEdits.result.current.promptOpen).toBe(true);
  expect(pendingEdits.result.current.unsyncedEdits).toBe(2);
});
