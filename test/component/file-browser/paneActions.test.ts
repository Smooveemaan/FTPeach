import {
  clearOpenWithCandidatesForTest,
  setOpenWithCandidatesForTest,
} from '../../../src/features/open-with/openWithApplications.ts';
import { expect, test, vi } from 'vitest';
import i18next from 'i18next';
import en from '../../../src/i18n/locales/en.json';
import ru from '../../../src/i18n/locales/ru.json';
import { usePaneActions } from '../../../src/features/file-browser/usePaneActions.ts';
import { makeTab } from '../../../src/features/file-browser/panes/paneModel.ts';
import { paneJoin } from '../../../src/features/file-browser/panes/paneBackend.ts';
import { setAsyncFailureSink } from '../../../src/shared/asyncFailure.ts';
import type { FileEntry } from '../../../src/shared/paneContracts.ts';

function setup() {
  const tab = makeTab('tab');
  tab.panes.a.path = 'C:\\source';
  tab.panes.b.path = '/target';
  tab.panes.b.connectionId = 'session';
  tab.panes.b.status = 'connected';
  const options = mocks(tab);
  return { tab, options, menu: actions(options).buildPaneMenu };
}

function mocks(tab: ReturnType<typeof makeTab>) {
  return {
    t: (key: string) => key,
    panes: tab.panes,
    activeTabId: tab.id,
    paneJoin,
    navigatePane: vi.fn(),
    refreshPane: vi.fn(),
    refreshPaneIfAt: vi.fn(),
    canCopyBetween: vi.fn(() => true),
    copyEntries: vi.fn(),
    deletePaneSelected: vi.fn(),
    deletePaneEntry: vi.fn(),
    setNewFolderTarget: vi.fn(),
    setNewFileTarget: vi.fn(),
    setMoveToTarget: vi.fn(),
    setChmodTarget: vi.fn(),
    setFolderPropertiesTarget: vi.fn(),
    setOpenWithTarget: vi.fn(),
    reportError: vi.fn(),
    clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    fileClipboard: {
      copyToClipboard: vi.fn(),
      cutToClipboard: vi.fn(),
      canPaste: vi.fn(() => true),
      pasteClipboard: vi.fn(),
    },
    folderSizes: {
      calculate: vi.fn(),
      cancel: vi.fn(),
      isAnyCounting: vi.fn(() => false),
    },
  };
}

// The flat mocks above, handed over the way FileBrowserPane hands them.
function actions(
  options: ReturnType<typeof mocks>,
  clipboard: Pick<Clipboard, 'writeText'> | null = options.clipboard,
) {
  return usePaneActions({
    t: options.t,
    browser: {
      panes: options.panes,
      activeTabId: options.activeTabId,
      paneJoin: options.paneJoin,
      navigatePane: options.navigatePane,
      refreshPane: options.refreshPane,
      refreshPaneIfAt: options.refreshPaneIfAt,
      canCopyBetween: options.canCopyBetween,
      deletePaneSelected: options.deletePaneSelected,
      deletePaneEntry: options.deletePaneEntry,
      connectPane: vi.fn(),
      siteConnectPane: vi.fn(),
      goPaneHome: vi.fn(),
    },
    sites: [],
    shell: {
      dialogs: {
        setNewFolderTarget: options.setNewFolderTarget,
        setNewFileTarget: options.setNewFileTarget,
        setMoveToTarget: options.setMoveToTarget,
        setChmodTarget: options.setChmodTarget,
        setFolderPropertiesTarget: options.setFolderPropertiesTarget,
        setShowSiteManagerDialog: vi.fn(),
        setShowLocalPathManagerDialog: vi.fn(),
        driveMenu: null,
        setDriveMenu: vi.fn(),
      },
      transfers: { copyEntries: options.copyEntries, handleOsDropFiles: vi.fn() },
      openWith: { setTarget: options.setOpenWithTarget },
      reportError: options.reportError,
    },
    clipboard,
    fileClipboard: options.fileClipboard,
    folderSizes: options.folderSizes,
  });
}
const file: FileEntry = { name: 'file.txt', isDirectory: false, size: 42 };
/** The menu as its labels, with `-` for a separator. */
const shape = (items: { label?: string; separator?: boolean }[]) =>
  items.map((item) => (item.separator ? '-' : item.label));

