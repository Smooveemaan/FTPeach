import assert from 'node:assert/strict';
import test from 'node:test';
import { applicationShortcuts, buildMenus } from '../../../src/app/menus.ts';
import type { ApplicationCommandContext } from '../../../src/app/menus.ts';
import {
  buildNativeAppMenuModel,
  dispatchNativeAppMenuAction,
} from '../../../src/app/useNativeAppMenu.ts';
import { makeTab } from '../../../src/features/file-browser/panes/paneModel.ts';
import i18n from '../../../src/i18n/index.ts';

function harness() {
  const tab = makeTab('active');
  const calls: unknown[][] = [];
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push([name, ...args]);
    };
  const ctx: ApplicationCommandContext = {
    modalOpen: false,
    settings: {
      interface: { theme: 'dark' },
      layout: {
        showHiddenFiles: false,
        showLocalPane: true,
        showRemotePane: true,
        showTransferQueue: true,
      },
      logging: { logEnabled: false },
      shortcuts: { keyboardShortcuts: {} },
    },
    browser: {
      tabs: [tab],
      activeTabId: tab.id,
      setActiveTabId: record('activate'),
      openNewTab: record('new'),
      closeTab: record('close'),
      reopenClosedTab: record('reopen'),
      canReopenClosedTab: false,
      freeConnectTargetPaneId: 'b',
      startPaneConnect: record('connect'),
      connectedRemotePanes: [],
      disconnectPane: async (id) => record('disconnect')(id),
      syncBrowsing: false,
      syncEligible: false,
      toggleSync: record('sync'),
      refreshBothPanes: record('refreshBoth'),
      panes: tab.panes,
      canCopyBetween: () => true,
      refreshPane: async (...args) => record('refresh')(...args),
    },
    clipboard: {
      copySelectedWithConfirm: async (source, target, refreshSource, refreshTarget) => {
        record('copy')(source.id, target.id);
        refreshSource();
        refreshTarget();
      },
    },
    workspace: {
      toggleLocalPane: record('local'),
      toggleRemotePane: record('remote'),
      toggleTransferQueue: record('queue'),
      toggleHiddenFiles: record('hidden'),
      toggleLog: record('log'),
      togglePaneOrientation: record('orientation'),
      effectivePaneOrientation: 'horizontal',
      windowNarrow: false,
    },
    dialogs: {
      setShowSettings: record('settings'),
      setShowAbout: record('about'),
      setShowSiteManagerDialog: record('sites'),
      setShowLocalPathManagerDialog: record('paths'),
      setShowExportSettings: record('export'),
      setShowImportSettings: record('import'),
      requestConfirm: record('confirm'),
    },
    transfers: {
      hasCompletedTransfers: false,
      clearCompletedTransfers: record('clear'),
      hasFailedTransfers: false,
      clearFailedTransfers: record('clearFailed'),
      clearAllTransfers: record('clearAll'),
      hasRetryableTransfers: false,
      retryAllTransfers: async (refresh) => {
        record('retryAll')();
        refresh?.();
      },
    },
    applicationSettings: {
      changeTheme: record('theme'),
      setFileListScale: record('fileListScale'),
      setTerminalFontSize: record('terminalFontSize'),
    },
    searchInputRefs: { a: { current: null }, b: { current: null } },
    saveSite: (id) => () => record('save')(id),
    quit: { request: record('quit') },
    resetLayout: record('reset'),
    checkForUpdates: record('updates'),
  };
  const item = (key: string) => {
    const found = buildMenus(ctx)
      .flatMap((menu) => menu.items)
      .find((entry) => entry.label === i18n.t(key) || entry.label === key);
    assert.ok(found, key);
    return found;
  };
  return { ctx, calls, item };
}

test('menus have translated ordered groups and well-formed actions and separators', () => {
  const h = harness();
  const menus = buildMenus(h.ctx);
  assert.deepEqual(
    menus.map((menu) => menu.label),
    ['file', 'edit', 'view', 'transfer', 'bookmarks', 'help'].map((key) =>
      i18n.t(`menu.${key}.title`),
    ),
  );
  for (const menu of menus) {
    assert.ok(!menu.items[0]!.separator && !menu.items.at(-1)!.separator);
    menu.items.forEach((item, index) => {
      if (item.separator) assert.ok(!menu.items[index - 1]?.separator);
      else {
        assert.ok(item.label);
        assert.equal(typeof item.onClick, 'function');
      }
    });
  }
});

