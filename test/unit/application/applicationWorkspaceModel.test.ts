import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildApplicationWorkspaceModel,
  paneCounts,
} from '../../../src/app/applicationWorkspaceModel.ts';
import { makePane } from '../../../src/features/file-browser/panes/paneModel.ts';
import type { PaneState } from '../../../src/features/file-browser/panes/paneModel.ts';

function buildModel(
  panes: { a: PaneState; b: PaneState },
  options: { showHiddenFiles?: boolean } = {},
) {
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
        formatTime: { time: String, dateTime: String },
      },
      panes,
      showHiddenFiles: options.showHiddenFiles ?? false,
      status: {
        status: 'connected',
        paneOrientation: 'horizontal',
        syncBrowsing: false,
        connectionVisualState: 'connected',
        hasActiveTransfers: false,
        activeTransfersCount: 0,
        hasPausedTransfers: false,
      },
    } as Parameters<typeof buildApplicationWorkspaceModel>[0]),
  };
}

test('workspace model derives status counters and section emptiness from domain state', () => {
  const left = makePane('a', 'local');
  left.entries = [
    { name: 'one.txt', isDirectory: false },
    { name: 'two.txt', isDirectory: false },
  ];
  left.selected = new Set(['one.txt']);

  const right = makePane('b', 'remote');
  right.entries = [{ name: 'docs', isDirectory: true }];

  const { model } = buildModel({ a: left, b: right });

  assert.equal(model.transferLogSection.transfersEmpty, true);
  assert.equal(model.transferLogSection.log.showTimestamps, true);
  assert.deepEqual(model.statusBar, {
    status: 'connected',
    paneOrientation: 'horizontal',
    syncBrowsing: false,
    connectionVisualState: 'connected',
    hasActiveTransfers: false,
    activeTransfersCount: 0,
    hasPausedTransfers: false,
    leftCount: 2,
    rightCount: 1,
    leftSelectedCount: 1,
    rightSelectedCount: 0,
  });
});

test('workspace model excludes hidden and filtered-out entries from pane counts', () => {
  const left = makePane('a', 'local');
  left.entries = [
    { name: 'Applications', isDirectory: true, isHidden: false },
    { name: 'Users', isDirectory: true, isHidden: false },
    { name: 'private', isDirectory: true, isHidden: true },
    { name: '.vol', isDirectory: true, isHidden: true },
    { name: '.DS_Store', isDirectory: false },
  ];
  left.selected = new Set(['Users', 'private', '.DS_Store']);

  const right = makePane('b', 'remote');
  right.entries = [
    { name: 'index.html', isDirectory: false },
    { name: '.htaccess', isDirectory: false },
  ];
  right.selected = new Set(['.htaccess']);

  const hiddenOff = buildModel({ a: left, b: right }, { showHiddenFiles: false }).model.statusBar;
  assert.equal(hiddenOff.leftCount, 2);
  assert.equal(hiddenOff.leftSelectedCount, 1);
  assert.equal(hiddenOff.rightCount, 1);
  assert.equal(hiddenOff.rightSelectedCount, 0);

  const hiddenOn = buildModel({ a: left, b: right }, { showHiddenFiles: true }).model.statusBar;
  assert.equal(hiddenOn.leftCount, 5);
  assert.equal(hiddenOn.leftSelectedCount, 3);
  assert.equal(hiddenOn.rightCount, 2);
  assert.equal(hiddenOn.rightSelectedCount, 1);

  left.filterText = 'APP';
  right.filterText = 'htacc';
  const filteredHiddenOff = buildModel({ a: left, b: right }, { showHiddenFiles: false }).model
    .statusBar;
  assert.equal(filteredHiddenOff.leftCount, 1);
  assert.equal(filteredHiddenOff.leftSelectedCount, 0);
  assert.equal(filteredHiddenOff.rightCount, 0);
  assert.equal(filteredHiddenOff.rightSelectedCount, 0);

  const filteredHiddenOn = buildModel({ a: left, b: right }, { showHiddenFiles: true }).model
    .statusBar;
  assert.equal(filteredHiddenOn.leftCount, 1);
  assert.equal(filteredHiddenOn.rightCount, 1);
  assert.equal(filteredHiddenOn.rightSelectedCount, 1);
});

test('paneCounts memoizes by entries, showHiddenFiles, filterText and selected reference', () => {
  const pane = makePane('a', 'local');
  pane.entries = [
    { name: 'visible.txt', isDirectory: false, isHidden: false },
    { name: '.hidden', isDirectory: false, isHidden: true },
  ];
  pane.selected = new Set(['visible.txt']);

  const first = paneCounts(pane, false);
  const second = paneCounts(pane, false);
  assert.strictEqual(first, second, 'identical inputs must return the cached counts object');

  const withHidden = paneCounts(pane, true);
  assert.notStrictEqual(withHidden, first);
  assert.deepEqual(withHidden, { total: 2, selected: 1 });

  const updatedSelection = { ...pane, selected: new Set<string>() };
  const afterSelect = paneCounts(updatedSelection, true);
  assert.deepEqual(afterSelect, { total: 2, selected: 0 });
});
