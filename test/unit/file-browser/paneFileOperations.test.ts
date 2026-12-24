import assert from 'node:assert/strict';
import test from 'node:test';
import { createPaneFileOperations } from '../../../src/features/file-browser/panes/createPaneFileOperations.ts';
import { makeTab } from '../../../src/features/file-browser/panes/paneModel.ts';
import { paneClient } from '../helpers/paneClient.ts';
import i18n from '../../../src/i18n/index.ts';
import type { Translate } from '../../../src/features/file-browser/components/fileListModel.ts';

function harness(reply?: Parameters<typeof paneClient>[0], t: Translate = (key) => key) {
  const h = paneClient(reply);
  const { panes } = makeTab('tab');
  panes.a.path = 'C:\\root';
  panes.b.path = '/root';
  panes.b.connectionId = 'session';
  const confirmations: {
    key: string;
    run: () => unknown;
    options: {
      title: string;
      confirmLabel: string;
      defaultFocus?: 'confirm' | 'cancel' | undefined;
    };
  }[] = [];
  const errors: unknown[] = [];
  const refreshes: unknown[][] = [];
  const navigations: unknown[][] = [];
  const operations = createPaneFileOperations({
    client: h.client,
    panes,
    activeTabId: 'tab',
    requestConfirm: (key, run, options) => {
      confirmations.push({ key, run, options });
    },
    reportError: (error) => {
      errors.push(error);
    },
    refreshPane: (...args) => {
      refreshes.push(args);
    },
    navigatePane: (...args) => {
      navigations.push(args);
    },
    t,
  });
  return { ...h, panes, operations, confirmations, errors, refreshes, navigations };
}

test('deletion waits for confirmation, ignores stale selections and refreshes the originating tab', async () => {
  const h = harness();
  h.operations.deletePaneSelected('a');
  assert.equal(h.confirmations.length, 0);
  h.panes.a.entries = [{ name: 'file', isDirectory: false }];
  h.panes.a.selected = new Set(['file', 'stale']);
  h.operations.deletePaneSelected('a', 'origin', true);
  assert.equal(h.calls.length, 0);
  assert.equal(h.confirmations[0]!.key, 'confirm.deletePermanentSelected');
  assert.equal(h.confirmations[0]!.options.defaultFocus, undefined);
  await h.confirmations[0]!.run();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]!.args!.permanent, true);
  assert.deepEqual(h.refreshes, [['a', 'C:\\root', undefined, 'origin']]);
});

test('recycling confirmations use the host bin name, including the permanent-delete fallback', async () => {
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    for (const [userAgent, bin] of [
      ['Windows NT', 'Recycle Bin'],
      ['Macintosh; Mac OS X', 'Trash'],
      ['Linux', 'Trash'],
    ]) {
      Object.defineProperty(globalThis, 'navigator', { value: { userAgent }, configurable: true });
      const h = harness(() => ({ ok: false, errorCode: 'noRecycleBin' }), i18n.getFixedT('en'));
      const entry = { name: 'notes.txt', isDirectory: false };
      h.panes.a.entries = [entry];
      h.panes.a.selected = new Set([entry.name]);
      h.operations.deletePaneEntry('a', entry);
      assert.ok(h.confirmations[0]!.key.includes(`to the ${bin}?`));
      assert.ok(h.confirmations[0]!.key.includes('notes.txt'));
      assert.equal(h.confirmations[0]!.options.defaultFocus, 'confirm');
      h.operations.deletePaneSelected('a');
      assert.equal(h.confirmations[1]!.key, `Move the selected items (1) to the ${bin}?`);
      assert.equal(h.confirmations[1]!.options.defaultFocus, 'confirm');
      await h.confirmations[1]!.run();
      assert.equal(
        h.confirmations[2]!.key,
        `This location has no ${bin}. Permanently delete the items (1)? This action cannot be undone.`,
      );
      assert.equal(h.confirmations[2]!.options.defaultFocus, undefined);
      assert.equal(h.calls.length, 1);
      assert.equal(h.calls[0]!.args!.permanent, false);
    }
  } finally {
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
  }
});