test.each(['Windows NT 10.0', 'Macintosh; Intel Mac OS X', 'Linux'])(
  'Open with has the same submenu and actions in both panes on %s',
  async (agent) => {
    const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent);
    const previous = window.api;
    try {
      const openWith = vi.fn().mockResolvedValue({ ok: true });
      window.api = { fsLocal: { openWith } } as unknown as Window['api'];
      const defaultPath = agent.startsWith('Windows') ? '' : '/apps/editor';
      setOpenWithCandidatesForTest('txt', [
        { name: 'Editor', path: defaultPath, isDefault: true },
        { name: 'Alternate Editor', path: '/apps/alternate', isDefault: false },
      ]);
      const { tab, options, menu } = setup();
      if (!agent.startsWith('Windows')) tab.panes.a.path = '/home/test';
      const localPath = agent.startsWith('Windows')
        ? 'C:\\source\\file.txt'
        : '/home/test/file.txt';
      const local = menu('a')(file).find((item) => item.label === 'paneMenu.openWith')!.submenu!;
      const remote = menu('b')(file).find((item) => item.label === 'paneMenu.openWith')!.submenu!;
      expect(shape(local)).toEqual([
        'paneMenu.openWithSubmenu.default',
        '-',
        'Alternate Editor',
        '-',
        'paneMenu.openWithSubmenu.other',
      ]);
      expect(shape(remote)).toEqual(shape(local));
      await local.find((item) => item.label === 'paneMenu.openWithSubmenu.default')!.onClick!();
      expect(openWith).toHaveBeenLastCalledWith(localPath, defaultPath || undefined, false);
      await local.find((item) => item.label === 'Alternate Editor')!.onClick!();
      expect(openWith).toHaveBeenLastCalledWith(localPath, '/apps/alternate', false);
      await local.find((item) => item.label === 'paneMenu.openWithSubmenu.other')!.onClick!();
      expect(openWith).toHaveBeenLastCalledWith(localPath, undefined, true);
      remote.find((item) => item.label === 'paneMenu.openWithSubmenu.default')!.onClick!();
      expect(options.setOpenWithTarget).toHaveBeenLastCalledWith(
        expect.objectContaining({ application: defaultPath }),
      );
      remote.find((item) => item.label === 'paneMenu.openWithSubmenu.other')!.onClick!();
      expect(options.setOpenWithTarget).toHaveBeenLastCalledWith(
        expect.objectContaining({ choose: true }),
      );
      expect(
        menu('a')({ ...file, isDirectory: true }).some(
          (item) => item.label === 'paneMenu.openWith',
        ),
      ).toBe(false);
    } finally {
      clearOpenWithCandidatesForTest();
      window.api = previous;
      ua.mockRestore();
    }
  },
);

test('Linux remote Open with uses desktop candidates and Other opens the system chooser', () => {
  const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Linux');
  try {
    setOpenWithCandidatesForTest('txt', [
      { name: 'Text Editor', path: '/usr/share/applications/editor.desktop', isDefault: true },
      { name: 'Other Editor', path: '/usr/share/applications/other.desktop', isDefault: false },
    ]);
    const { tab, options, menu } = setup();
    const submenu = menu('b')(file).find((item) => item.label === 'paneMenu.openWith')!.submenu!;
    submenu.find((item) => item.label === 'Other Editor')!.onClick!();
    expect(options.setOpenWithTarget).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: '/target/file.txt',
        application: '/usr/share/applications/other.desktop',
      }),
    );
    submenu.find((item) => item.label === 'paneMenu.openWithSubmenu.other')!.onClick!();
    expect(options.setOpenWithTarget).toHaveBeenLastCalledWith({
      path: '/target/file.txt',
      choose: true,
      size: 42,
      connectionId: 'session',
      paneId: 'b',
      tabId: 'tab',
    });
    tab.panes.b.connectionId = null;
    expect(menu('b')(file).find((item) => item.label === 'paneMenu.openWith')!.disabled).toBe(true);
  } finally {
    clearOpenWithCandidatesForTest();
    ua.mockRestore();
  }
});

