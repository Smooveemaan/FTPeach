import { readyUnsubscribe } from '../../../src/platform/ipcContracts.ts';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useTrayBridge } from '../../../src/app/tray/useTrayBridge.ts';
import type { TrayBridgeOptions } from '../../../src/app/tray/useTrayBridge.ts';
import {
  resetTransfersStoreForTests,
  setTransfersStore,
} from '../../../src/features/transfers/transferStore.ts';
import type { TransferRow } from '../../../src/features/transfers/transferStore.ts';
import type { TrayAction, TrayModel } from '../../../src/platform/api/tray.ts';
import type { Translate } from '../../../src/shared/translate.ts';

vi.mock('../../../src/platform/api/index.ts', () => ({ api: {} }));

const t = ((key: string, options?: Record<string, unknown>) =>
  options ? `${key}${JSON.stringify(options)}` : key) as unknown as Translate;

const idle = {
  hasActiveTransfers: false,
  activeTransfersCount: 0,
  hasPausableTransfers: false,
  canResumeAllTransfers: false,
  hasPausedTransfers: false,
  hasRetryableTransfers: false,
};

function setup() {
  let onAction: ((_action: TrayAction) => void) | undefined;
  const trayApi = {
    setModel: vi.fn(async (_model: TrayModel) => ({ ok: true })),
    onAction: vi.fn((callback: (_action: TrayAction) => void) => {
      onAction = callback;
      return readyUnsubscribe(() => {
        onAction = undefined;
      });
    }),
  };
  const pauseAllTransfers = vi.fn();
  const resumeAllTransfers = vi.fn();
  const updateTransfers = vi.fn();
  const updateInterface = vi.fn();
  const persist = vi.fn();
  const connectSavedSite = vi.fn();
  const sites = [
    { id: 'prod', name: 'Production' },
    { id: 'stage', name: 'Staging' },
  ];
  const quit = {
    pending: false,
    promptOpen: false,
    request: vi.fn(),
    requestInstallUpdate: vi.fn(),
    cancel: vi.fn(),
  };
  const baseProps: TrayBridgeOptions = {
    t,
    transfers: idle,
    pauseAllTransfers,
    resumeAllTransfers,
    quit,
    settings: {
      transferSpeedLimitKBps: 0,
      preventSleepDuringTransfers: true,
      notifyOnTransferComplete: true,
    },
    updateTransfers,
    updateInterface,
    recentSites: sites,
    connectableSites: sites,
    connectSavedSite,
    freeConnectTargetPaneId: 'a',
    updateVersion: null,
    trayApi,
    persist,
  };
  const view = renderHook((props: TrayBridgeOptions) => useTrayBridge(props), {
    initialProps: baseProps,
  });
  return {
    ...view,
    baseProps,
    trayApi,
    pauseAllTransfers,
    resumeAllTransfers,
    quit,
    updateTransfers,
    updateInterface,
    persist,
    connectSavedSite,
    sites,
    lastModel: () => trayApi.setModel.mock.calls.at(-1)?.[0],
    fire: (action: TrayAction) => act(() => onAction?.(action)),
  };
}

function running(bytes: number): TransferRow {
  return {
    id: 'upload',
    name: 'file.bin',
    direction: 'up',
    protocol: 'sftp',
    status: 'progress',
    bytes,
    total: 1000,
    startedAt: 0,
    connectionId: 'c1',
    localFile: 'C:\\file.bin',
    remoteTarget: '/file.bin',
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetTransfersStoreForTests();
});

afterEach(() => {
  resetTransfersStoreForTests();
  vi.useRealTimers();
});

test('the model goes out on mount, once', async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  expect(view.trayApi.setModel).toHaveBeenCalledTimes(1);
});

test('a changed summary is sent at once, an unchanged render is not sent again', async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  const calls = view.trayApi.setModel.mock.calls.length;
  view.rerender({ ...view.baseProps });
  expect(view.trayApi.setModel).toHaveBeenCalledTimes(calls);

  act(() => setTransfersStore({ upload: running(100) }));
  view.rerender({
    ...view.baseProps,
    transfers: {
      ...idle,
      hasActiveTransfers: true,
      activeTransfersCount: 1,
      hasPausableTransfers: true,
    },
  });
  expect(view.trayApi.setModel).toHaveBeenCalledTimes(calls + 1);
  expect(view.lastModel()?.status).toBe('tray.transferringProgress{"count":1,"percent":10}');
  expect(view.lastModel()?.appState).toBe('transferring');
  expect(view.lastModel()?.progressPercent).toBe(10);
  expect(view.lastModel()?.transfers).toEqual({
    active: 1,
    paused: 0,
    canPauseAll: true,
    canResumeAll: false,
  });
});

