import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { usePanes } from '../../../src/features/file-browser/usePanes.ts';
import { initialForm } from '../../../src/features/file-browser/panes/paneModel.ts';
import { terminalStore } from '../../../src/features/terminal/index.ts';
import {
  resetTransfersStoreForTests,
  setTransfersStore,
} from '../../../src/features/transfers/transferStore.ts';
import type { CommandResult } from '../../../src/platform/ipcContracts.ts';
import type { FileEntry } from '../../../src/shared/paneContracts.ts';
import type { ManagedSite } from '../../../src/shared/siteContracts.ts';
import { persistSetting } from '../../../src/platform/persistSetting.ts';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  // A message that names something shows the name, so a test can see it.
  useTranslation: () => ({
    t: (key: string, params?: { name?: string }) => (params?.name ? `${key}: ${params.name}` : key),
  }),
}));

function backend() {
  return {
    fsLocal: {
      list: vi.fn(
        async (
          path = 'C:\\home',
        ): Promise<{
          ok: boolean;
          path?: string;
          entries: FileEntry[];
          errorCode?: string;
          error?: string;
        }> => ({ ok: true, path, entries: [] }),
      ),
      mkdir: vi.fn().mockResolvedValue({ ok: true }),
      createFile: vi.fn().mockResolvedValue({ ok: true }),
      delete: vi.fn().mockResolvedValue({ ok: true }),
      rename: vi.fn().mockResolvedValue({ ok: true }),
      selectDir: vi.fn().mockResolvedValue('C:\\chosen'),
      homedir: vi.fn().mockResolvedValue('C:\\home'),
    },
    session: {
      connect: vi.fn().mockResolvedValue({ ok: true }),
      disconnect: vi.fn().mockResolvedValue({ ok: true }),
      cancelConnect: vi.fn().mockResolvedValue({ ok: true }),
      trustHostKey: vi.fn().mockResolvedValue({ ok: true }),
      list: vi.fn().mockResolvedValue({ ok: true, entries: [] }),
      mkdir: vi.fn().mockResolvedValue({ ok: true }),
      createFile: vi.fn().mockResolvedValue({ ok: true }),
      delete: vi.fn().mockResolvedValue({ ok: true }),
      rename: vi.fn().mockResolvedValue({ ok: true }),
    },
    settings: {
      get: vi.fn().mockResolvedValue({ saveSessionOnExit: false }),
      set: vi.fn().mockResolvedValue({ ok: true }),
    },
    tabs: {
      get: vi.fn().mockResolvedValue(null),
      clear: vi.fn().mockResolvedValue({ ok: true }),
      set: vi.fn().mockResolvedValue({ ok: true }),
    },
    sites: { list: vi.fn().mockResolvedValue([]) },
    transfer: { onProgress: vi.fn(() => () => {}) },
  };
}
let client: ReturnType<typeof backend>;
beforeEach(() => {
  resetTransfersStoreForTests();
  let nextId = 0;
  vi.spyOn(crypto, 'randomUUID').mockImplementation(
    () => `00000000-0000-0000-0000-${String(++nextId).padStart(12, '0')}`,
  );
  client = backend();
  window.api = client as unknown as Window['api'];
});
afterEach(async () => {
  cleanup();
  // The shared teardown removes window.api after this hook.
  await persistSetting.flush();
  resetTransfersStoreForTests();
});

async function open() {
  const options = {
    reportError: vi.fn(),
    setErrorMessage: vi.fn(),
    requestConfirm: vi.fn(),
    connectTimeout: 30,
    paneOrientation: 'horizontal' as const,
    ftpActiveMode: false,
    saveSessionOnExit: false,
    defaultLocalPath: 'C:\\home',
    showHiddenFiles: true,
    onVaultUnlockRequired: vi.fn(),
    stopTransfersForConnection: vi.fn().mockResolvedValue(undefined),
    sites: [] as ManagedSite[],
  };
  const hook = renderHook(() => usePanes(options));
  await waitFor(() => expect(hook.result.current.panes.a.path).toBe('C:\\home'));
  return { ...hook, options };
}
const file = (name: string, isDirectory = false): FileEntry => ({ name, isDirectory });