test('the menus follow the order of the Explorer menu', () => {
  const { tab, menu } = setup();
  tab.panes.b.form.protocol = 'sftp';
  const rename = () => {};
  expect(shape(menu('b')(file, { rename }))).toEqual([
    'paneMenu.open',
    'paneMenu.openWith',
    '-',
    'paneMenu.downloadToOtherPane',
    'paneMenu.moveTo',
    '-',
    'settings.shortcuts.actions.cut',
    'settings.shortcuts.actions.copy',
    'paneMenu.copyPath',
    '-',
    'paneMenu.delete',
    'filePane.rename',
    '-',
    'paneMenu.refresh',
    '-',
    'paneMenu.permissions',
  ]);
  expect(shape(menu('a')({ name: 'folder', isDirectory: true }, { rename }))).toEqual([
    'paneMenu.open',
    'paneMenu.revealLocation.windows',
    '-',
    'paneMenu.uploadToOtherPane',
    'paneMenu.moveTo',
    '-',
    'settings.shortcuts.actions.cut',
    'settings.shortcuts.actions.copy',
    'paneMenu.copyPath',
    '-',
    'paneMenu.delete',
    'filePane.rename',
    '-',
    'paneMenu.refresh',
    '-',
    'paneMenu.calculateSize',
    'paneMenu.properties',
  ]);
  // A pane that cannot rename gets no Rename.
  expect(shape(menu('a')(file))).toEqual([
    'paneMenu.open',
    'paneMenu.openWith',
    'paneMenu.revealLocation.windows',
    '-',
    'paneMenu.uploadToOtherPane',
    'paneMenu.moveTo',
    '-',
    'settings.shortcuts.actions.cut',
    'settings.shortcuts.actions.copy',
    'paneMenu.copyPath',
    '-',
    'paneMenu.delete',
    '-',
    'paneMenu.refresh',
  ]);
  expect(shape(menu('a')(null))).toEqual([
    'paneMenu.refresh',
    '-',
    'settings.shortcuts.actions.paste',
    '-',
    'paneMenu.newFolder',
    'paneMenu.newFile',
  ]);
});

test('Cut and Copy hold the clicked entry, or the selection it belongs to', () => {
  const { tab, options, menu } = setup();
  const { copyToClipboard, cutToClipboard } = options.fileClipboard;
  const pick = (items: ReturnType<ReturnType<typeof menu>>, action: 'cut' | 'copy') =>
    items.find((item) => item.label === `settings.shortcuts.actions.${action}`)!;
  // Another row is selected: the menu acts on the one under the pointer.
  tab.panes.a.selected = new Set(['another.txt']);
  const single = menu('a')(file);
  expect(pick(single, 'copy').shortcut).toBe('Ctrl+C');
  expect(pick(single, 'cut').shortcut).toBe('Ctrl+X');
  pick(single, 'copy').onClick!();
  expect(copyToClipboard).toHaveBeenCalledWith(
    'a',
    expect.objectContaining({ path: 'C:\\source', selected: new Set(['file.txt']) }),
  );
  tab.panes.a.selected = new Set(['file.txt', 'another.txt']);
  pick(menu('a')(file), 'cut').onClick!();
  expect(cutToClipboard).toHaveBeenCalledWith(
    'a',
    expect.objectContaining({ selected: new Set(['file.txt', 'another.txt']) }),
  );
});

test('Paste in the empty-space menu pastes into the pane, when there is something to paste', () => {
  const { tab, options, menu } = setup();
  const paste = () =>
    menu('b')(null).find((item) => item.label === 'settings.shortcuts.actions.paste')!;
  expect(paste().shortcut).toBe('Ctrl+V');
  expect(paste().disabled).toBe(false);
  paste().onClick!();
  expect(options.fileClipboard.pasteClipboard).toHaveBeenCalledWith('b', tab.panes.b);
  options.fileClipboard.canPaste.mockReturnValue(false);
  expect(paste().disabled).toBe(true);
});

