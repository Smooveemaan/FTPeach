import assert from 'node:assert/strict';
import test from 'node:test';

import { applyPaneMode } from '../../../src/app/applicationDialogsModel.ts';
import { makePane } from '../../../src/features/file-browser/panes/paneModel.ts';

test('chmod reports command failures to the owning pane without refreshing it', async () => {
  const left = makePane('a', 'remote');
  left.connectionId = 'connection-a';
  left.path = '/documents';
  const errors: unknown[][] = [];
  const refreshes: unknown[] = [];

  await applyPaneMode(
    { id: 'a', entry: { name: 'report.txt', isDirectory: false }, mode: '644' },
    '600',
    {
      panes: { a: left, b: makePane('b', 'local') },
      activeTabId: 'tab-origin',
      refreshPane: async (...args: unknown[]) => {
        refreshes.push(args);
      },
      services: {
        exportDiagnostics: async () => ({ ok: true }),
        chmod: async () => ({ ok: false, error: 'permission denied' }),
        paneJoin: (pane, name) => `${pane.path}/${name}`,
        reportError: (error, paneId, tabId) => errors.push([error, paneId, tabId]),
      },
    },
  );

  assert.equal(errors.length, 1);
  assert.deepEqual(errors[0]?.slice(1), ['a', 'tab-origin']);
  assert.deepEqual(refreshes, []);
});

test('chmod clears operation errors and refreshes the originating pane and tab captured before await', async () => {
  const left = makePane('a', 'remote');
  left.connectionId = 'connection-a';
  left.path = '/documents';
  const calls: unknown[][] = [];
  const context = {
    panes: { a: left, b: makePane('b', 'local') },
    activeTabId: 'tab-origin',
    refreshPane: async (...args: unknown[]) => {
      calls.push(['refresh', ...args]);
    },
    services: {
      exportDiagnostics: async () => ({ ok: true }),
      chmod: async (...args: unknown[]) => {
        calls.push(['chmod', ...args]);
        context.activeTabId = 'tab-other';
        return { ok: true };
      },
      paneJoin: (pane: typeof left, name: string) => `${pane.path}/${name}`,
      reportError: () => undefined,
      clearOperationError: (paneId: 'a' | 'b', tabId?: string) => {
        calls.push(['clearOperationError', paneId, tabId]);
      },
    },
  };

  await applyPaneMode(
    { id: 'a', entry: { name: 'report.txt', isDirectory: false }, mode: '644' },
    '600',
    context,
  );

  assert.deepEqual(calls, [
    ['chmod', 'connection-a', '/documents/report.txt', '600'],
    ['clearOperationError', 'a', 'tab-origin'],
    ['refresh', 'a', '/documents', left, 'tab-origin'],
  ]);
});