test('menu commands bind current tab, pane and theme and both copy refresh callbacks', () => {
  const h = harness();
  for (const key of [
    'menu.file.newTab',
    'menu.file.closeTab',
    'menu.file.reopenClosedTab',
    i18n.t('paneSide.labelWithSide', {
      base: i18n.t('menu.file.newConnection'),
      side: i18n.t('paneSide.right'),
    }),
    'menu.file.exportSettings',
    'menu.file.importSettings',
    'menu.file.quit',
    'menu.view.lightTheme',
    'menu.edit.settings',
    'menu.help.about',
    'menu.help.checkUpdates',
  ])
    h.item(key).onClick!();
  h.item('menu.transfer.copySelectedRight').onClick!();
  h.item('menu.transfer.copySelectedLeft').onClick!();
  assert.deepEqual(h.calls.slice(0, 11), [
    ['new'],
    ['close', 'active'],
    ['reopen'],
    ['connect', 'b'],
    ['export', true],
    ['import', true],
    ['quit'],
    ['theme', 'light'],
    ['settings', true],
    ['about', true],
    ['updates'],
  ]);
  assert.deepEqual(h.calls.slice(11), [
    ['copy', 'a', 'b'],
    ['refresh', 'a', h.ctx.browser.panes.a.path],
    ['refresh', 'b', h.ctx.browser.panes.b.path],
    ['copy', 'b', 'a'],
    ['refresh', 'b', h.ctx.browser.panes.b.path],
    ['refresh', 'a', h.ctx.browser.panes.a.path],
  ]);
});

test('View Log toggles the log panel', () => {
  const h = harness();
  h.item('menu.view.log').onClick!();
  assert.deepEqual(h.calls, [['log']]);
});

test('availability tracks modal, selection, connected panes and the last visible pane', () => {
  const h = harness();
  assert.equal(h.item('menu.file.closeTab').disabled, true);
  assert.equal(h.item('menu.file.disconnect').disabled, true);
  assert.equal(h.item('menu.transfer.copySelectedRight').disabled, true);
  h.ctx.browser.panes.a.selected.add('file');
  assert.equal(h.item('menu.transfer.copySelectedRight').disabled, false);
  h.ctx.browser.tabs.push(makeTab('second'));
  assert.equal(h.item('menu.file.closeTab').disabled, false);
  assert.equal(h.item('menu.file.reopenClosedTab').disabled, true);
  assert.equal(h.item('menu.transfer.clearCompleted').disabled, true);
  assert.equal(h.item('menu.transfer.clearFailed').disabled, true);
  h.ctx.transfers.hasCompletedTransfers = true;
  h.ctx.transfers.hasFailedTransfers = true;
  assert.equal(h.item('menu.transfer.clearCompleted').disabled, false);
  assert.equal(h.item('menu.transfer.clearFailed').disabled, false);
  h.ctx.browser.canReopenClosedTab = true;
  assert.equal(h.item('menu.file.reopenClosedTab').disabled, false);
  h.ctx.modalOpen = true;
  assert.equal(h.item('menu.file.newTab').disabled, true);
  assert.equal(h.item('menu.file.closeTab').disabled, true);
  assert.equal(h.item('menu.file.reopenClosedTab').disabled, true);
  assert.equal(h.item('menu.edit.settings').disabled, true);
  assert.equal(h.item('menu.file.manageBookmarks').disabled, true);
  assert.equal(h.item('menu.help.about').disabled, true);
  assert.equal(h.item('menu.file.quit').disabled, undefined);
  h.ctx.settings.layout.showRemotePane = false;
  assert.equal(h.item('menu.view.leftPane').disabled, true);
  h.ctx.workspace.windowNarrow = true;
  assert.equal(h.item('menu.view.stackedPanes').disabled, true);
  h.ctx.browser.connectedRemotePanes = [h.ctx.browser.panes.b];
  h.item('menu.file.disconnect').onClick!();
  assert.deepEqual(h.calls, [['disconnect', 'b']]);
});

test('shortcut overrides and unbinding propagate into menu labels', () => {
  const h = harness();
  h.ctx.settings.shortcuts.keyboardShortcuts = { 'new-tab': 'Alt+KeyN', 'close-tab': '' };
  assert.equal(h.item('menu.file.newTab').shortcut, 'Alt+N');
  assert.equal(h.item('menu.file.closeTab').shortcut, '');
  assert.equal(h.item('menu.file.reopenClosedTab').shortcut, 'Ctrl+Shift+T');
});