test('a folder, and a whole selection, can be sent to the other pane from the menu', () => {
  const { tab, options, menu } = setup();
  const folder: FileEntry = { name: 'folder', isDirectory: true };
  tab.panes.a.entries = [file, folder, { name: 'other.txt', isDirectory: false }];
  const send = (entry: FileEntry) =>
    menu('a')(entry).find((item) => item.label === 'paneMenu.uploadToOtherPane')!;
  send(folder).onClick!();
  expect(options.copyEntries.mock.calls[0]![0].names).toEqual(['folder']);
  tab.panes.a.selected = new Set(['file.txt', 'folder']);
  send(file).onClick!();
  expect(options.copyEntries.mock.calls[1]![0].names).toEqual(['file.txt', 'folder']);
});

test('Open on a file of this computer opens it as a double click does', async () => {
  const { menu } = setup();
  const openPath = vi.fn(async () => ({ ok: true }));
  window.api = { fsLocal: { openPath } } as unknown as Window['api'];
  menu('a')(file).find((item) => item.label === 'paneMenu.open')!.onClick!();
  await vi.waitFor(() => expect(openPath).toHaveBeenCalledWith('C:\\source\\file.txt'));
});

test('Reveal location targets only the clicked local file or folder', async () => {
  for (const entry of [file, { name: 'folder', isDirectory: true }]) {
    const { tab, options, menu } = setup();
    const revealPath = vi.fn().mockResolvedValue({ ok: true });
    window.api = { fsLocal: { revealPath } } as unknown as Window['api'];
    for (const selected of [['another.txt'], [entry.name, 'another.txt']]) {
      tab.panes.a.selected = new Set(selected);
      const items = menu('a')(entry);
      const reveal = items.find((item) => item.label === 'paneMenu.revealLocation.windows')!;
      await reveal.onClick!();
      expect(revealPath).toHaveBeenLastCalledWith(`C:\\source\\${entry.name}`);
    }
    expect(revealPath).toHaveBeenCalledTimes(2);
    expect(options.reportError).not.toHaveBeenCalled();
    expect(menu('b')(entry).some((item) => item.label === 'paneMenu.revealLocation.windows')).toBe(
      false,
    );
    expect(menu('a')(null).some((item) => item.label === 'paneMenu.revealLocation.windows')).toBe(
      false,
    );
  }
});

test.each(['permission_denied', 'cancelled'])(
  'Reveal location reports failures except cancellation: %s',
  async (errorCode) => {
    const { options, menu } = setup();
    const revealPath = vi.fn().mockResolvedValue({ ok: false, errorCode, error: 'Cannot reveal' });
    window.api = { fsLocal: { revealPath } } as unknown as Window['api'];
    await menu('a')(file).find((item) => item.label === 'paneMenu.revealLocation.windows')!
      .onClick!();
    if (errorCode === 'cancelled') expect(options.reportError).not.toHaveBeenCalled();
    else
      expect(options.reportError).toHaveBeenCalledExactlyOnceWith({
        code: errorCode,
        message: 'Cannot reveal',
      });
  },
);

test.each([
  ['Windows NT 10.0', 'Show in File Explorer', ru.paneMenu.revealLocation.windows],
  ['Macintosh; Intel Mac OS X', 'Show in Finder', ru.paneMenu.revealLocation.macos],
  ['X11; Linux x86_64', 'Open containing folder', ru.paneMenu.revealLocation.linux],
])('the location menu label follows the host OS: %s', async (agent, english, russian) => {
  const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent);
  try {
    const { options } = setup();
    const translator = i18next.createInstance();
    await translator.init({
      lng: 'en',
      resources: { en: { translation: en }, ru: { translation: ru } },
    });
    options.t = (key) => translator.t(key);
    expect(shape(actions(options).buildPaneMenu('a')(file))).toContain(english);
    await translator.changeLanguage('ru');
    expect(shape(actions(options).buildPaneMenu('a')(file))).toContain(russian);
  } finally {
    userAgent.mockRestore();
  }
});

