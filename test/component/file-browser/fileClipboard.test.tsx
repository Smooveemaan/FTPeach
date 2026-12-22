import { act, renderHook } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { useAppDialogs } from '../../../src/app/useAppDialogs.ts';
import { useFileClipboard } from '../../../src/features/file-browser/useFileClipboard.ts';
import { setAsyncFailureSink } from '../../../src/shared/asyncFailure.ts';
import { makeTab } from '../../../src/features/file-browser/panes/paneModel.ts';
import { createTransferAttempts } from '../../../src/features/transfers/transferAttempts.ts';
import {
  getTransferRow,
  resetTransfersStoreForTests,
} from '../../../src/features/transfers/transferStore.ts';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('useAppDialogs callback lifecycle', () => {
  test('confirming or cancelling a dialog clears pendingCancel before the next prompt', () => {
    const { result } = renderHook(() => useAppDialogs());
    const firstConfirm = vi.fn();
    const firstCancel = vi.fn();
    const secondCancel = vi.fn();

    act(() => {
      result.current.requestConfirm('First?', firstConfirm, {
        title: 'First',
        confirmLabel: 'Confirm first',
        onCancel: firstCancel,
      });
    });
    act(() => {
      result.current.setConfirmState(null);
      result.current.confirmState?.onConfirm();
    });
    expect(firstConfirm).toHaveBeenCalledOnce();

    act(() => {
      result.current.requestConfirm('Second?', vi.fn(), {
        title: 'Second',
        confirmLabel: 'Confirm second',
        onCancel: secondCancel,
      });
    });
    expect(firstCancel).not.toHaveBeenCalled();

    // Replacing a still-open confirm prompt invokes its onCancel once.
    act(() => {
      result.current.requestConfirm('Third?', vi.fn(), {
        title: 'Third',
        confirmLabel: 'Confirm third',
      });
    });
    expect(secondCancel).toHaveBeenCalledOnce();
  });

  test('overlapping requestNameConflict resolves the previous prompt with skip', () => {
    const { result } = renderHook(() => useAppDialogs());
    const firstDecision = vi.fn();
    const secondDecision = vi.fn();

    act(() => {
      result.current.requestNameConflict('a.txt', 1, firstDecision, {
        remainingIncludesFolders: true,
      });
    });
    const firstId = result.current.nameConflict?.id;
    expect(result.current.nameConflict?.kind).toBe('file');
    expect(result.current.nameConflict?.remainingIncludesFolders).toBe(true);
    act(() => {
      result.current.requestNameConflict('docs', 0, secondDecision, { kind: 'folder' });
    });
    expect(firstDecision).toHaveBeenCalledExactlyOnceWith({ action: 'skip' });
    expect(result.current.nameConflict?.id).not.toBe(firstId);
    expect(result.current.nameConflict?.kind).toBe('folder');
    expect(result.current.nameConflict?.remainingIncludesFolders).toBe(false);

    act(() => {
      result.current.nameConflict?.onDecision({ action: 'overwrite' });
      result.current.setNameConflict(null);
    });
    expect(secondDecision).toHaveBeenCalledExactlyOnceWith({ action: 'overwrite' });

    // A later request does not re-trigger the already settled second prompt.
    act(() => {
      result.current.requestNameConflict('c.txt', 0, vi.fn());
    });
    expect(secondDecision).toHaveBeenCalledTimes(1);
  });
});

describe('transferAttempts cancelled settlement', () => {
  test('maps errorCode cancelled without cancelIntent to stopped without an error banner', () => {
    resetTransfersStoreForTests();
    const syncFailedErrors = vi.fn();
    const attempts = createTransferAttempts({
      t: (key: string) => key,
      cancelIntentRef: { current: {} },
      shownErrors: { current: new Map() },
      syncFailedErrors,
    });
    const id = attempts.startTransfer({
      name: 'folder',
      direction: 'up',
      protocol: 'sftp',
      connectionId: 's1',
      localFile: 'C:\\folder',
      remoteTarget: '/folder',
      total: 100,
    });
    const attemptId = attempts.beginAttempt(id);

    const cancelled = attempts.settleTransferResult(
      id,
      { ok: false, error: 'Cancelled', errorCode: 'cancelled' },
      attemptId,
      { kind: 'remote', connectionId: 's1', path: '/folder' },
    );

    expect(cancelled).toBe(true);
    expect(getTransferRow(id)?.status).toBe('stopped');
    expect(syncFailedErrors).not.toHaveBeenCalled();
    resetTransfersStoreForTests();
  });
});