test('teardown saves pending recent sites before removing the test API', async ({
  onTestFinished,
}) => {
  const { result, unmount } = await open();
  const settings = client.settings;
  vi.useFakeTimers();
  onTestFinished(async () => {
    try {
      await vi.runAllTimersAsync();
      expect(persistSetting.status()).toEqual({ pending: false, writing: false });
      expect(settings.set).toHaveBeenCalledExactlyOnceWith({ recentSiteIds: ['pending-site'] });
      expect(window.api).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  await act(async () =>
    result.current.connectSavedSite({ id: 'pending-site', name: 'Pending', host: 'example' }),
  );
  unmount();
  expect(persistSetting.status()).toEqual({ pending: true, writing: false });
  expect(settings.set).not.toHaveBeenCalled();
});

test('navigation commits successful history and preserves it when a listing fails', async () => {
  const { result, options } = await open();
  await act(async () => result.current.navigatePane('a', 'C:\\first'));
  await act(async () => result.current.navigatePane('a', 'C:\\second'));
  expect(result.current.panes.a.history).toEqual(['C:\\home', 'C:\\first']);
  await act(async () => result.current.goPaneBack('a'));
  expect(result.current.panes.a.path).toBe('C:\\first');
  expect(result.current.panes.a.future).toEqual(['C:\\second']);
  await act(async () => result.current.goPaneForward('a'));
  expect(result.current.panes.a.path).toBe('C:\\second');
  client.fsLocal.list.mockResolvedValueOnce({
    ok: false,
    errorCode: 'notFound',
    path: 'C:\\missing',
    entries: [],
  });
  await act(async () => result.current.navigatePane('a', 'C:\\missing'));
  expect(result.current.panes.a.path).toBe('C:\\second');
  expect(result.current.panes.a.history).toEqual(['C:\\home', 'C:\\first']);
  expect(result.current.panes.a.errorMessage).not.toBe('');
  expect(result.current.panes.b.errorMessage).toBe('');
  expect(options.reportError).not.toHaveBeenCalled();
  await act(async () => result.current.paneParent('a'));
  expect(result.current.panes.a.path).toBe('C:\\');
  expect(result.current.crumbsFor(result.current.panes.a)).toEqual([{ label: 'C:', path: 'C:\\' }]);
});

test('rapid directory opens descend from the completed listing instead of its old path', async () => {
  const { result } = await open();
  let finish!: (_value: { ok: boolean; path: string; entries: FileEntry[] }) => void;
  client.fsLocal.list.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  act(() => result.current.openDirectory('a', 'outer'));
  act(() => result.current.openDirectory('a', 'inner'));
  await act(async () => finish({ ok: true, path: 'C:\\home\\outer', entries: [] }));
  expect(result.current.panes.a.path).toBe('C:\\home\\outer\\inner');
});

test('sync browsing mirrors paths inside its anchors and stops when both panes become local', async () => {
  const { result } = await open();
  await act(async () => result.current.connectPane('b', { ...initialForm, host: 'example' })());
  act(() => result.current.toggleSync());
  await act(async () => result.current.navigatePane('a', 'C:\\home\\nested'));
  expect(result.current.panes.b.path).toBe('/nested');
  const calls = client.session.list.mock.calls.length;
  await act(async () => result.current.navigatePane('a', 'D:\\outside'));
  expect(client.session.list).toHaveBeenCalledTimes(calls);
  await act(async () => result.current.switchPaneToLocal('b', undefined, 'D:\\local'));
  expect(result.current.syncBrowsing).toBe(false);
  expect(result.current.syncEligible).toBe(false);
});

test('closing and reopening tabs preserves paths but refreshes their directory contents', async () => {
  const { result } = await open();
  const first = result.current.activeTabId;
  act(() => result.current.closeTab(first));
  expect(result.current.tabs).toHaveLength(1);
  await act(async () => result.current.openNewTab());
  const second = result.current.activeTabId;
  await act(async () => result.current.navigatePane('a', 'C:\\work'));
  act(() => result.current.closeTab(second));
  expect(result.current.activeTabId).toBe(first);
  expect(result.current.canReopenClosedTab).toBe(true);
  await act(async () => result.current.reopenClosedTab());
  expect(result.current.tabs).toHaveLength(2);
  expect(result.current.activeTabId).not.toBe(second);
  expect(result.current.panes.a.path).toBe('C:\\work');
  expect(result.current.canReopenClosedTab).toBe(false);
});

test('closing an active transfer tab waits for confirmation and settles work before disconnecting', async () => {
  const { result, options } = await open();
  await act(async () => result.current.openNewTab());
  await act(async () => result.current.connectPane('b', { ...initialForm, host: 'server' })());
  const connectionId = result.current.panes.b.connectionId!;
  setTransfersStore({
    upload: {
      id: 'upload',
      name: 'a.txt',
      status: 'progress',
      bytes: 0,
      startedAt: 0,
      direction: 'up',
      protocol: 'ftp',
      connectionId,
      localFile: 'C:\\a.txt',
      remoteTarget: '/a.txt',
    },
  });
  act(() => result.current.closeTab(result.current.activeTabId));
  expect(result.current.tabs).toHaveLength(2);
  expect(client.session.disconnect).not.toHaveBeenCalled();
  let settled!: () => void;
  options.stopTransfersForConnection.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        settled = resolve;
      }),
  );
  act(() => {
    options.requestConfirm.mock.calls[0]![1]();
  });
  expect(result.current.tabs).toHaveLength(1);
  expect(options.stopTransfersForConnection).toHaveBeenCalledWith(connectionId);
  expect(client.session.disconnect).not.toHaveBeenCalled();
  await act(async () => settled());
  expect(client.session.disconnect).toHaveBeenCalledWith(connectionId);
  await act(async () => result.current.reopenClosedTab());
  expect(result.current.panes.b.status).toBe('connected');
  expect(result.current.panes.b.connectionId).not.toBe(connectionId);
});