test('Rename in the menu starts the rename the pane handed over', () => {
  const { menu } = setup();
  const rename = vi.fn();
  const item = menu('a')(file, { rename }).find((entry) => entry.label === 'filePane.rename')!;
  expect(item.shortcut).toBe('F2');
  item.onClick!();
  expect(rename).toHaveBeenCalledOnce();
});

test('empty-pane actions are disabled for disconnected servers and route to the correct pane', () => {
  const { tab, options, menu } = setup();
  tab.panes.b.status = 'idle';
  expect(menu('b')(null).every((item) => item.separator || item.disabled)).toBe(true);
  const items = menu('a')(null);
  for (const item of items) item.onClick?.();
  expect(options.setNewFolderTarget).toHaveBeenCalledWith('a');
  expect(options.setNewFileTarget).toHaveBeenCalledWith('a');
  expect(options.refreshPane).toHaveBeenCalledWith('a', 'C:\\source');
});

test.each(['a', 'b'] as const)(
  'copy from pane %s delegates approval and execution to transfers',
  (id) => {
    const { options, menu, tab } = setup();
    const label = id === 'a' ? 'paneMenu.uploadToOtherPane' : 'paneMenu.downloadToOtherPane';
    menu(id)(file).find((item) => item.label === label)!.onClick!();
    const other = id === 'a' ? 'b' : 'a';
    expect(options.copyEntries).toHaveBeenCalledWith(
      expect.objectContaining({
        sourcePane: tab.panes[id],
        targetPane: tab.panes[other],
        names: ['file.txt'],
        move: false,
      }),
    );
    options.copyEntries.mock.calls[0]![0].refreshTarget();
    expect(options.refreshPaneIfAt).toHaveBeenCalledWith(other, tab.panes[other].path);
  },
);

test.each([
  ['local', 'local', 'paneMenu.copyToOtherPane'],
  ['local', 'remote', 'paneMenu.uploadToOtherPane'],
  ['remote', 'local', 'paneMenu.downloadToOtherPane'],
  ['remote', 'remote', 'paneMenu.copyToOtherPane'],
] as const)(
  'send-to-other-pane label matches source/target kinds (%s -> %s)',
  (sourceKind, targetKind, expectedLabel) => {
    const { tab, menu } = setup();
    tab.panes.a.kind = sourceKind;
    tab.panes.b.kind = targetKind;
    expect(menu('a')(file).some((entry) => entry.label === expectedLabel)).toBe(true);
  },
);

test('remote-to-remote copies are labelled correctly and unavailable transfers are disabled', () => {
  const { tab, options, menu } = setup();
  tab.panes.a.kind = 'remote';
  options.canCopyBetween.mockReturnValue(false);
  const item = menu('b')(file).find((entry) => entry.label === 'paneMenu.copyToOtherPane')!;
  expect(item.disabled).toBe(true);
});

test.each([false, true])(
  'deletion targets the selection only if the clicked entry belongs to it (permanent: %s)',
  (permanent) => {
    const { tab, options, menu } = setup();
    tab.panes.a.selected = new Set(['file.txt', 'another.txt']);
    const items = menu('a')(file, { permanent });
    items.find((item) => item.danger)!.onClick!();
    expect(options.deletePaneSelected).toHaveBeenCalledWith('a', 'tab', permanent);
    expect(options.deletePaneEntry).not.toHaveBeenCalled();
    const outside = { ...file, name: 'outside.txt' };
    menu('a')(outside, { permanent }).find((item) => item.danger)!.onClick!();
    expect(options.deletePaneEntry).toHaveBeenCalledWith('a', outside, 'tab', permanent);
  },
);