test('an open batch holds transferring across micro-gaps without bouncing through idle', async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });

  // File 1 running inside an open batch.
  act(() => setTransfersStore({ upload: running(500) }));
  view.rerender({
    ...view.baseProps,
    transfers: {
      ...idle,
      hasActiveTransfers: true,
      activeTransfersCount: 1,
      hasPausableTransfers: true,
    },
  });
  expect(view.lastModel()?.appState).toBe('transferring');

  // File 1 finishes while the batch is still admitting file 2: activeTransfersCount
  // drops to 0, but hasActiveTransfers stays true so the taskbar never flashes idle.
  act(() => setTransfersStore({ upload: { ...running(1000), status: 'done' } }));
  view.rerender({
    ...view.baseProps,
    transfers: {
      ...idle,
      hasActiveTransfers: true,
      activeTransfersCount: 0,
    },
  });
  expect(view.lastModel()?.appState).toBe('transferring');

  // File 2 starts, then finishes and the batch closes -> single transition to idle.
  act(() => setTransfersStore({ upload: running(200) }));
  view.rerender({
    ...view.baseProps,
    transfers: {
      ...idle,
      hasActiveTransfers: true,
      activeTransfersCount: 1,
      hasPausableTransfers: true,
    },
  });
  expect(view.lastModel()?.appState).toBe('transferring');

  act(() => setTransfersStore({ upload: { ...running(1000), status: 'done' } }));
  view.rerender({ ...view.baseProps, transfers: idle });
  expect(view.lastModel()?.appState).toBe('idle');

  const states = view.trayApi.setModel.mock.calls.map(([model]) => model.appState);
  expect(states).toEqual(['idle', 'transferring', 'transferring', 'transferring', 'idle']);
});

test('appState transitions send immediately and deduplicate repeated states', async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  const pausedTransfers = { ...idle, hasPausedTransfers: true, canResumeAllTransfers: true };
  view.rerender({ ...view.baseProps, transfers: pausedTransfers });
  expect(view.lastModel()?.appState).toBe('paused');
  const callsAfterPause = view.trayApi.setModel.mock.calls.length;

  view.rerender({ ...view.baseProps, transfers: { ...pausedTransfers } });
  expect(view.trayApi.setModel).toHaveBeenCalledTimes(callsAfterPause);

  view.rerender({
    ...view.baseProps,
    transfers: { ...pausedTransfers, hasRetryableTransfers: true },
  });
  expect(view.trayApi.setModel).toHaveBeenCalledTimes(callsAfterPause + 1);
  expect(view.lastModel()?.appState).toBe('error');
});

test('paused transfers keep their progress percentage for the taskbar without a tray status line', async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  act(() => setTransfersStore({ upload: { ...running(420), status: 'paused' } }));
  view.rerender({
    ...view.baseProps,
    transfers: { ...idle, hasPausedTransfers: true, canResumeAllTransfers: true },
  });
  expect(view.lastModel()?.appState).toBe('paused');
  expect(view.lastModel()?.progressPercent).toBe(42);
  expect(view.lastModel()?.status).toBe('');
});

test('progress alone reaches the tray at most once a second', async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  act(() => setTransfersStore({ upload: running(100) }));
  view.rerender({
    ...view.baseProps,
    transfers: {
      ...idle,
      hasActiveTransfers: true,
      activeTransfersCount: 1,
      hasPausableTransfers: true,
    },
  });
  const calls = view.trayApi.setModel.mock.calls.length;

  act(() => setTransfersStore({ upload: running(200) }));
  act(() => setTransfersStore({ upload: running(300) }));
  expect(view.trayApi.setModel).toHaveBeenCalledTimes(calls);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(view.trayApi.setModel).toHaveBeenCalledTimes(calls + 1);
  expect(view.lastModel()?.status).toBe('tray.transferringProgress{"count":1,"percent":30}');
  expect(view.lastModel()?.progressPercent).toBe(30);
});

