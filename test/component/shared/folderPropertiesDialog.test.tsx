import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import i18n from '../../../src/i18n/index.ts';
import FolderPropertiesDialog, {
  type FolderStatsApi,
} from '../../../src/components/FolderPropertiesDialog.tsx';
import {
  readyUnsubscribe,
  type FolderStatsProgress,
  type FolderStatsResult,
} from '../../../src/platform/ipcContracts.ts';
import type { FolderPropertiesTarget } from '../../../src/shared/paneContracts.ts';

function deferred<T>() {
  let resolve!: (_value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createHarness(options?: { deferReady?: boolean }) {
  let progressListener: ((_payload: FolderStatsProgress) => void) | null = null;
  const readyDeferred = options?.deferReady ? deferred<boolean>() : null;
  const localDeferred = deferred<FolderStatsResult>();
  const remoteDeferred = deferred<FolderStatsResult>();
  const countLocal = vi.fn<FolderStatsApi['countLocal']>(() => localDeferred.promise);
  const cancelLocal = vi.fn<FolderStatsApi['cancelLocal']>(async () => ({ ok: true }));
  const countRemote = vi.fn<FolderStatsApi['countRemote']>(() => remoteDeferred.promise);
  const cancelRemote = vi.fn<FolderStatsApi['cancelRemote']>(async () => ({ ok: true }));
  const unsubscribeSpy = vi.fn();

  const statsApi: FolderStatsApi = {
    countLocal,
    cancelLocal,
    countRemote,
    cancelRemote,
    onProgress: (cb) => {
      progressListener = cb;
      const stop = () => {
        unsubscribeSpy();
        if (progressListener === cb) progressListener = null;
      };
      return readyDeferred
        ? Object.assign(stop, { ready: readyDeferred.promise })
        : readyUnsubscribe(stop);
    },
  };

  return {
    statsApi,
    countLocal,
    cancelLocal,
    countRemote,
    cancelRemote,
    unsubscribeSpy,
    readyDeferred,
    localDeferred,
    remoteDeferred,
    emitProgress: (payload: FolderStatsProgress) => progressListener?.(payload),
  };
}

afterEach(async () => {
  cleanup();
  if (i18n.language !== 'en') await i18n.changeLanguage('en');
});

describe('FolderPropertiesDialog', () => {
  test('streams live local progress, finishes with exact bytes, and swaps Cancel to Close', async () => {
    const h = createHarness();
    const onClose = vi.fn();
    const onStatsResolved = vi.fn();
    const target: FolderPropertiesTarget = {
      kind: 'local',
      name: 'Projects',
      path: 'C:\\Users\\developer\\Projects',
      connectionId: null,
      modifiedAt: '2026-09-01T10:00:00Z',
    };

    render(
      <FolderPropertiesDialog
        target={target}
        formatDate={() => '2026-09-01 10:00'}
        statsApi={h.statsApi}
        onStatsResolved={onStatsResolved}
        onClose={onClose}
      />,
    );

    await waitFor(() => expect(h.countLocal).toHaveBeenCalledOnce());
    const cancelBtn = document.querySelector<HTMLButtonElement>(
      '[data-action="folder-properties-cancel"]',
    )!;
    expect(document.activeElement).toBe(cancelBtn);
    const requestId = h.countLocal.mock.calls[0]![0];
    expect(h.countLocal).toHaveBeenCalledWith(requestId, 'C:\\Users\\developer\\Projects');
    expect(h.countRemote).not.toHaveBeenCalled();

    // Live progress for another requestId is ignored; matching requestId updates counts live.
    h.emitProgress({
      requestId: 'other-request',
      folders: 99,
      files: 99,
      totalBytes: 99_999,
      skippedLinks: 0,
      skippedUnreadable: 0,
    });
    h.emitProgress({
      requestId,
      folders: 2,
      files: 5,
      totalBytes: 2048,
      skippedLinks: 0,
      skippedUnreadable: 0,
    });

    await waitFor(() => {
      expect(screen.getByText('2 folders, 5 files')).toBeTruthy();
      expect(screen.getByText('Counting…')).toBeTruthy();
    });

    h.localDeferred.resolve({
      ok: true,
      stats: {
        folders: 4,
        files: 12,
        totalBytes: 1_572_864,
        skippedLinks: 0,
        skippedUnreadable: 0,
        truncated: false,
      },
    });

    await waitFor(() => {
      expect(screen.getByText('4 folders, 12 files')).toBeTruthy();
      expect(screen.queryByText('Counting…')).toBeNull();
    });
    expect(document.querySelector('[data-field="total-size"]')?.textContent).toContain('1.5 MB');
    expect(document.querySelector('[data-field="total-size"]')?.textContent).toContain(
      '1,572,864 B',
    );
    expect(screen.getByText('2026-09-01 10:00')).toBeTruthy();
    expect(onStatsResolved).toHaveBeenCalledExactlyOnceWith(target, {
      folders: 4,
      files: 12,
      totalBytes: 1_572_864,
      skippedLinks: 0,
      skippedUnreadable: 0,
      truncated: false,
    });

    const closeBtn = document.querySelector<HTMLButtonElement>(
      '[data-action="folder-properties-close"]',
    )!;
    // Focus stays on the footer action when Cancel transitions into Close.
    expect(document.activeElement).toBe(closeBtn);
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledOnce();
    // Finished counts must not fire a redundant cancel when closing.
    expect(h.cancelLocal).not.toHaveBeenCalled();
  });

  test('counts remote folders via session API and surfaces skipped links, unreadable items and depth truncation', async () => {
    const h = createHarness();
    const target: FolderPropertiesTarget = {
      kind: 'remote',
      name: 'public_html',
      path: '/var/www/public_html',
      connectionId: 'conn-sftp-1',
      permissions: 'drwxr-xr-x',
    };

    render(
      <FolderPropertiesDialog
        target={target}
        formatDate={() => ''}
        statsApi={h.statsApi}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(h.countRemote).toHaveBeenCalledOnce());
    const requestId = h.countRemote.mock.calls[0]![0];
    expect(h.countRemote).toHaveBeenCalledWith(requestId, 'conn-sftp-1', '/var/www/public_html');
    const permsBdi = screen.getByText('drwxr-xr-x');
    expect(permsBdi.tagName).toBe('BDI');
    expect(permsBdi.getAttribute('dir')).toBe('ltr');
    // Definition list keeps valid HTML structure (div groups containing only dt and dd children).
    const dlGroups = Array.from(document.querySelector('dl.folder-props-grid')!.children);
    expect(dlGroups.length).toBe(2);
    expect(
      dlGroups.every(
        (group) =>
          group.tagName === 'DIV' &&
          Array.from(group.children).every((el) => el.tagName === 'DT' || el.tagName === 'DD'),
      ),
    ).toBe(true);

    h.remoteDeferred.resolve({
      ok: true,
      stats: {
        folders: 1,
        files: 1,
        totalBytes: 512,
        skippedLinks: 2,
        skippedUnreadable: 1,
        truncated: true,
      },
    });

    await waitFor(() => {
      expect(screen.getByText('1 folder, 1 file')).toBeTruthy();
      expect(screen.getByText('2 symbolic links were not followed.')).toBeTruthy();
      expect(screen.getByText('1 item could not be read.')).toBeTruthy();
      expect(
        screen.getByText('Maximum folder depth was reached. Totals may be incomplete.'),
      ).toBeTruthy();
    });
  });

  test('Cancel stops counting, keeps partial totals visible, and ignores late progress', async () => {
    const h = createHarness();
    const target: FolderPropertiesTarget = {
      kind: 'remote',
      name: 'backups',
      path: '/backups',
      connectionId: 'conn-ftp-1',
    };

    render(
      <FolderPropertiesDialog
        target={target}
        formatDate={() => ''}
        statsApi={h.statsApi}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(h.countRemote).toHaveBeenCalledOnce());
    const requestId = h.countRemote.mock.calls[0]![0];

    h.emitProgress({
      requestId,
      folders: 3,
      files: 10,
      totalBytes: 4096,
      skippedLinks: 0,
      skippedUnreadable: 0,
    });
    await waitFor(() => expect(screen.getByText('3 folders, 10 files')).toBeTruthy());

    const cancelBtn = document.querySelector<HTMLButtonElement>(
      '[data-action="folder-properties-cancel"]',
    )!;
    fireEvent.click(cancelBtn);

    expect(h.cancelRemote).toHaveBeenCalledExactlyOnceWith(requestId);
    expect(screen.getByText('Counting was cancelled. Totals shown are incomplete.')).toBeTruthy();
    expect(document.querySelector('[data-action="folder-properties-close"]')).toBeTruthy();

    // Late progress and final settlement after user cancellation must not overwrite frozen partial counts.
    h.emitProgress({
      requestId,
      folders: 99,
      files: 99,
      totalBytes: 99_999,
      skippedLinks: 0,
      skippedUnreadable: 0,
    });
    h.remoteDeferred.resolve({
      ok: true,
      stats: {
        folders: 50,
        files: 200,
        totalBytes: 50_000,
        skippedLinks: 0,
        skippedUnreadable: 0,
        truncated: false,
      },
    });
    await Promise.resolve();
    expect(screen.getByText('3 folders, 10 files')).toBeTruthy();
    expect(screen.getByText('Counting was cancelled. Totals shown are incomplete.')).toBeTruthy();
  });

  test('waits for progress listener readiness and skips cancel IPC if unmounted before start', async () => {
    const h = createHarness({ deferReady: true });
    const { unmount } = render(
      <FolderPropertiesDialog
        target={{ kind: 'local', name: 'Docs', path: 'C:\\Docs', connectionId: null }}
        formatDate={() => ''}
        statsApi={h.statsApi}
        onClose={vi.fn()}
      />,
    );

    await Promise.resolve();
    expect(h.countLocal).not.toHaveBeenCalled();

    unmount();
    h.readyDeferred!.resolve(true);
    await Promise.resolve();
    expect(h.countLocal).not.toHaveBeenCalled();
    expect(h.cancelLocal).not.toHaveBeenCalled();
  });

  test('Escape closes the dialog and cancels an in-flight count', async () => {
    const h = createHarness();
    const target: FolderPropertiesTarget = {
      kind: 'local',
      name: 'Large',
      path: 'C:\\Large',
      connectionId: null,
    };
    const onClose = vi.fn();

    const { unmount } = render(
      <FolderPropertiesDialog
        target={target}
        formatDate={() => ''}
        statsApi={h.statsApi}
        onClose={() => {
          onClose();
          unmount();
        }}
      />,
    );

    await waitFor(() => expect(h.countLocal).toHaveBeenCalledOnce());
    const requestId = h.countLocal.mock.calls[0]![0];

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
    expect(h.unsubscribeSpy).toHaveBeenCalledOnce();
    expect(h.cancelLocal).toHaveBeenCalledExactlyOnceWith(requestId);
  });

  test('root errors hide misleading zeros while mid-walk failures keep partial counts with an alert', async () => {
    const h1 = createHarness();
    const { unmount } = render(
      <FolderPropertiesDialog
        target={{ kind: 'local', name: 'link', path: 'C:\\link', connectionId: null }}
        formatDate={() => ''}
        statsApi={h1.statsApi}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(h1.countLocal).toHaveBeenCalledOnce());
    h1.localDeferred.resolve({ ok: false, errorCode: 'linkNotFollowed', error: 'link' });

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain("Links aren't followed");
    });
    expect(document.querySelector('[data-field="contains"]')?.textContent).toBe('—');
    expect(document.querySelector('[data-field="total-size"]')?.textContent).toBe('—');
    unmount();

    const h2 = createHarness();
    render(
      <FolderPropertiesDialog
        target={{ kind: 'remote', name: 'www', path: '/www', connectionId: 'c1' }}
        formatDate={() => ''}
        statsApi={h2.statsApi}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(h2.countRemote).toHaveBeenCalledOnce());
    const req2 = h2.countRemote.mock.calls[0]![0];
    h2.emitProgress({
      requestId: req2,
      folders: 1,
      files: 4,
      totalBytes: 500,
      skippedLinks: 0,
      skippedUnreadable: 0,
    });
    h2.remoteDeferred.resolve({ ok: false, errorCode: 'connectionLost', error: 'dropped' });

    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(screen.getByText('1 folder, 4 files')).toBeTruthy();
    });
  });

  test('fails immediately without IPC when remote target has no connectionId', async () => {
    const h = createHarness();
    render(
      <FolderPropertiesDialog
        target={{ kind: 'remote', name: 'www', path: '/www', connectionId: null }}
        formatDate={() => ''}
        statsApi={h.statsApi}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(h.countRemote).not.toHaveBeenCalled();
  });
});