test('move destinations preserve display order and exclude selected folders', () => {
  const { tab, options, menu } = setup();
  const directory = { name: 'selected-folder', isDirectory: true };
  tab.panes.a.selected = new Set(['file.txt', 'selected-folder']);
  const items = menu('a')(directory, { folderOrder: ['z', 'selected-folder', 'a'] });
  items.find((item) => item.label === 'paneMenu.moveTo')!.onClick!();
  expect(options.setMoveToTarget).toHaveBeenCalledWith({
    id: 'a',
    names: ['file.txt', 'selected-folder'],
    folders: ['z', 'a'],
  });
  items.find((item) => item.label === 'paneMenu.open')!.onClick!();
  expect(options.navigatePane).toHaveBeenCalledWith('a', 'C:\\source\\selected-folder');
  expect(menu('a')(directory).find((item) => item.label === 'paneMenu.moveTo')!.disabled).toBe(
    true,
  );
});

test('Properties targets a single local or remote folder and is absent on files or multi-selection', () => {
  const { tab, options, menu } = setup();
  const folder: FileEntry = {
    name: 'project',
    isDirectory: true,
    modifiedAt: '2026-09-01T10:00:00Z',
    permissions: 'drwxr-xr-x',
  };

  // Single local folder opens Properties with a local target snapshot.
  const localProps = menu('a')(folder).find((item) => item.label === 'paneMenu.properties');
  expect(localProps).toBeDefined();
  expect(localProps!.disabled).toBe(false);
  localProps!.onClick!();
  expect(options.setFolderPropertiesTarget).toHaveBeenLastCalledWith({
    kind: 'local',
    name: 'project',
    path: 'C:\\source\\project',
    connectionId: null,
    modifiedAt: '2026-09-01T10:00:00Z',
    permissions: 'drwxr-xr-x',
  });

  // Single remote SFTP folder places Calculate size and Properties after Permissions in the trailing group.
  tab.panes.b.form.protocol = 'sftp';
  const remoteShape = shape(menu('b')(folder));
  expect(remoteShape.slice(-4)).toEqual([
    '-',
    'paneMenu.permissions',
    'paneMenu.calculateSize',
    'paneMenu.properties',
  ]);
  const remoteProps = menu('b')(folder).find((item) => item.label === 'paneMenu.properties')!;
  expect(remoteProps.disabled).toBe(false);
  remoteProps.onClick!();
  expect(options.setFolderPropertiesTarget).toHaveBeenLastCalledWith({
    kind: 'remote',
    name: 'project',
    path: '/target/project',
    connectionId: 'session',
    modifiedAt: '2026-09-01T10:00:00Z',
    permissions: 'drwxr-xr-x',
  });

  // Disconnected remote folder disables Properties.
  tab.panes.b.status = 'idle';
  expect(menu('b')(folder).find((item) => item.label === 'paneMenu.properties')!.disabled).toBe(
    true,
  );

  // Plain files and multi-selections do not show folder Properties.
  expect(menu('a')(file).some((item) => item.label === 'paneMenu.properties')).toBe(false);
  tab.panes.a.selected = new Set(['project', 'file.txt']);
  expect(menu('a')(folder).some((item) => item.label === 'paneMenu.properties')).toBe(false);
});

