import assert from 'node:assert/strict';
import test from 'node:test';

import { applyPaneMode } from '../../../src/app/applicationDialogsModel.ts';
import { makePane } from '../../../src/features/file-browser/panes/paneModel.ts';

test('chmod reports command failures without refreshing the pane', async () => {
  const left = makePane('a', 'remote');
  left.connectionId = 'connection-a';
  left.path = '/documents';
  const errors: unknown[] = [];
  const refreshes: unknown[] = [];

  await applyPaneMode(
    { id: 'a', entry: { name: 'report.txt', isDirectory: false }, mode: '644' },
    '600',
    {
      panes: { a: left, b: makePane('b', 'local') },
      refreshPane: async (...args: unknown[]) => {
        refreshes.push(args);
      },
      services: {
        exportDiagnostics: async () => ({ ok: true }),
        chmod: async () => ({ ok: false, error: 'permission denied' }),
        paneJoin: (pane, name) => `${pane.path}/${name}`,
        reportError: (error) => errors.push(error),
      },
    },
  );

  assert.equal(errors.length, 1);
  assert.deepEqual(refreshes, []);
});

test('chmod refreshes the originating pane and tab captured before await', async () => {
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
    },
  };

  await applyPaneMode(
    { id: 'a', entry: { name: 'report.txt', isDirectory: false }, mode: '644' },
    '600',
    context,
  );

  assert.deepEqual(calls, [
    ['chmod', 'connection-a', '/documents/report.txt', '600'],
    ['refresh', 'a', '/documents', left, 'tab-origin'],
  ]);
});