test.each(['ftp', 'ftps', 'sftp', 'webdav'] as const)(
  '%s becomes connected only after its first listing succeeds',
  async (protocol) => {
    const { result } = await open();
    await act(async () =>
      result.current.connectPane('b', {
        ...initialForm,
        protocol,
        host: 'example',
        port: '22',
        webdavUrl: 'https://example/dav',
      })(),
    );
    expect(result.current.panes.b.status).toBe('connected');
    expect(client.session.connect).toHaveBeenCalledWith(
      result.current.panes.b.connectionId,
      expect.objectContaining({
        kind: 'direct',
        server: expect.objectContaining({ protocol, port: 22 }),
      }),
      expect.anything(),
    );
    expect(result.current.canCopyBetween(result.current.panes.a, result.current.panes.b)).toBe(
      true,
    );
    await act(async () => result.current.disconnectPane('b'));
    expect(result.current.panes.b.status).toBe('idle');
    expect(result.current.canCopyBetween(result.current.panes.a, result.current.panes.b)).toBe(
      false,
    );
    expect(result.current.canCopyBetween(result.current.panes.b, result.current.panes.a)).toBe(
      false,
    );
  },
);

test.each(['example/dav', 'file:///C:/dav'])(
  'invalid WebDAV URL %s never opens a session',
  async (webdavUrl) => {
    const { result } = await open();
    await act(async () =>
      result.current.connectPane('b', { ...initialForm, protocol: 'webdav', webdavUrl })(),
    );
    expect(client.session.connect).not.toHaveBeenCalled();
    expect(result.current.panes.b.status).toBe('error');
  },
);

test('failed initial listing closes the half-open connection and leaves no usable remote pane', async () => {
  const { result } = await open();
  client.session.list.mockResolvedValueOnce({
    ok: false,
    errorCode: 'permissionDenied',
    error: 'Denied',
    entries: [],
  });
  await act(async () => result.current.connectPane('b', { ...initialForm, host: 'example' })());
  expect(result.current.panes.b.status).toBe('error');
  expect(client.session.disconnect).toHaveBeenCalledWith(result.current.panes.b.connectionId);
});

test('cancelling an in-flight connection discards and disconnects its late successful reply', async () => {
  const { result } = await open();
  let finish!: (_value: CommandResult) => void;
  client.session.connect.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.connectPane('b', { ...initialForm, host: 'example' })();
  });
  const id = result.current.panes.b.connectionId;
  act(() => result.current.cancelConnectPane('b'));
  await act(async () => {
    finish({ ok: true });
    await pending;
  });
  expect(result.current.panes.b.status).toBe('idle');
  expect(client.session.cancelConnect).toHaveBeenCalledWith(id);
  expect(client.session.disconnect).toHaveBeenCalledWith(id);
  expect(client.session.list).not.toHaveBeenCalled();
});