test('what has no Recycle Bin is offered for a permanent delete, the rest goes to the bin', async () => {
  const h = harness((command, args) => {
    if (command === 'fs_delete_batch') {
      const paths = args?.localPaths as string[];
      return paths.map((path) =>
        path.endsWith('share') && !args?.permanent
          ? { path, ok: false, error: 'no bin', errorCode: 'noRecycleBin' }
          : { path, ok: true },
      );
    }
    return { ok: true };
  });
  h.panes.a.entries = [
    { name: 'share', isDirectory: false },
    { name: 'local', isDirectory: false },
  ];
  h.panes.a.selected = new Set(['share', 'local']);
  h.operations.deletePaneSelected('a');
  await h.confirmations[0]!.run();
  assert.deepEqual(h.errors, []);
  assert.equal(h.confirmations[1]!.key, 'confirm.noRecycleBin');
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]!.command, 'fs_delete_batch');
  assert.deepEqual(h.calls[0]!.args, {
    localPaths: ['C:\\root\\share', 'C:\\root\\local'],
    permanent: false,
  });
  await h.confirmations[1]!.run();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1]!.command, 'fs_delete');
  assert.deepEqual(h.calls[1]!.args, { localPath: 'C:\\root\\share', permanent: true });
  assert.equal(h.confirmations.length, 2);
});

test('batch local deletion reports per-item failures while recycling unaffected siblings', async () => {
  const h = harness((command, args) => {
    if (command === 'fs_delete_batch') {
      const paths = args?.localPaths as string[];
      return paths.map((path) => {
        if (path.endsWith('locked.txt')) {
          return { path, ok: false, error: 'in use', errorCode: 'fileInUse' };
        }
        if (path.endsWith('link')) {
          return { path, ok: false, error: 'symlink', errorCode: 'linkNotFollowed' };
        }
        if (path.endsWith('usb.txt')) {
          return { path, ok: false, error: 'no bin', errorCode: 'noRecycleBin' };
        }
        return { path, ok: true };
      });
    }
    return { ok: true };
  });
  h.panes.a.entries = [
    { name: 'ok.txt', isDirectory: false },
    { name: 'locked.txt', isDirectory: false },
    { name: 'link', isDirectory: false },
    { name: 'usb.txt', isDirectory: false },
  ];
  h.panes.a.selected = new Set(['ok.txt', 'locked.txt', 'link', 'usb.txt']);
  h.operations.deletePaneSelected('a');
  await h.confirmations[0]!.run();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]!.command, 'fs_delete_batch');
  assert.equal(h.errors.length, 2);
  assert.equal(h.confirmations.length, 2);
  assert.equal(h.confirmations[1]!.key, 'confirm.noRecycleBin');
  assert.equal(h.refreshes.length, 1);
});

test('remote file creation refuses overwrite without IPC; failed mutations still refresh', async () => {
  const h = harness(() => ({ ok: false, error: 'denied', errorCode: 'permissionDenied' }));
  h.panes.b.entries = [{ name: 'existing', isDirectory: false }];
  await h.operations.submitNewFile('existing', 'tab', 'b');
  assert.equal(h.calls.length, 0);
  assert.equal(h.refreshes.length, 0);
  assert.equal(h.errors[0], 'errors.alreadyExists');
  await h.operations.submitNewFolder('existing', 'tab', 'b');
  assert.equal(h.calls.length, 0);
  assert.equal(h.errors[1], 'errors.alreadyExists');
  h.errors.splice(1);
  await h.operations.submitNewFolder('folder', 'tab', 'b');
  await h.operations.submitNewFile('new', 'tab', 'b');
  await h.operations.renamePaneEntry('b', h.panes.b.entries[0]!, 'renamed');
  assert.equal(h.errors.length, 4);
  assert.equal(h.refreshes.length, 3);
});

test('rename replaces a target only on an explicit decision', async () => {
  const h = harness();
  h.panes.a.entries = [{ name: 'a.txt', isDirectory: false }];
  h.panes.b.entries = [
    { name: 'a.txt', isDirectory: false },
    { name: 'B.txt', isDirectory: false },
    { name: 'b.txt', isDirectory: false },
  ];
  await h.operations.renamePaneEntry('a', h.panes.a.entries[0]!, 'taken.txt');
  await h.operations.renamePaneEntry('a', h.panes.a.entries[0]!, 'A.txt');
  await h.operations.renamePaneEntry('b', h.panes.b.entries[0]!, 'taken.txt');
  // A case change on a server may land on the entry itself, not on another.
  await h.operations.renamePaneEntry('b', h.panes.b.entries[0]!, 'A.txt');
  // Here another entry already has the new name exactly.
  await h.operations.renamePaneEntry('b', h.panes.b.entries[1]!, 'b.txt');
  assert.deepEqual(
    h.calls.map((call) => call.args!.overwrite),
    [false, false, false, false, false],
  );
  assert.ok(h.calls.every((call) => call.command.endsWith('_rename')));
});