test('a server side takes its button name and is saved once it is connected or has an address', () => {
  const h = harness();
  const { a, b } = h.ctx.browser.panes;
  a.kind = 'remote';
  b.kind = 'remote';
  const save = (side: 'left' | 'right') =>
    buildMenus(h.ctx)
      .flatMap((menu) => menu.items)
      .find(
        (entry) =>
          entry.label ===
          i18n.t('menu.file.saveConnectionSide', { side: i18n.t(`paneSide.${side}`) }),
      )!;
  // An empty connection form has nothing to save.
  assert.equal(save('left').disabled, true);
  assert.equal(save('right').disabled, true);
  a.status = 'connected';
  assert.equal(save('left').disabled, false);
  assert.equal(save('right').disabled, true);
  save('left').onClick!();
  applicationShortcuts(h.ctx)['save-site']();
  applicationShortcuts(h.ctx)['save-site-secondary']();
  assert.deepEqual(h.calls, [
    ['save', 'a'],
    ['save', 'a'],
  ]);
  // The Save Connection button needs only an address, and so does the menu.
  b.form.host = 'files.example';
  assert.equal(save('right').disabled, false);
  b.form.protocol = 'webdav';
  assert.equal(save('right').disabled, true);
  b.form.webdavUrl = 'https://files.example/dav';
  applicationShortcuts(h.ctx)['save-site-secondary']();
  assert.deepEqual(h.calls.at(-1), ['save', 'b']);
});

test('with a server on each side, File offers to disconnect either one', () => {
  const h = harness();
  const { a, b } = h.ctx.browser.panes;
  h.ctx.browser.connectedRemotePanes = [a, b];
  const labels = buildMenus(h.ctx)[0]!.items.map((entry) => entry.label);
  assert.ok(!labels.includes(i18n.t('menu.file.disconnect')));
  const disconnect = (side: 'left' | 'right') => {
    const label = i18n.t('paneSide.labelWithSide', {
      base: i18n.t('menu.file.disconnect'),
      side: i18n.t(`paneSide.${side}`),
    });
    const found = buildMenus(h.ctx)[0]!.items.find((entry) => entry.label === label);
    assert.ok(found, label);
    assert.ok(!found.disabled);
    return found;
  };
  disconnect('right').onClick!();
  disconnect('left').onClick!();
  assert.deepEqual(h.calls, [
    ['disconnect', 'b'],
    ['disconnect', 'a'],
  ]);
});

test('on macOS, Close Window shares ⌘W contextually with Close Tab and is absent on other platforms', () => {
  const h = harness();
  assert.equal(
    buildMenus(h.ctx)[0]!.items.find((entry) => entry.id === 'close-window'),
    undefined,
  );

  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
  });
  try {
    const find = (id: string) => buildMenus(h.ctx)[0]!.items.find((entry) => entry.id === id)!;
    // Single tab: Close Tab releases ⌘W so Close Window owns ⌘W.
    assert.equal(find('close-tab').disabled, true);
    assert.equal(find('close-tab').shortcut, undefined);
    assert.equal(find('close-window').shortcut, '⌘W');
    assert.equal(find('close-window').disabled, false);

    // While a modal is open, Close Window is disabled alongside other background commands.
    h.ctx.modalOpen = true;
    assert.equal(find('close-window').disabled, true);
    assert.equal(find('quit').disabled, undefined);
    h.ctx.modalOpen = false;

    // Multiple tabs with default ⌘W on Close Tab: Close Window moves to ⇧⌘W.
    h.ctx.browser.tabs.push(makeTab('second'));
    assert.equal(find('close-tab').disabled, false);
    assert.equal(find('close-tab').shortcut, '⌘W');
    assert.equal(find('close-window').shortcut, '⇧⌘W');

    // Multiple tabs when Close Tab is rebound away from ⌘W: Close Window keeps ⌘W.
    h.ctx.settings.shortcuts.keyboardShortcuts = { 'close-tab': 'Cmd+KeyK' };
    assert.equal(find('close-tab').shortcut, '⌘K');
    assert.equal(find('close-window').shortcut, '⌘W');
  } finally {
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
});

test('Help omits Check for Updates when updates are managed by the store', () => {
  const h = harness();
  const help = () =>
    buildMenus(h.ctx)
      .at(-1)!
      .items.find((entry) => entry.id === 'check-updates');
  assert.ok(help());
  h.ctx.checkForUpdates = undefined;
  assert.equal(help(), undefined);
});