test('a locked vault offers a retry that reconnects the same bookmark and folder', async () => {
  const { result, options } = await open();
  client.session.connect.mockResolvedValueOnce({ ok: false, errorCode: 'vaultLocked' });
  await act(async () =>
    result.current.connectSavedSite({
      id: 'saved',
      name: 'Server',
      host: 'example',
      remotePath: '/saved',
    }),
  );
  expect(result.current.panes.b.status).toBe('idle');
  expect(options.onVaultUnlockRequired).toHaveBeenCalledOnce();
  await act(async () => options.onVaultUnlockRequired.mock.calls[0]![0]());
  expect(result.current.panes.b.path).toBe('/saved');
  expect(result.current.recentSiteIds).toEqual(['saved']);
  expect(client.session.connect).toHaveBeenLastCalledWith(
    expect.any(String),
    { kind: 'savedSite', siteId: 'saved' },
    expect.anything(),
  );
  act(() => result.current.setPaneForm('b', { ...initialForm, host: 'manual' }));
  expect(result.current.panes.b.siteId).toBeNull();
  expect(result.current.panes.b.siteLabel).toBe('');
});

test('replacing a connected bookmark asks before disconnecting; local bookmarks preserve Back', async () => {
  const { result, options } = await open();
  await act(async () => result.current.connectSavedSite({ id: 'one', name: 'One', host: 'one' }));
  act(() => result.current.connectSavedSite({ id: 'two', name: 'Two', host: 'two' }));
  expect(client.session.connect).toHaveBeenCalledOnce();
  expect(options.requestConfirm.mock.calls[0]![2]).toMatchObject({
    danger: true,
    defaultFocus: 'confirm',
  });
  await act(async () => options.requestConfirm.mock.calls[0]![1]());
  expect(result.current.panes.b.siteId).toBe('two');
  await act(async () =>
    result.current.connectSavedSite({
      id: 'local',
      kind: 'local',
      name: 'Work',
      localPath: 'C:\\work',
    }),
  );
  expect(result.current.panes.a.path).toBe('C:\\work');
  expect(result.current.panes.a.history).toEqual(['C:\\home']);
});

test('delete confirmation filters stale selections, preserves recycle policy and reports failures', async () => {
  const { result, options } = await open();
  act(() =>
    result.current.updatePane('a', {
      entries: [file('present')],
      selected: new Set(['present', 'stale']),
    }),
  );
  act(() => result.current.deletePaneSelected('a'));
  expect(client.fsLocal.delete).not.toHaveBeenCalled();
  client.fsLocal.delete.mockResolvedValueOnce({ ok: false, errorCode: 'permissionDenied' });
  await act(async () => options.requestConfirm.mock.calls[0]![1]());
  expect(client.fsLocal.delete).toHaveBeenCalledExactlyOnceWith('C:\\home\\present', false);
  expect(result.current.panes.a.errorMessage).not.toBe('');
  expect(result.current.panes.b.errorMessage).toBe('');
  expect(options.reportError).not.toHaveBeenCalled();
  act(() => result.current.deletePaneEntry('a', file('permanent'), undefined, true));
  await act(async () => options.requestConfirm.mock.calls[1]![1]());
  expect(client.fsLocal.delete).toHaveBeenLastCalledWith('C:\\home\\permanent', true);
  expect(result.current.panes.a.errorMessage).toBe('');
});

test('create and rename operations refresh the pane and never assume overwrite approval', async () => {
  const { result } = await open();
  const tab = result.current.activeTabId;
  await act(async () => result.current.submitNewFolder('folder', tab, 'a'));
  await act(async () => result.current.submitNewFile('new.txt', tab, 'a'));
  await act(async () => result.current.renamePaneEntry('a', file('old.txt'), 'new.txt'));
  expect(client.fsLocal.mkdir).toHaveBeenCalledWith('C:\\home\\folder');
  expect(client.fsLocal.createFile).toHaveBeenCalledWith('C:\\home\\new.txt');
  expect(client.fsLocal.rename).toHaveBeenNthCalledWith(
    1,
    'C:\\home\\old.txt',
    'C:\\home\\new.txt',
    false,
  );

  await act(async () => result.current.chooseLocalDir('a')());
  expect(result.current.panes.a.path).toBe('C:\\chosen');
  await act(async () => result.current.goPaneHome('a')());
  expect(result.current.panes.a.path).toBe('C:\\home');
});