test('Calculate size targets folders in single or multi-selection and switches to cancel while counting', () => {
  const { tab, options, menu } = setup();
  const alpha: FileEntry = { name: 'alpha', isDirectory: true };
  const beta: FileEntry = { name: 'beta', isDirectory: true };
  tab.panes.a.entries = [alpha, beta, file];

  // Single folder triggers calculate for that folder.
  const singleItem = menu('a')(alpha).find((item) => item.label === 'paneMenu.calculateSize')!;
  expect(singleItem.disabled).toBe(false);
  singleItem.onClick!();
  expect(options.folderSizes.calculate).toHaveBeenLastCalledWith('a', ['alpha']);

  // Multi-selection containing folders and a file calculates only the folders, even when right-clicking the file.
  tab.panes.a.selected = new Set(['alpha', 'beta', 'file.txt']);
  const multiItem = menu('a')(file).find((item) => item.label === 'paneMenu.calculateSize')!;
  expect(multiItem.disabled).toBe(false);
  multiItem.onClick!();
  expect(options.folderSizes.calculate).toHaveBeenLastCalledWith('a', ['alpha', 'beta']);

  // Plain file or file-only multi-selection hides Calculate size.
  tab.panes.a.selected = new Set();
  expect(menu('a')(file).some((item) => item.label === 'paneMenu.calculateSize')).toBe(false);
  tab.panes.a.entries = [file, { name: 'other.txt', isDirectory: false }];
  tab.panes.a.selected = new Set(['file.txt', 'other.txt']);
  expect(menu('a')(file).some((item) => item.label === 'paneMenu.calculateSize')).toBe(false);

  // Disconnected remote folder disables Calculate size.
  tab.panes.b.status = 'idle';
  expect(menu('b')(alpha).find((item) => item.label === 'paneMenu.calculateSize')!.disabled).toBe(
    true,
  );

  // Active calculation switches the label to Stop calculating size and invokes cancel.
  tab.panes.a.entries = [alpha, beta];
  tab.panes.a.selected = new Set(['alpha', 'beta']);
  options.folderSizes.isAnyCounting.mockReturnValue(true);
  const cancelItem = menu('a')(alpha).find(
    (item) => item.label === 'paneMenu.cancelCalculateSize',
  )!;
  expect(cancelItem).toBeDefined();
  cancelItem.onClick!();
  expect(options.folderSizes.cancel).toHaveBeenLastCalledWith('a', ['alpha', 'beta']);
});

test('SFTP permissions and open-with retain the entry and its original session', () => {
  const { tab, options, menu } = setup();
  tab.panes.b.form.protocol = 'sftp';
  const entry = { ...file, permissions: 'rwxr-x---' };
  const items = menu('b')(entry);
  items.find((item) => item.label === 'paneMenu.permissions')!.onClick!();
  expect(options.setChmodTarget).toHaveBeenCalledWith({ id: 'b', entry, mode: '750' });
  items
    .find((item) => item.label === 'paneMenu.openWith')!
    .submenu!.find((item) => item.label === 'paneMenu.openWithSubmenu.other')!.onClick!();
  expect(options.setOpenWithTarget).toHaveBeenCalledWith({
    path: '/target/file.txt',
    choose: true,
    size: 42,
    connectionId: 'session',
    paneId: 'b',
    tabId: 'tab',
  });
  tab.panes.b.connectionId = null;
  const disconnected = menu('b')(entry).find((item) => item.label === 'paneMenu.openWith')!;
  expect(disconnected.disabled).toBe(true);
  disconnected.submenu!.find((item) => item.label === 'paneMenu.openWithSubmenu.other')!.onClick!();
  expect(options.setOpenWithTarget).toHaveBeenCalledOnce();
});

test('Open on a remote file opens it with the default program, without asking', () => {
  const { options, menu } = setup();
  const items = menu('b')(file);
  const labels = items.map((item) => item.label);
  expect(labels.indexOf('paneMenu.open')).toBe(labels.indexOf('paneMenu.openWith') - 1);
  items.find((item) => item.label === 'paneMenu.open')!.onClick!();
  expect(options.setOpenWithTarget).toHaveBeenCalledWith({
    path: '/target/file.txt',
    size: 42,
    connectionId: 'session',
    paneId: 'b',
    tabId: 'tab',
  });
});

test('clipboard failures are reported and a missing clipboard leaves the menu usable', async () => {
  const { options, menu } = setup();
  const failure = new Error('clipboard denied');
  const sink = vi.fn();
  const dispose = setAsyncFailureSink(sink);
  try {
    options.clipboard.writeText.mockRejectedValueOnce(failure);
    await menu('a')(file).find((item) => item.label === 'paneMenu.copyPath')!.onClick!();
    expect(options.clipboard.writeText).toHaveBeenCalledWith('C:\\source\\file.txt');
    expect(sink).toHaveBeenCalledWith(failure);
    const noClipboard = actions(options, null).buildPaneMenu('a')(file);
    expect(() =>
      noClipboard.find((item) => item.label === 'paneMenu.copyPath')!.onClick!(),
    ).not.toThrow();
  } finally {
    dispose();
  }
});