test('New Connection on a connected pane asks to replace with confirm focused', () => {
  const h = harness();
  h.ctx.browser.panes.b.status = 'connected';
  h.item(
    i18n.t('paneSide.labelWithSide', {
      base: i18n.t('menu.file.newConnection'),
      side: i18n.t('paneSide.right'),
    }),
  ).onClick!();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]![0], 'confirm');
  assert.deepEqual(h.calls[0]![3], {
    title: i18n.t('confirm.replaceConnectionTitle'),
    confirmLabel: i18n.t('confirm.replaceConnectionLabel'),
    danger: true,
    defaultFocus: 'confirm',
  });
});

test('Transfer menu exposes Retry All in both MenuBar and native macOS menu model', () => {
  const h = harness();
  assert.equal(h.item('menu.transfer.retryAll').disabled, true);

  h.ctx.transfers.hasRetryableTransfers = true;
  const retryItem = h.item('menu.transfer.retryAll');
  assert.equal(retryItem.disabled, false);
  retryItem.onClick!();
  assert.deepEqual(h.calls, [['retryAll'], ['refreshBoth']]);

  // Verify the same item propagates into the native macOS NSMenu model and callback table.
  h.calls.length = 0;
  const native = buildNativeAppMenuModel(buildMenus(h.ctx), false);
  const transferMenu = native.model.menus.find((entry) => entry.id === 'transfer');
  const nativeRetry = transferMenu?.items.find((entry) => entry.id === 'app-menu:retry-all');
  assert.ok(nativeRetry);
  assert.equal(nativeRetry.label, i18n.t('menu.transfer.retryAll'));
  assert.equal(nativeRetry.disabled, undefined);
  dispatchNativeAppMenuAction('retry-all', {
    modalOpen: false,
    callbacks: native.callbacks,
  });
  assert.deepEqual(h.calls, [['retryAll'], ['refreshBoth']]);
});

test('Transfer menu exposes Clear Failed in both MenuBar and native macOS menu model', () => {
  const h = harness();
  assert.equal(h.item('menu.transfer.clearFailed').disabled, true);

  h.ctx.transfers.hasFailedTransfers = true;
  const clearFailedItem = h.item('menu.transfer.clearFailed');
  assert.equal(clearFailedItem.disabled, false);
  clearFailedItem.onClick!();
  assert.deepEqual(h.calls, [['clearFailed']]);

  h.calls.length = 0;
  const native = buildNativeAppMenuModel(buildMenus(h.ctx), false);
  const transferMenu = native.model.menus.find((entry) => entry.id === 'transfer');
  const nativeClearFailed = transferMenu?.items.find(
    (entry) => entry.id === 'app-menu:clear-failed',
  );
  assert.ok(nativeClearFailed);
  assert.equal(nativeClearFailed.label, i18n.t('menu.transfer.clearFailed'));
  assert.equal(nativeClearFailed.disabled, undefined);
  dispatchNativeAppMenuAction('clear-failed', {
    modalOpen: false,
    callbacks: native.callbacks,
  });
  assert.deepEqual(h.calls, [['clearFailed']]);
});

test('Transfer menu exposes Clear All in both MenuBar and native macOS menu model', () => {
  const h = harness();
  assert.equal(h.item('menu.transfer.clearAll').disabled, true);

  h.ctx.transfers.hasCompletedTransfers = true;
  assert.equal(h.item('menu.transfer.clearAll').disabled, false);

  h.ctx.transfers.hasCompletedTransfers = false;
  h.ctx.transfers.hasFailedTransfers = true;
  const clearAllItem = h.item('menu.transfer.clearAll');
  assert.equal(clearAllItem.disabled, false);
  clearAllItem.onClick!();
  assert.deepEqual(h.calls, [['clearAll']]);

  h.calls.length = 0;
  const native = buildNativeAppMenuModel(buildMenus(h.ctx), false);
  const transferMenu = native.model.menus.find((entry) => entry.id === 'transfer');
  const nativeClearAll = transferMenu?.items.find((entry) => entry.id === 'app-menu:clear-all');
  assert.ok(nativeClearAll);
  assert.equal(nativeClearAll.label, i18n.t('menu.transfer.clearAll'));
  assert.equal(nativeClearAll.disabled, undefined);
  dispatchNativeAppMenuAction('clear-all', {
    modalOpen: false,
    callbacks: native.callbacks,
  });
  assert.deepEqual(h.calls, [['clearAll']]);
});

