import assert from 'node:assert/strict';
import test from 'node:test';

import { buildApplicationWorkspaceModel } from '../../../src/app/applicationWorkspaceModel.ts';

function buildModel() {
  const noop = () => undefined;
  return {
    model: buildApplicationWorkspaceModel({
      effectivePaneOrientation: 'horizontal',
      showLocalPane: true,
      showRemotePane: true,
      panesRef: { current: null },
      splitRatio: 0.5,
      resizing: false,
      startResize: noop,
      resetSplitRatio: noop,
      renderPane: () => null,
      dragMove: {
        startDrag: noop,
        cancelDrag: noop,
        ghostRef: { current: null },
        dragInfo: null,
        dropMenu: null,
        closeDropMenu: noop,
      },
      transferLogLayout: {
        windowNarrow: false,
        showTransferQueue: true,
        logEnabled: true,
        resizingSection: null,
        startSectionResize: () => noop,
        resetSectionHeight: () => noop,
        transferLogRef: { current: null },
        transferQueueHeight: 160,
        logPanelHeight: 120,
        transferManuallyResized: false,
        logManuallyResized: false,
        transferLogSplitRatio: 0.5,
        resizingTransferLog: false,
        startTransferLogResize: noop,
        resetTransferLogSplitRatio: noop,
      },
      transfer: {
        empty: true,
        onRetry: noop,
        onPause: noop,
        onStop: noop,
        onClearCompleted: noop,
        connectionLabels: new Map(),
        columnWidths: {},
        onColumnWidthsChange: noop,
        columnOrder: [],
        onColumnOrderChange: noop,
      },
      log: {
        activeConnectionIds: new Set(['remote']),
        connectionLabels: new Map([['remote', 'Server']]),
        showTimestamps: true,
        formatTime: { time: String, clock: String, dateTime: String },
      },
      status: {
        status: 'connected',
        syncBrowsing: false,
        connectionVisualState: 'connected',
        activeTransfersCount: 0,
        hasPausedTransfers: false,
      },
    } as Parameters<typeof buildApplicationWorkspaceModel>[0]),
  };
}

test('workspace model derives status bar and section emptiness from domain state', () => {
  const { model } = buildModel();

  assert.equal(model.transferLogSection.transfersEmpty, true);
  assert.equal(model.transferLogSection.log.showTimestamps, true);
  assert.deepEqual(model.statusBar, {
    status: 'connected',
    syncBrowsing: false,
    connectionVisualState: 'connected',
    activeTransfersCount: 0,
    hasPausedTransfers: false,
  });
});
