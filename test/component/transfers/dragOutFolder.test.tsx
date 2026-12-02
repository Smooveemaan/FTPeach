import { readyUnsubscribe } from '../../../src/platform/ipcContracts.ts';
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
vi.mock('../../../src/platform/api/index.ts', () => ({
  api: {
    transfer: {
      onDragOutStarted: vi.fn(),
      onDragOutBatch: vi.fn(),
      onProgress: vi.fn(),
    },
  },
}));
import { api } from '../../../src/platform/api/index.ts';
import type {
  DragOutBatch,
  DragOutTransferStarted,
  TransferProgress,
} from '../../../src/platform/ipcContracts.ts';
import { useTransferProgressAdapter } from '../../../src/features/transfers/useTransferProgressAdapter.ts';
import type { TransferStatus } from '../../../src/features/transfers/transferStore.ts';
import {
  getTransfersSnapshot,
  hasOpenTransferBatches,
  resetTransfersStoreForTests,
  updateTransferRow,
} from '../../../src/features/transfers/transferStore.ts';

afterEach(() => {
  vi.restoreAllMocks();
  resetTransfersStoreForTests();
});

test('an empty dragged folder appears and completes without any file content events', () => {
  let started!: (_payload: DragOutTransferStarted) => void;
  let progress!: (_payload: TransferProgress) => void;
  vi.spyOn(api.transfer, 'onDragOutStarted').mockImplementation((callback) => {
    started = callback;
    return readyUnsubscribe(() => {});
  });
  vi.spyOn(api.transfer, 'onDragOutBatch').mockImplementation(() => readyUnsubscribe(() => {}));
  vi.spyOn(api.transfer, 'onProgress').mockImplementation((callback) => {
    progress = callback;
    return readyUnsubscribe(() => {});
  });
  renderHook(() => useTransferProgressAdapter({ current: {} }));
  const payload: DragOutTransferStarted = {
    id: 'empty-folder',
    connectionId: 'session',
    protocol: 'sftp',
    name: 'Empty',
    remoteFile: '/parent/Empty',
    isDirectory: true,
  };
  act(() => started(payload));
  expect(getTransfersSnapshot()['empty-folder']).toMatchObject({
    direction: 'down',
    dragOut: true,
    isDirectory: true,
    status: 'progress',
    name: 'Empty',
  });
  act(() => progress({ id: payload.id, connectionId: 'session', status: 'done', bytes: 0 }));
  expect(getTransfersSnapshot()['empty-folder']?.status).toBe('done');
});

test('drag-out keeps localTarget, ignores live ticks while cancelling, and lets done beat a late cancel intent', () => {
  let started!: (_payload: DragOutTransferStarted) => void;
  let progress!: (_payload: TransferProgress) => void;
  vi.spyOn(api.transfer, 'onDragOutStarted').mockImplementation((callback) => {
    started = callback;
    return readyUnsubscribe(() => {});
  });
  vi.spyOn(api.transfer, 'onDragOutBatch').mockImplementation(() => readyUnsubscribe(() => {}));
  vi.spyOn(api.transfer, 'onProgress').mockImplementation((callback) => {
    progress = callback;
    return readyUnsubscribe(() => {});
  });
  const cancelIntentRef: { current: Record<string, TransferStatus> } = { current: {} };
  renderHook(() => useTransferProgressAdapter(cancelIntentRef));

  act(() =>
    started({
      id: 'mac-file',
      connectionId: 'session',
      protocol: 'sftp',
      name: 'photo.jpg',
      remoteFile: '/remote/photo.jpg',
      localTarget: '/Users/me/Desktop/photo.jpg',
      total: 1000,
    }),
  );
  expect(getTransfersSnapshot()['mac-file']).toMatchObject({
    dragOut: true,
    localTarget: '/Users/me/Desktop/photo.jpg',
    status: 'progress',
  });

  // Simulate user clicking Pause: row enters cancelling before backend responds.
  cancelIntentRef.current['mac-file'] = 'paused';
  act(() => updateTransferRow('mac-file', (row) => ({ ...row, status: 'cancelling' })));

  // A straggling progress tick must not settle the row prematurely.
  act(() => progress({ id: 'mac-file', connectionId: 'session', status: 'progress', bytes: 600 }));
  expect(getTransfersSnapshot()['mac-file']?.status).toBe('cancelling');
  expect(cancelIntentRef.current['mac-file']).toBe('paused');

  // If the transfer actually finished before cancel reached it, done wins and clears intent.
  act(() => progress({ id: 'mac-file', connectionId: 'session', status: 'done', bytes: 1000 }));
  expect(getTransfersSnapshot()['mac-file']?.status).toBe('done');
  expect(getTransfersSnapshot()['mac-file']?.bytes).toBe(1000);
  expect(cancelIntentRef.current['mac-file']).toBeUndefined();
});

test('drag-out batch events hold an open transfer batch idempotently and release on unmount', () => {
  let batch!: (_payload: DragOutBatch) => void;
  vi.spyOn(api.transfer, 'onDragOutStarted').mockImplementation(() => readyUnsubscribe(() => {}));
  vi.spyOn(api.transfer, 'onDragOutBatch').mockImplementation((callback) => {
    batch = callback;
    return readyUnsubscribe(() => {});
  });
  vi.spyOn(api.transfer, 'onProgress').mockImplementation(() => readyUnsubscribe(() => {}));

  const { unmount } = renderHook(() => useTransferProgressAdapter({ current: {} }));
  expect(hasOpenTransferBatches()).toBe(false);

  act(() => {
    batch({ id: 'session-1', open: true });
    // Duplicate open for the same id must not leak an extra open batch.
    batch({ id: 'session-1', open: true });
  });
  expect(hasOpenTransferBatches()).toBe(true);

  act(() => {
    batch({ id: 'session-1', open: false });
    batch({ id: 'session-1', open: false });
  });
  expect(hasOpenTransferBatches()).toBe(false);

  // Unmounting while a batch is still open must release it cleanly.
  act(() => batch({ id: 'session-2', open: true }));
  expect(hasOpenTransferBatches()).toBe(true);
  unmount();
  expect(hasOpenTransferBatches()).toBe(false);
});