test('remote create refuses a visible collision and rename retries only after overwrite confirmation', async () => {
  const { result, options } = await open();
  await act(async () => result.current.connectPane('b', { ...initialForm, host: 'example' })());
  const id = result.current.panes.b.connectionId;
  act(() => result.current.updatePane('b', { entries: [file('exists')] }));
  await act(async () => result.current.submitNewFile('exists', result.current.activeTabId, 'b'));
  expect(client.session.createFile).not.toHaveBeenCalled();
  expect(result.current.panes.b.errorMessage).toContain('exists');
  expect(result.current.panes.a.errorMessage).toBe('');
  expect(options.reportError).not.toHaveBeenCalled();
  client.session.rename.mockResolvedValueOnce({ ok: false, errorCode: 'alreadyExists' });
  await act(async () => result.current.renamePaneEntry('b', file('old'), 'exists'));
  expect(client.session.rename).toHaveBeenCalledExactlyOnceWith(id, '/old', '/exists', false);
  await act(async () => options.requestConfirm.mock.calls[0]![1]());
  expect(client.session.rename).toHaveBeenLastCalledWith(id, '/old', '/exists', true);
});

test('a local rename onto an existing file asks before replacing it; a folder is never replaced', async () => {
  const { result, options } = await open();
  const taken = { ok: false, errorCode: 'alreadyExists', error: 'taken' };
  act(() =>
    result.current.updatePane('a', {
      entries: [file('old'), file('exists'), file('folder', true)],
    }),
  );
  client.fsLocal.rename.mockResolvedValueOnce(taken);
  // Windows names differ by more than case, so "Exists" is the same entry.
  await act(async () => result.current.renamePaneEntry('a', file('old'), 'Exists'));
  expect(options.reportError).not.toHaveBeenCalled();
  await act(async () => options.requestConfirm.mock.calls[0]![1]());
  expect(client.fsLocal.rename).toHaveBeenLastCalledWith('C:\\home\\old', 'C:\\home\\Exists', true);

  client.fsLocal.rename.mockResolvedValueOnce(taken);
  await act(async () => result.current.renamePaneEntry('a', file('old'), 'folder'));
  expect(options.requestConfirm).toHaveBeenCalledOnce();
  expect(result.current.panes.a.errorMessage).not.toBe('');
  expect(result.current.panes.b.errorMessage).toBe('');
  expect(options.reportError).not.toHaveBeenCalled();
});

test('per-pane listing errors clear on refresh, while operation errors clear on operation success or navigation', async () => {
  const { result } = await open();
  const tab = result.current.activeTabId;

  client.fsLocal.list.mockResolvedValueOnce({
    ok: false,
    errorCode: 'permissionDenied',
    entries: [],
  });
  await act(async () => result.current.refreshPane('a', 'C:\\home'));
  expect(result.current.panes.a.errorMessage).not.toBe('');

  await act(async () => result.current.refreshPane('a', 'C:\\home'));
  expect(result.current.panes.a.errorMessage).toBe('');

  client.fsLocal.mkdir.mockResolvedValueOnce({ ok: false, errorCode: 'permissionDenied' });
  await act(async () => result.current.submitNewFolder('blocked', tab, 'a'));
  expect(result.current.panes.a.errorMessage).not.toBe('');
  expect(result.current.panes.b.errorMessage).toBe('');

  // Same-folder refresh keeps the operation error visible until resolved or navigated away.
  await act(async () => result.current.refreshPane('a', 'C:\\home'));
  expect(result.current.panes.a.errorMessage).not.toBe('');

  // A subsequent succeeding operation in the same folder clears the stale operation error.
  await act(async () => result.current.submitNewFolder('allowed', tab, 'a'));
  expect(result.current.panes.a.errorMessage).toBe('');

  // Navigating to another folder also clears an unresolved operation error.
  client.fsLocal.mkdir.mockResolvedValueOnce({ ok: false, errorCode: 'permissionDenied' });
  await act(async () => result.current.submitNewFolder('blocked-again', tab, 'a'));
  expect(result.current.panes.a.errorMessage).not.toBe('');

  await act(async () => result.current.navigatePane('a', 'C:\\other'));
  expect(result.current.panes.a.errorMessage).toBe('');
});

