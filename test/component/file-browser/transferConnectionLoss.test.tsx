import { readyUnsubscribe } from '../../../src/platform/ipcContracts.ts';
import { renderHook } from '@testing-library/react';
import type { SetStateAction } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
vi.mock('../../../src/platform/api/index.ts', () => ({
  api: { transfer: { onProgress: vi.fn() } },
}));
import { api } from '../../../src/platform/api/index.ts';
import type { TransferProgress } from '../../../src/platform/ipcContracts.ts';
import type { TabState } from '../../../src/features/file-browser/panes/paneModel.ts';
import { makeTab } from '../../../src/features/file-browser/panes/paneModel.ts';
import { useTransferConnectionLoss } from '../../../src/features/file-browser/panes/usePaneRuntimeEffects.ts';
import type { TransferStatus } from '../../../src/features/transfers/transferStore.ts';
import {
  canRetryTransfer,
  getTransferRow,
  resetTransfersStoreForTests,
  setTransfersStore,
} from '../../../src/features/transfers/transferStore.ts';

afterEach(() => {
  resetTransfersStoreForTests();
});

/** Lets a transfer in `status` report its connection lost, and returns the tabs it left. */
function loseConnection(
  status: TransferStatus,
  options: { browseUnavailable?: boolean; otherActive?: boolean } = {},
): TabState[] {
  let progress: ((_payload: TransferProgress) => void) | undefined;
  vi.spyOn(api.transfer, 'onProgress').mockImplementation((callback) => {
    progress = callback;
    return readyUnsubscribe(() => {});
  });
  setTransfersStore({
    upload: {
      id: 'upload',
      name: 'text.txt',
      status,
      bytes: 0,
      startedAt: 0,
      direction: 'up',
      protocol: 'ftp',
      connectionId: 'session',
      localFile: 'C:\\text.txt',
      remoteTarget: '/text.txt',
    },
    ...(options.otherActive
      ? {
          other: {
            id: 'other',
            name: 'other.txt',
            status: 'progress',
            bytes: 10,
            startedAt: 0,
            direction: 'up',
            protocol: 'ftp',
            connectionId: 'session',
            localFile: 'C:\\other.txt',
            remoteTarget: '/other.txt',
          },
        }
      : {}),
  });
  const tab = makeTab('tab');
  tab.panes.b.kind = 'remote';
  tab.panes.b.connectionId = 'session';
  tab.panes.b.status = 'connected';
  tab.panes.b.browseUnavailable = options.browseUnavailable;
  let tabs: TabState[] = [tab];
  const setTabs = (update: SetStateAction<TabState[]>) => {
    tabs = typeof update === 'function' ? update(tabs) : update;
  };
  renderHook(() => useTransferConnectionLoss(setTabs, 'The connection was lost.'));

  expect(progress).toBeDefined();
  // What an FTP transfer reports as its pool lets the connection go.
  progress?.({
    id: 'upload',
    connectionId: 'session',
    status: 'error',
    errorCode: 'connectionLost',
    error: 'Connection closed',
  });
  return tabs;
}

test('a single transfer failure does not mark a connected pane lost or disable Retry', () => {
  const tabs = loseConnection('progress');
  expect(tabs[0]?.panes.b.status).toBe('connected');
  expect(canRetryTransfer(getTransferRow('upload')!)).toBe(true);
});

test.each([
  ['progress', true],
  ['cancelling', false],
  ['stopped', false],
  ['paused', false],
] as const satisfies ReadonlyArray<readonly [TransferStatus, boolean]>)(
  'when browsing is already unavailable and no other transfers run, a %s transfer loss marks the pane: %s',
  (status, marked) => {
    expect(loseConnection(status, { browseUnavailable: true })[0]?.panes.b.status).toBe(
      marked ? 'error' : 'connected',
    );
  },
);

test('when browsing is unavailable but another transfer is still running, the pane stays connected', () => {
  const tabs = loseConnection('progress', { browseUnavailable: true, otherActive: true });
  expect(tabs[0]?.panes.b.status).toBe('connected');
  expect(tabs[0]?.panes.b.browseUnavailable).toBe(true);
});