test('remote rename retries a conflicting case change only after explicit confirmation', async () => {
  const h = harness((_command, args) =>
    args?.overwrite
      ? { ok: true }
      : {
          ok: false,
          errorCode: 'alreadyExists',
          error: 'Target exists',
        },
  );
  const entry = { name: 'a.txt', isDirectory: false };
  // The listing need not contain the conflicting destination.
  h.panes.b.entries = [entry];
  await h.operations.renamePaneEntry('b', entry, 'A.txt', 'origin');
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]!.args!.overwrite, false);
  assert.equal(h.confirmations.length, 1);
  assert.equal(h.errors.length, 0);
  await h.confirmations[0]!.run();
  assert.equal(h.calls[1]!.args!.overwrite, true);
  assert.equal(h.refreshes[0]![3], 'origin');
});

test('remote permission errors do not offer an overwrite retry', async () => {
  const h = harness(() => ({ ok: false, errorCode: 'permissionDenied', error: 'Denied' }));
  await h.operations.renamePaneEntry('b', { name: 'a', isDirectory: false }, 'A');
  assert.equal(h.confirmations.length, 0);
  assert.equal(h.errors.length, 1);
});

test('creating under a missing parent reports once without a second listing error', async () => {
  const h = harness(() => ({ ok: false, errorCode: 'notFound', error: 'Parent is gone' }));
  await h.operations.submitNewFolder('folder', 'tab', 'a');
  await h.operations.submitNewFile('file.txt', 'tab', 'a');
  assert.equal(h.calls.length, 2);
  assert.equal(h.errors.length, 2);
  assert.deepEqual(h.refreshes, []);
});

test('directory chooser cancellation does not navigate and a chosen home does', async () => {
  const h = harness((command) => (command.includes('homedir') ? 'C:\\Users\\me' : null));
  await h.operations.chooseLocalDir('a')();
  assert.deepEqual(h.navigations, []);
  await h.operations.goPaneHome('a')();
  assert.deepEqual(h.navigations, [['a', 'C:\\Users\\me', undefined, 'tab']]);
});

test('remote deletion serializes case-only siblings without hiding real failures', async () => {
  let finish!: (_result: { ok: boolean }) => void;
  const held = new Promise<{ ok: boolean }>((resolve) => {
    finish = resolve;
  });
  const h = harness((_command, args) =>
    args?.remotePath === '/root/test.txt'
      ? held
      : { ok: false, error: 'denied', errorCode: 'permissionDenied' },
  );
  h.panes.b.entries = [
    { name: 'test.txt', isDirectory: false },
    { name: 'Test.txt', isDirectory: false },
  ];
  h.panes.b.selected = new Set(['test.txt', 'Test.txt']);
  h.operations.deletePaneSelected('b');
  assert.equal(h.confirmations[0]!.options.defaultFocus, undefined);
  const deleting = h.confirmations[0]!.run();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(h.calls.length, 1);
  assert.equal(h.refreshes.length, 0);
  finish({ ok: true });
  await deleting;
  assert.equal(h.calls.length, 2);
  assert.equal(h.errors.length, 1);
  assert.equal(h.refreshes.length, 1);
});

test('chooseLocalDir and goPaneHome navigate the originating tab captured before await', async () => {
  const h = harness((command) => {
    if (command === 'dialog_select_local_dir') return '/picked';
    if (command === 'fs_homedir') return '/home/user';
    return { ok: true };
  });
  await h.operations.chooseLocalDir('a')();
  await h.operations.goPaneHome('a')();
  assert.deepEqual(h.navigations, [
    ['a', '/picked', undefined, 'tab'],
    ['a', '/home/user', undefined, 'tab'],
  ]);
});

test('remote delete confirmations name the server and folder path and keep safe focus', () => {
  const h = harness(undefined, i18n.getFixedT('en'));
  h.panes.b.siteLabel = 'Production';
  h.panes.b.path = '/var/www/releases';
  const entry = { name: 'index.html', isDirectory: false };
  h.panes.b.entries = [entry];
  h.panes.b.selected = new Set([entry.name]);

  h.operations.deletePaneEntry('b', entry);
  assert.ok(h.confirmations[0]!.key.includes('index.html'));
  assert.ok(h.confirmations[0]!.key.includes('/var/www/releases'));
  assert.ok(h.confirmations[0]!.key.includes('Production'));
  assert.equal(h.confirmations[0]!.options.defaultFocus, undefined);

  h.operations.deletePaneSelected('b');
  assert.ok(h.confirmations[1]!.key.includes('(1)'));
  assert.ok(h.confirmations[1]!.key.includes('/var/www/releases'));
  assert.ok(h.confirmations[1]!.key.includes('Production'));
  assert.equal(h.confirmations[1]!.options.defaultFocus, undefined);
});