// The settings dialog previews these two before they are saved, so a connect
// takes whatever the caller passes on the render it starts from.
test('a connect sends the timeout and FTP mode of the latest render, and a bookmark starts in its folder', async () => {
  const { result, rerender, options } = await open();
  options.connectTimeout = 5000;
  options.ftpActiveMode = true;
  rerender();
  await act(async () =>
    result.current.siteConnectPane('b', {
      id: 'site-1',
      name: 'Bookmark',
      protocol: 'ftp',
      host: 'example',
      remotePath: '/start',
    }),
  );
  await waitFor(() => expect(result.current.panes.b.status).toBe('connected'));
  expect(client.session.connect).toHaveBeenCalledExactlyOnceWith(
    result.current.panes.b.connectionId,
    { kind: 'savedSite', siteId: 'site-1' },
    { timeoutMs: 5000, activeMode: true },
  );
  expect(client.session.list).toHaveBeenCalledWith(result.current.panes.b.connectionId, '/start');
  expect(result.current.panes.b.path).toBe('/start');
});

test('turning off hidden files drops hidden selections across tabs while keeping visible ones', async () => {
  const { result, rerender, options } = await open();
  const firstTabId = result.current.activeTabId;
  act(() =>
    result.current.updatePane('a', {
      entries: [
        { name: 'Users', isDirectory: true, isHidden: false },
        { name: 'private', isDirectory: true, isHidden: true },
        { name: '.env', isDirectory: false },
      ],
      selected: new Set(['Users', 'private', '.env']),
    }),
  );
  act(() => result.current.openNewTab());
  act(() =>
    result.current.updatePane('a', {
      entries: [{ name: '.secret', isDirectory: false }],
      selected: new Set(['.secret']),
    }),
  );

  options.showHiddenFiles = false;
  rerender();

  expect([...result.current.panes.a.selected]).toEqual([]);
  const firstTab = result.current.tabs.find((tab) => tab.id === firstTabId);
  expect([...(firstTab?.panes.a.selected ?? [])]).toEqual(['Users']);
});
test('reopenClosedTab opens the integrated terminal for SFTP bookmarks with openTerminalOnConnect', async () => {
  const openSpy = vi.spyOn(terminalStore, 'open').mockResolvedValue(undefined);
  try {
    const sftpSite = {
      id: 'sftp-term',
      name: 'Shell Box',
      protocol: 'sftp' as const,
      host: 'shell.example.test',
      port: 22,
      user: 'ops',
      openTerminalOnConnect: true,
    };
    const { result, options, rerender } = await open();
    options.sites = [sftpSite];
    rerender();
    act(() => result.current.openNewTab());
    const tabToClose = result.current.activeTabId;
    await act(async () => result.current.siteConnectPane('b', sftpSite));
    await waitFor(() => expect(result.current.panes.b.status).toBe('connected'));
    openSpy.mockClear();

    act(() => result.current.closeTab(tabToClose));
    await act(async () => result.current.reopenClosedTab());
    await waitFor(() => expect(result.current.panes.b.status).toBe('connected'));
    expect(openSpy).toHaveBeenCalledExactlyOnceWith(result.current.panes.b.connectionId);
  } finally {
    openSpy.mockRestore();
  }
});
test('confirming closeTab preserves parallel tab updates and tears down connections opened meanwhile', async () => {
  const { result, options } = await open();
  const firstTabId = result.current.activeTabId;
  await act(async () => result.current.openNewTab());
  const secondTabId = result.current.activeTabId;
  await act(async () => result.current.connectPane('b', { ...initialForm, host: 'server-b' })());
  const connB = result.current.panes.b.connectionId!;
  setTransfersStore({
    upload: {
      id: 'upload',
      name: 'a.txt',
      status: 'progress',
      bytes: 0,
      startedAt: 0,
      direction: 'up',
      protocol: 'ftp',
      connectionId: connB,
      localFile: 'C:\\a.txt',
      remoteTarget: '/a.txt',
    },
  });

  act(() => result.current.closeTab(secondTabId));
  expect(options.requestConfirm).toHaveBeenCalledOnce();

  // Parallel changes while the confirmation dialog is open:
  // 1) update pane in tab 1, 2) connect pane A in tab 2, 3) open & focus tab 3.
  await act(async () => result.current.navigatePane('a', 'C:\\updated', undefined, firstTabId));
  await act(async () =>
    result.current.connectPane('a', { ...initialForm, host: 'server-a' }, undefined, secondTabId)(),
  );
  const connA = result.current.tabs.find((tab) => tab.id === secondTabId)!.panes.a.connectionId!;
  await act(async () => result.current.openNewTab());
  const thirdTabId = result.current.activeTabId;

  await act(async () => {
    options.requestConfirm.mock.calls[0]![1]();
    // Repeated invocation of the same confirmation callback is a no-op.
    options.requestConfirm.mock.calls[0]![1]();
  });

  expect(result.current.tabs.map((tab) => tab.id)).toEqual([firstTabId, thirdTabId]);
  expect(result.current.activeTabId).toBe(thirdTabId);
  expect(result.current.tabs.find((tab) => tab.id === firstTabId)?.panes.a.path).toBe(
    'C:\\updated',
  );
  expect(options.stopTransfersForConnection).toHaveBeenCalledTimes(2);
  expect(options.stopTransfersForConnection).toHaveBeenCalledWith(connA);
  expect(options.stopTransfersForConnection).toHaveBeenCalledWith(connB);
  expect(client.session.disconnect).toHaveBeenCalledTimes(2);
  expect(client.session.disconnect).toHaveBeenCalledWith(connA);
  expect(client.session.disconnect).toHaveBeenCalledWith(connB);
});