test('the status line gains the speed once it is measured and shows 0 when progress stops', async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  act(() => setTransfersStore({ upload: running(100) }));
  view.rerender({
    ...view.baseProps,
    transfers: {
      ...idle,
      hasActiveTransfers: true,
      activeTransfersCount: 1,
      hasPausableTransfers: true,
    },
  });
  act(() => setTransfersStore({ upload: running(300) }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  act(() => setTransfersStore({ upload: running(500) }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(view.lastModel()?.status).toBe(
    'tray.transferringProgress{"count":1,"percent":50} · common.perSecond{"value":"200 common.units.byte"}',
  );

  // Nothing arrives any more, yet the tray looks again on its own.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(view.lastModel()?.status).toBe(
    'tray.transferringProgress{"count":1,"percent":50} · common.perSecond{"value":"0 common.units.byte"}',
  );
});

test('tray actions call the same functions as the window', async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  view.fire({ kind: 'pauseAll' });
  expect(view.pauseAllTransfers).toHaveBeenCalledOnce();
  view.fire({ kind: 'resumeAll' });
  expect(view.resumeAllTransfers).toHaveBeenCalledOnce();
});

test('quit requests and cancellations reach the quit model, and its state reaches the tray', async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  view.fire({ kind: 'quitRequested' });
  expect(view.quit.request).toHaveBeenCalledOnce();
  view.fire({ kind: 'cancelQuit' });
  expect(view.quit.cancel).toHaveBeenCalledOnce();

  const calls = view.trayApi.setModel.mock.calls.length;
  view.rerender({ ...view.baseProps, quit: { ...view.quit, promptOpen: true } });
  expect(view.trayApi.setModel).toHaveBeenCalledTimes(calls + 1);
  expect(view.lastModel()?.quitPromptOpen).toBe(true);
  view.rerender({ ...view.baseProps, quit: { ...view.quit, pending: true } });
  expect(view.lastModel()?.quitPending).toBe(true);
  expect(view.lastModel()?.quitPromptOpen).toBe(false);
});

test('downloaded updates reach the tray model and installUpdate routes through quit confirmation', async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  expect(view.lastModel()?.updateVersion).toBeNull();
  const calls = view.trayApi.setModel.mock.calls.length;

  view.rerender({ ...view.baseProps, updateVersion: '0.8.0' });
  expect(view.trayApi.setModel).toHaveBeenCalledTimes(calls + 1);
  expect(view.lastModel()?.updateVersion).toBe('0.8.0');
  expect(view.lastModel()?.labels.installUpdate).toBe('tray.installUpdate{"version":"0.8.0"}');

  view.fire({ kind: 'installUpdate', unsyncedEdits: 2 });
  expect(view.quit.requestInstallUpdate).toHaveBeenCalledExactlyOnceWith(2);
});

test('unmounting stops listening for tray actions', () => {
  const view = setup();
  view.unmount();
  view.fire({ kind: 'pauseAll' });
  expect(view.pauseAllTransfers).not.toHaveBeenCalled();
});

test('settings changed from the tray update the state and the store together', async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  view.fire({ kind: 'setSpeedLimit', kbps: 5120 });
  expect(view.updateTransfers).toHaveBeenLastCalledWith({ transferSpeedLimitKBps: 5120 });
  expect(view.persist).toHaveBeenLastCalledWith({ transferSpeedLimitKBps: 5120 });
  view.fire({ kind: 'setPreventSleep', enabled: false });
  expect(view.persist).toHaveBeenLastCalledWith({ preventSleepDuringTransfers: false });
  view.fire({ kind: 'setNotifyOnComplete', enabled: false });
  expect(view.updateTransfers).toHaveBeenLastCalledWith({ notifyOnTransferComplete: false });

  const calls = view.trayApi.setModel.mock.calls.length;
  view.rerender({
    ...view.baseProps,
    settings: { ...view.baseProps.settings, transferSpeedLimitKBps: 5120 },
  });
  expect(view.trayApi.setModel).toHaveBeenCalledTimes(calls + 1);
  expect(view.lastModel()?.speedLimitKBps).toBe(5120);
});

test('connect opens a site that still exists in the free pane and ignores a deleted one', async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  expect(view.lastModel()?.recentSites).toEqual([
    { id: 'prod', label: 'Production' },
    { id: 'stage', label: 'Staging' },
  ]);
  view.fire({ kind: 'connect', siteId: 'stage' });
  expect(view.connectSavedSite).toHaveBeenCalledWith(view.sites[1], 'a');

  view.rerender({ ...view.baseProps, freeConnectTargetPaneId: null });
  view.fire({ kind: 'connect', siteId: 'prod' });
  expect(view.connectSavedSite).toHaveBeenLastCalledWith(view.sites[0], undefined);

  view.fire({ kind: 'connect', siteId: 'deleted' });
  expect(view.connectSavedSite).toHaveBeenCalledTimes(2);
});

test('hideMenuBarIcon updates interface state and persists showMenuBarIcon: false', async () => {
  const view = setup();
  await act(async () => {
    await Promise.resolve();
  });
  view.fire({ kind: 'hideMenuBarIcon' });
  expect(view.updateInterface).toHaveBeenCalledWith({ showMenuBarIcon: false });
  expect(view.persist).toHaveBeenCalledWith({ showMenuBarIcon: false });
});