test('Bookmarks menu renders cascading folders, empty placeholder, overflow cap and connects on click', () => {
  const h = harness();
  const connected: string[] = [];
  const longName = `${'🚀'.repeat(130)}end`;
  h.ctx.bookmarks = {
    entries: [
      { id: 'f1', kind: 'folder', name: 'Clients', parentId: null },
      { id: 'f2', kind: 'folder', name: 'EU', parentId: 'f1' },
      { id: 'empty', kind: 'folder', name: 'Empty', parentId: null },
      { id: 's1', kind: 'site', name: longName, host: 'eu.test', parentId: 'f2' },
      { id: 'r1', kind: 'site', name: 'Root Server', host: 'root.test', parentId: null },
      { id: 'local-1', kind: 'local', name: 'Ignored Local', localPath: 'C:\\Work' },
    ],
    onConnect: (site) => connected.push(site.id),
  };

  const menus = buildMenus(h.ctx);
  const bookmarksMenu = menus.find((m) => m.id === 'bookmarks')!;
  const clientsFolder = bookmarksMenu.items.find((i) => i.id === 'bookmark-folder-f1')!;
  assert.equal(clientsFolder.label, 'Clients');
  const euFolder = clientsFolder.submenu?.find((i) => i.id === 'bookmark-folder-f2')!;
  const deepSite = euFolder.submenu?.find((i) => i.id === 'bookmark-s1')!;
  assert.equal(typeof deepSite.label, 'string');
  assert.equal([...(deepSite.label as string)].length, 120);
  assert.ok((deepSite.label as string).endsWith('…'));
  deepSite.onClick!();
  assert.deepEqual(connected, ['s1']);

  const emptyFolder = bookmarksMenu.items.find((i) => i.id === 'bookmark-folder-empty')!;
  assert.equal(emptyFolder.submenu?.length, 1);
  assert.equal(emptyFolder.submenu?.[0]?.disabled, true);
  assert.equal(emptyFolder.submenu?.[0]?.label, i18n.t('siteManagerDialog.emptyFolderMenu'));

  // Local paths never leak into the remote Bookmarks menu.
  assert.equal(
    bookmarksMenu.items.find((i) => i.id === 'bookmark-local-1'),
    undefined,
  );

  // Modal state disables nested bookmark items recursively.
  h.ctx.modalOpen = true;
  const disabledMenu = buildMenus(h.ctx).find((m) => m.id === 'bookmarks')!;
  const disabledClients = disabledMenu.items.find((i) => i.id === 'bookmark-folder-f1')!;
  assert.equal(disabledClients.disabled, true);
  assert.equal(disabledClients.submenu?.[0]?.submenu?.[0]?.disabled, true);
  h.ctx.modalOpen = false;

  // More than 200 bookmark nodes caps the menu and adds "More in Manage Bookmarks…".
  h.ctx.bookmarks.entries = Array.from({ length: 205 }, (_, i) => ({
    id: `s-${i}`,
    kind: 'site',
    name: `Site ${i}`,
    host: `s${i}.test`,
    parentId: null,
  }));
  const capped = buildMenus(h.ctx).find((m) => m.id === 'bookmarks')!;
  const overflow = capped.items.find((i) => i.id === 'bookmarks-more');
  assert.ok(overflow);
  assert.equal(overflow.label, i18n.t('siteManagerDialog.moreInManageBookmarks'));
  overflow.onClick!();
  assert.deepEqual(h.calls.at(-1), ['sites', true]);

  // A non-empty folder landing at the 200-node boundary is omitted rather than
  // falsely rendered as "(Empty folder)".
  h.ctx.bookmarks.entries = [
    ...Array.from({ length: 199 }, (_, i) => ({
      id: `f-${i}`,
      kind: 'folder' as const,
      name: `Empty ${i}`,
      parentId: null,
    })),
    { id: 'f-boundary', kind: 'folder', name: 'Boundary', parentId: null },
    { id: 's-boundary', kind: 'site', name: 'Child', host: 'b.test', parentId: 'f-boundary' },
  ];
  const boundaryMenu = buildMenus(h.ctx).find((m) => m.id === 'bookmarks')!;
  assert.equal(
    boundaryMenu.items.find((i) => i.id === 'bookmark-folder-f-boundary'),
    undefined,
  );
  assert.ok(boundaryMenu.items.find((i) => i.id === 'bookmarks-more'));
});