describe('useFileClipboard endpoint identity and live sessions', () => {
  test('cutNames checks kind and connectionId, disconnected source cannot paste, and cross-tab paste refreshes sourceTabId', async () => {
    window.api = { dragOut: { onMotion: () => () => {} } } as unknown as Window['api'];
    const tab1 = makeTab('tab-1');
    tab1.panes.a.kind = 'remote';
    tab1.panes.a.status = 'connected';
    tab1.panes.a.connectionId = 'conn-1';
    tab1.panes.a.path = '/shared';
    tab1.panes.a.selected = new Set(['file.txt']);

    const tab2 = makeTab('tab-2');
    tab2.panes.a.kind = 'remote';
    tab2.panes.a.status = 'connected';
    tab2.panes.a.connectionId = 'conn-2';
    tab2.panes.a.path = '/shared';
    tab2.panes.b.kind = 'local';
    tab2.panes.b.path = 'C:\\dest';

    const localSamePath = makeTab('tab-local').panes.a;
    localSamePath.kind = 'local';
    localSamePath.path = '/shared';

    const refreshPaneIfAt = vi.fn().mockResolvedValue(undefined);
    const copyEntries = vi.fn().mockImplementation(async (options) => {
      await options.refreshSource();
      await options.refreshTarget();
      return { ok: true, sourceRetained: false };
    });
    const canCopyBetween = vi.fn().mockReturnValue(true);

    const { result, rerender } = renderHook(
      ({ tabs, activeTabId }: { tabs: (typeof tab1)[]; activeTabId: string }) => {
        const active = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0]!;
        return useFileClipboard({
          browser: {
            tabs,
            activeTabId,
            panes: active.panes,
            canCopyBetween,
            refreshPaneIfAt,
          },
          transfers: { copyEntries },
        });
      },
      { initialProps: { tabs: [tab1, tab2], activeTabId: 'tab-1' } },
    );

    act(() => result.current.cutToClipboard('a', tab1.panes.a));
    expect(result.current.cutNames(tab1.panes.a)).toEqual(new Set(['file.txt']));
    expect(result.current.cutNames(tab2.panes.a)).toBeUndefined();
    expect(result.current.cutNames(localSamePath)).toBeUndefined();

    // Switch to tab-2 while conn-1 is still live and paste (copy) into tab-2's local pane.
    rerender({ tabs: [tab1, tab2], activeTabId: 'tab-2' });
    expect(result.current.canPaste(tab2.panes.b)).toBe(true);
    await act(async () => {
      result.current.pasteClipboard('b', tab2.panes.b, { move: false });
      await Promise.resolve();
    });
    expect(refreshPaneIfAt).toHaveBeenCalledWith('a', '/shared', 'tab-1');
    expect(refreshPaneIfAt).toHaveBeenCalledWith('b', 'C:\\dest', 'tab-2');

    // Disconnect conn-1: frozen snapshot must not allow paste.
    const disconnectedTab1 = {
      ...tab1,
      panes: {
        ...tab1.panes,
        a: { ...tab1.panes.a, status: 'idle' as const, connectionId: null },
      },
    };
    rerender({ tabs: [disconnectedTab1, tab2], activeTabId: 'tab-2' });
    expect(result.current.canPaste(tab2.panes.b)).toBe(false);
    copyEntries.mockClear();
    act(() => result.current.pasteClipboard('b', tab2.panes.b, { move: false }));
    expect(copyEntries).not.toHaveBeenCalled();
  });

  test('completing a cut paste does not clear a newer clipboard entry', async () => {
    window.api = { dragOut: { onMotion: () => () => {} } } as unknown as Window['api'];
    const tab = makeTab('tab-1');
    tab.panes.a.kind = 'local';
    tab.panes.a.path = 'C:\\src';
    tab.panes.a.selected = new Set(['first.txt']);
    tab.panes.b.kind = 'local';
    tab.panes.b.path = 'C:\\dst';

    let finishMove!: (_result: { ok: boolean; sourceRetained: boolean }) => void;
    const copyEntries = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          finishMove = resolve;
        }),
    );

    const { result } = renderHook(() =>
      useFileClipboard({
        browser: {
          tabs: [tab],
          activeTabId: 'tab-1',
          panes: tab.panes,
          canCopyBetween: () => true,
          refreshPaneIfAt: vi.fn().mockResolvedValue(undefined),
        },
        transfers: { copyEntries },
      }),
    );

    act(() => result.current.cutToClipboard('a', tab.panes.a));
    act(() => result.current.pasteClipboard('b', tab.panes.b));

    const nextPane = { ...tab.panes.a, selected: new Set(['second.txt']) };
    act(() => result.current.cutToClipboard('a', nextPane));

    await act(async () => {
      finishMove({ ok: true, sourceRetained: false });
      await Promise.resolve();
    });

    expect(result.current.cutNames(nextPane)).toEqual(new Set(['second.txt']));
  });

  test('a rejected paste reaches the async failure sink and preserves a cut clipboard entry', async () => {
    window.api = { dragOut: { onMotion: () => () => {} } } as unknown as Window['api'];
    const failures: unknown[] = [];
    const release = setAsyncFailureSink((error) => failures.push(error));
    try {
      const tab = makeTab('tab-1');
      tab.panes.a.kind = 'local';
      tab.panes.a.path = 'C:\\src';
      tab.panes.a.selected = new Set(['file.txt']);
      tab.panes.b.kind = 'local';
      tab.panes.b.path = 'C:\\dst';

      const failure = new Error('Destination listing failed');
      const copyEntries = vi.fn().mockRejectedValue(failure);
      const { result } = renderHook(() =>
        useFileClipboard({
          browser: {
            tabs: [tab],
            activeTabId: 'tab-1',
            panes: tab.panes,
            canCopyBetween: () => true,
            refreshPaneIfAt: vi.fn().mockResolvedValue(undefined),
          },
          transfers: { copyEntries },
        }),
      );

      act(() => result.current.cutToClipboard('a', tab.panes.a));
      await act(async () => {
        result.current.pasteClipboard('b', tab.panes.b);
        await Promise.resolve();
      });

      expect(failures).toEqual([failure]);
      expect(result.current.cutNames(tab.panes.a)).toEqual(new Set(['file.txt']));
    } finally {
      release();
    }
  });

  test('Linux directory watcher avoids watch([]) races, skips unchanged pane refresh, and debounces bursts', async () => {
    vi.useFakeTimers();
    const originalUserAgent = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (X11; Linux x86_64)',
      configurable: true,
    });
    let onChanged: ((_path: string) => void) | null = null;
    const watchDirectories = vi.fn().mockResolvedValue({ ok: true });
    const stopListener = Object.assign(vi.fn(), { ready: Promise.resolve(true) });
    window.api = {
      dragOut: { onMotion: () => () => {} },
      fsLocal: {
        onDirectoryChanged: (cb: (_path: string) => void) => {
          onChanged = cb;
          return stopListener;
        },
        watchDirectories,
      },
    } as unknown as Window['api'];

    try {
      const refreshPaneIfAt = vi.fn().mockResolvedValue(undefined);
      const tab = makeTab('tab-1');
      tab.panes.a.kind = 'local';
      tab.panes.a.path = '/dir1';
      tab.panes.b.kind = 'local';
      tab.panes.b.path = '/keep';

      const { rerender, unmount } = renderHook(
        ({ pathA }: { pathA: string }) => {
          const panes = {
            a: { ...tab.panes.a, path: pathA },
            b: tab.panes.b,
          };
          return useFileClipboard({
            browser: {
              tabs: [{ ...tab, panes }],
              activeTabId: 'tab-1',
              panes,
              canCopyBetween: () => true,
              refreshPaneIfAt,
            },
            transfers: { copyEntries: vi.fn() },
          });
        },
        { initialProps: { pathA: '/dir1' } },
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(watchDirectories).toHaveBeenLastCalledWith(['/dir1', '/keep']);
      refreshPaneIfAt.mockClear();
      watchDirectories.mockClear();

      // Navigating pane A must not send an intermediate watch([]) or refresh unchanged pane B.
      rerender({ pathA: '/dir2' });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(watchDirectories).toHaveBeenCalledTimes(1);
      expect(watchDirectories).toHaveBeenCalledWith(['/dir2', '/keep']);
      expect(refreshPaneIfAt).toHaveBeenCalledWith('a', '/dir2');
      expect(refreshPaneIfAt).not.toHaveBeenCalledWith('b', '/keep');

      // Burst of 5 fs:directoryChanged events collapses into 1 debounced refresh.
      refreshPaneIfAt.mockClear();
      act(() => {
        for (let i = 0; i < 5; i += 1) onChanged?.('/dir2');
      });
      expect(refreshPaneIfAt).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(refreshPaneIfAt).toHaveBeenCalledTimes(1);
      expect(refreshPaneIfAt).toHaveBeenCalledWith('a', '/dir2');

      unmount();
      expect(watchDirectories).toHaveBeenLastCalledWith([]);
    } finally {
      Object.defineProperty(navigator, 'userAgent', {
        value: originalUserAgent,
        configurable: true,
      });
      vi.useRealTimers();
    }
  });
});