test('Shift on this computer turns Delete into Delete permanently; a server has no bin to skip', () => {
  const { tab, menu } = setup();
  const deleteLabel = (pane: 'a' | 'b', permanent: boolean) =>
    menu(pane)(file, { permanent }).find((item) => item.danger)!.label;
  expect(deleteLabel('a', false)).toBe('paneMenu.delete');
  expect(deleteLabel('a', true)).toBe('paneMenu.deletePermanently');
  tab.panes.a.selected = new Set(['file.txt', 'another.txt']);
  expect(deleteLabel('a', false)).toBe('paneMenu.deleteSelected');
  expect(deleteLabel('a', true)).toBe('paneMenu.deleteSelectedPermanently');
  expect(deleteLabel('b', true)).toBe('paneMenu.delete');
});

test('on macOS, Open with creates a Finder-like submenu with default app, other apps, and Other...', async () => {
  const ua = vi
    .spyOn(navigator, 'userAgent', 'get')
    .mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
  try {
    setOpenWithCandidatesForTest('txt', [
      { name: 'TextEdit', path: '/System/Applications/TextEdit.app', isDefault: true },
      {
        name: 'Visual Studio Code',
        path: '/Applications/Visual Studio Code.app',
        isDefault: false,
      },
    ]);

    const { options, menu } = setup();
    const items = menu('b')(file);
    const openWithItem = items.find((item) => item.label === 'paneMenu.openWith');
    expect(openWithItem).toBeDefined();
    expect(openWithItem?.disabled).toBeFalsy();
    expect(openWithItem?.submenu).toBeDefined();

    const submenu = openWithItem!.submenu!;
    expect(submenu.map((s) => (s.separator ? '-' : s.label))).toEqual([
      'paneMenu.openWithSubmenu.default',
      '-',
      'Visual Studio Code',
      '-',
      'paneMenu.openWithSubmenu.other',
    ]);

    // Clicking default app
    submenu[0]!.onClick!();
    expect(options.setOpenWithTarget).toHaveBeenCalledWith({
      path: '/target/file.txt',
      application: '/System/Applications/TextEdit.app',
      size: 42,
      connectionId: 'session',
      paneId: 'b',
      tabId: 'tab',
    });

    // Clicking other app
    submenu[2]!.onClick!();
    expect(options.setOpenWithTarget).toHaveBeenCalledWith({
      path: '/target/file.txt',
      application: '/Applications/Visual Studio Code.app',
      size: 42,
      connectionId: 'session',
      paneId: 'b',
      tabId: 'tab',
    });

    submenu.find((item) => item.label === 'paneMenu.openWithSubmenu.other')!.onClick!();
    expect(options.setOpenWithTarget).toHaveBeenLastCalledWith({
      path: '/target/file.txt',
      choose: true,
      size: 42,
      connectionId: 'session',
      paneId: 'b',
      tabId: 'tab',
    });
  } finally {
    clearOpenWithCandidatesForTest();
    ua.mockRestore();
  }
});

test('on macOS, Open with submenu contains only Other... when no candidates are cached', () => {
  const ua = vi
    .spyOn(navigator, 'userAgent', 'get')
    .mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
  try {
    clearOpenWithCandidatesForTest();
    const { menu } = setup();
    const items = menu('b')(file);
    const openWithItem = items.find((item) => item.label === 'paneMenu.openWith');
    expect(openWithItem).toBeDefined();
    expect(openWithItem?.submenu).toEqual([
      {
        label: 'paneMenu.openWithSubmenu.other',
        onClick: expect.any(Function),
      },
    ]);
  } finally {
    ua.mockRestore();
  }
});

test('on macOS, Open with item is disabled when remote pane is disconnected', () => {
  const ua = vi
    .spyOn(navigator, 'userAgent', 'get')
    .mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
  try {
    const { tab, menu } = setup();
    tab.panes.b.connectionId = null;
    const items = menu('b')(file);
    const openWithItem = items.find((item) => item.label === 'paneMenu.openWith');
    expect(openWithItem?.disabled).toBe(true);
  } finally {
    ua.mockRestore();
  }
});