test('confirming closeTab does not close the last remaining tab when other tabs closed meanwhile', async () => {
  const { result, options } = await open();
  const firstTabId = result.current.activeTabId;
  await act(async () => result.current.openNewTab());
  const secondTabId = result.current.activeTabId;
  await act(async () => result.current.connectPane('b', { ...initialForm, host: 'server' })());
  const connectionId = result.current.panes.b.connectionId!;
  setTransfersStore({
    upload: {
      id: 'upload',
      name: 'a.txt',
      status: 'progress',
      bytes: 0,
      startedAt: 0,
      direction: 'up',
      protocol: 'ftp',
      connectionId,
      localFile: 'C:\\a.txt',
      remoteTarget: '/a.txt',
    },
  });

  act(() => result.current.closeTab(secondTabId));
  expect(options.requestConfirm).toHaveBeenCalledOnce();

  // First tab closes before the dialog is confirmed, leaving secondTabId as the only tab.
  act(() => result.current.closeTab(firstTabId));
  expect(result.current.tabs.map((tab) => tab.id)).toEqual([secondTabId]);

  await act(async () => options.requestConfirm.mock.calls[0]![1]());

  expect(result.current.tabs.map((tab) => tab.id)).toEqual([secondTabId]);
  expect(options.stopTransfersForConnection).not.toHaveBeenCalled();
  expect(client.session.disconnect).not.toHaveBeenCalled();
});

test('handleRemoteListingFailed drops green status when no transfers run and flags browseUnavailable when transfers continue', async () => {
  const { result } = await open();
  await act(async () => result.current.connectPane('b', { ...initialForm, host: 'server' })());
  const connectionId = result.current.panes.b.connectionId!;
  expect(result.current.panes.b.status).toBe('connected');

  // Non-connection-loss error leaves pane connected.
  act(() => {
    result.current.handleRemoteListingFailed(connectionId, {
      ok: false,
      errorCode: 'permissionDenied',
      error: 'Denied',
    });
  });
  expect(result.current.panes.b.status).toBe('connected');
  expect(result.current.panes.b.browseUnavailable).toBeFalsy();

  // Unrelated connectionId is ignored.
  act(() => {
    result.current.handleRemoteListingFailed('other-conn', {
      ok: false,
      errorCode: 'connectionLost',
      error: 'Closed',
    });
  });
  expect(result.current.panes.b.status).toBe('connected');

  // While another transfer runs on connectionId, pane stays connected with browseUnavailable.
  setTransfersStore({
    active1: {
      id: 'active1',
      name: 'a.bin',
      status: 'progress',
      bytes: 10,
      startedAt: 0,
      direction: 'up',
      protocol: 'ftp',
      connectionId,
      localFile: 'C:\\a.bin',
      remoteTarget: '/a.bin',
    },
  });
  act(() => {
    result.current.handleRemoteListingFailed(connectionId, {
      ok: false,
      errorCode: 'connectionLost',
      error: 'Closed',
    });
  });
  expect(result.current.panes.b.status).toBe('connected');
  expect(result.current.panes.b.browseUnavailable).toBe(true);

  // When no other active transfers exist (excluding the failing row), green status drops honestly.
  act(() => {
    result.current.handleRemoteListingFailed(
      connectionId,
      { ok: false, errorCode: 'connectionRefused', error: 'Refused' },
      'active1',
    );
  });
  expect(result.current.panes.b.status).toBe('error');
  expect(result.current.panes.b.browseUnavailable).toBe(false);
});