test('when browsing is unavailable and the last active transfer finishes normally, the pane leaves the transfers-continue state', () => {
  vi.spyOn(api.transfer, 'onProgress').mockImplementation(() => readyUnsubscribe(() => {}));
  setTransfersStore({
    upload: {
      id: 'upload',
      name: 'text.txt',
      status: 'progress',
      bytes: 50,
      startedAt: 0,
      direction: 'up',
      protocol: 'ftp',
      connectionId: 'session',
      localFile: 'C:\\text.txt',
      remoteTarget: '/text.txt',
    },
  });
  const tab = makeTab('tab');
  tab.panes.b.kind = 'remote';
  tab.panes.b.connectionId = 'session';
  tab.panes.b.status = 'connected';
  tab.panes.b.browseUnavailable = true;
  let tabs: TabState[] = [tab];
  const setTabs = (update: SetStateAction<TabState[]>) => {
    tabs = typeof update === 'function' ? update(tabs) : update;
  };
  renderHook(() => useTransferConnectionLoss(setTabs, 'The connection was lost.'));

  setTransfersStore((prev) => ({
    ...prev,
    upload: { ...prev.upload!, status: 'done', bytes: 100 },
  }));

  expect(tabs[0]?.panes.b.status).toBe('error');
  expect(tabs[0]?.panes.b.browseUnavailable).toBe(false);
});

test('a pane settling after a timeout keeps the timeout message instead of replacing it with connection reset', () => {
  let progress: ((_payload: TransferProgress) => void) | undefined;
  vi.spyOn(api.transfer, 'onProgress').mockImplementation((callback) => {
    progress = callback;
    return readyUnsubscribe(() => {});
  });
  setTransfersStore({
    upload: {
      id: 'upload',
      name: 'a.txt',
      status: 'progress',
      bytes: 10,
      startedAt: 0,
      direction: 'up',
      protocol: 'ftp',
      connectionId: 'session',
      localFile: 'C:\\a.txt',
      remoteTarget: '/a.txt',
    },
  });
  const tab = makeTab('tab');
  tab.panes.b.kind = 'remote';
  tab.panes.b.connectionId = 'session';
  tab.panes.b.status = 'connected';
  tab.panes.b.browseUnavailable = true;
  tab.panes.b.browseLostMessage = undefined;
  let tabs: TabState[] = [tab];
  const setTabs = (update: SetStateAction<TabState[]>) => {
    tabs = typeof update === 'function' ? update(tabs) : update;
  };
  renderHook(() =>
    useTransferConnectionLoss(
      setTabs,
      'The connection to the server was unexpectedly closed.',
      'The server stopped responding.',
    ),
  );

  // Case 1: last transfer fails with timedOut -> timeout message preserved.
  progress?.({
    id: 'upload',
    connectionId: 'session',
    status: 'error',
    errorCode: 'timedOut',
    error: 'stalled',
  });
  expect(tabs[0]?.panes.b.status).toBe('error');
  expect(tabs[0]?.panes.b.errorMessage).toBe('The server stopped responding.');

  // Case 2: browse originally timed out and last transfer finishes normally -> browse timeout preserved.
  tabs = [
    {
      ...tab,
      panes: {
        ...tab.panes,
        b: {
          ...tab.panes.b,
          status: 'connected',
          browseUnavailable: true,
          browseLostMessage: 'The server stopped responding.',
        },
      },
    },
  ];
  setTransfersStore((prev) => ({
    ...prev,
    upload: { ...prev.upload!, status: 'done', bytes: 100 },
  }));
  expect(tabs[0]?.panes.b.status).toBe('error');
  expect(tabs[0]?.panes.b.errorMessage).toBe('The server stopped responding.');
});

test('a server reply about the data channel does not read as a lost connection', async () => {
  const { isConnectionLoss } =
    await import('../../../src/features/file-browser/panes/paneModel.ts');
  expect(
    isConnectionLoss(
      'FTP: Invalid response: [425] 425 Unable to identify the local data socket: Address already in use',
    ),
  ).toBe(false);
  expect(isConnectionLoss('Connection reset by peer (os error 10054)')).toBe(true);
});

test('a listing and a transfer read a lost connection the same way', async () => {
  const { isLostConnection } =
    await import('../../../src/features/file-browser/panes/paneModel.ts');
  // A paused FTP server times out; WebDAV, with nothing held open, is refused.
  expect(isLostConnection('timedOut', 'FTP MLSD command timed out')).toBe(true);
  expect(isLostConnection('connectionRefused', 'The server refused the connection')).toBe(true);
  expect(isLostConnection('internal', 'Connection reset by peer (os error 10054)')).toBe(true);
  expect(isLostConnection('cancelled', 'operation timed out')).toBe(false);
  expect(isLostConnection('permissionDenied', 'Permission denied')).toBe(false);
});
