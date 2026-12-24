import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';

import FileBrowserPane from '../../../src/features/file-browser/FileBrowserPane.tsx';
import { folderSizeStore } from '../../../src/features/file-browser/folderSizeStore.ts';
import { terminalStore } from '../../../src/features/terminal/index.ts';
import type { TerminalSessionSnapshot } from '../../../src/features/terminal/index.ts';
import {
  resetTransfersStoreForTests,
  setTransfersStore,
} from '../../../src/features/transfers/transferStore.ts';
import * as platform from '../../../src/platform/os.ts';
import type { FileBrowserPaneProps } from '../../../src/features/file-browser/FileBrowserPane.tsx';
import type { FilePaneProps } from '../../../src/features/file-browser/FilePane.tsx';
import { makePane as makePaneState } from '../../../src/features/file-browser/panes/paneModel.ts';
import type { PaneState } from '../../../src/features/file-browser/panes/paneModel.ts';
import type { FileClipboardModel } from '../../../src/features/file-browser/useFileClipboard.ts';
import type { PanesModel } from '../../../src/features/file-browser/usePanes.ts';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

let lastFilePaneProps: FilePaneProps | null = null;
vi.mock('../../../src/features/file-browser/FilePane.tsx', () => ({
  default: (props: FilePaneProps) => {
    lastFilePaneProps = props;
    return <div data-testid="mock-title-slot">{props.titleSlot}</div>;
  },
}));

function makePane(overrides: Partial<PaneState> = {}): PaneState {
  return {
    ...makePaneState('a', 'local'),
    path: 'C:\\',
    entries: [
      { name: 'Zoo.txt', isDirectory: false, size: 1 },
      { name: 'Alpha', isDirectory: true, size: 0 },
    ],
    selected: new Set(),
    history: [],
    future: [],
    loading: false,
    refreshedAt: 1,
    ...overrides,
  };
}

// Every owner the pane reads, with nothing the tests below look at.
function makeProps(paneA: PaneState): FileBrowserPaneProps {
  const returnsFn = () => vi.fn();
  const browser = {
    panes: { a: paneA, b: makePane({ entries: [] }) },
    activeTabId: 'tab-1',
    crumbsFor: () => [{ label: 'root', path: '/' }],
    canCopyBetween: () => false,
    chooseLocalDir: returnsFn,
    connectPane: returnsFn,
    paneJoin: (pane: PaneState, name: string) => `${pane.path}${name}`,
    updatePane: vi.fn(),
  };
  return {
    id: 'a',
    style: {},
    searchInputRef: { current: null },
    browser: browser as unknown as PanesModel,
    clipboard: {
      canPaste: () => false,
      cutNames: () => undefined,
      dragMove: { startDrag: vi.fn() },
      outboundDragRef: { current: false },
    } as unknown as FileClipboardModel,
    sites: { connectableSites: [], orderedSites: [], localPaths: [] },
    settings: {
      layout: {
        showHiddenFiles: false,
        localColumns: { a: [], b: [] },
        remoteColumns: { a: [], b: [] },
        localColumnWidths: { a: {}, b: {} },
        remoteColumnWidths: { a: {}, b: {} },
      },
      shortcuts: { keyboardShortcuts: {} },
    },
    columns: {
      changeLocalColumns: returnsFn,
      changeRemoteColumns: returnsFn,
      changeLocalColumnWidths: returnsFn,
      changeRemoteColumnWidths: returnsFn,
    },
    paneOrientation: 'horizontal',
    shell: {
      dialogs: {
        driveMenu: null,
        setDriveMenu: vi.fn(),
        setNewFolderTarget: vi.fn(),
        setNewFileTarget: vi.fn(),
        setMoveToTarget: vi.fn(),
        setChmodTarget: vi.fn(),
        setFolderPropertiesTarget: vi.fn(),
        setShowSiteManagerDialog: vi.fn(),
        setShowLocalPathManagerDialog: vi.fn(),
      },
      transfers: { copyEntries: vi.fn(), handleOsDropFiles: vi.fn() },
      openWith: { setTarget: vi.fn() },
      saveSite: returnsFn,
      reportError: vi.fn(),
    },
  };
}

describe('FileBrowserPane entries identity', () => {
  test('keeps the same entries array reference across a selection-only re-render', () => {
    const sharedEntries = makePane().entries;
    const props1 = makeProps(makePane({ entries: sharedEntries, selected: new Set() }));
    const { rerender } = render(<FileBrowserPane {...props1} />);
    const firstEntries = lastFilePaneProps?.entries;
    expect(firstEntries).toEqual(sharedEntries);

    const props2 = makeProps(makePane({ entries: sharedEntries, selected: new Set(['Alpha']) }));
    rerender(<FileBrowserPane {...props2} />);

    expect(lastFilePaneProps?.entries).toBe(firstEntries);
  });

  test('recomputes entries when the underlying listing actually changes', () => {
    const props1 = makeProps(makePane());
    const { rerender } = render(<FileBrowserPane {...props1} />);
    const firstEntries = lastFilePaneProps?.entries;

    const props2 = makeProps(
      makePane({ entries: [{ name: 'NewFile.txt', isDirectory: false, size: 5 }] }),
    );
    rerender(<FileBrowserPane {...props2} />);

    expect(lastFilePaneProps?.entries).not.toBe(firstEntries);
    expect(lastFilePaneProps?.entries.map((entry) => entry.name)).toEqual(['NewFile.txt']);
  });
});

describe('FileBrowserPane drop targets', () => {
  test('a Server pane offers to take an OS drop only while connected', () => {
    const remote = (status: PaneState['status']) =>
      makePane({ kind: 'remote', status, path: '/', connectionId: 'session', protocol: 'sftp' });

    render(<FileBrowserPane {...makeProps(remote('connected'))} />);
    expect(lastFilePaneProps?.onDropFiles).toBeTypeOf('function');

    // Dropping into a pane with no session used to reach the backend and come
    // back as a connection error the user had no way to see coming.
    render(<FileBrowserPane {...makeProps(remote('idle'))} />);
    expect(lastFilePaneProps?.onDropFiles).toBeUndefined();

    // A local pane copies the paths itself, so no session is involved and the
    // other pane's state has no say in it.
    render(<FileBrowserPane {...makeProps(makePane())} />);
    expect(lastFilePaneProps?.onDropFiles).toBeTypeOf('function');
  });
});

describe('FileBrowserPane new-file availability', () => {
  const connected = (protocol: PaneState['protocol']) =>
    makePane({
      kind: 'remote',
      status: 'connected',
      path: '/',
      connectionId: 'session',
      protocol,
    });

  test('the new-file action is offered over every protocol', () => {
    for (const protocol of ['sftp', 'webdav', 'ftp', 'ftps'] as const) {
      render(<FileBrowserPane {...makeProps(connected(protocol))} />);
      expect(lastFilePaneProps?.onNewFile).toBeTypeOf('function');
    }
  });
});

describe('FileBrowserPane search filter selection pruning', () => {
  test('updating the search filter stores filterText and drops filtered-out selections', () => {
    const pane = makePane({
      entries: [
        { name: 'Alpha', isDirectory: true },
        { name: 'beta.txt', isDirectory: false, size: 10 },
      ],
      selected: new Set(['Alpha', 'beta.txt']),
    });
    const props = makeProps(pane);
    render(<FileBrowserPane {...props} />);

    lastFilePaneProps?.onFilterTextChange?.('alp');

    expect(props.browser.updatePane).toHaveBeenCalledOnce();
    const [paneId, patch] = (props.browser.updatePane as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(paneId).toBe('a');
    expect(typeof patch).toBe('function');
    const next = (patch as (_current: PaneState) => Partial<PaneState>)(pane);
    expect(next.filterText).toBe('alp');
    expect([...(next.selected ?? [])]).toEqual(['Alpha']);
  });
});

describe('FileBrowserPane listing vs operation empty-state handoff', () => {
  test('connected remote listing errors set loadFailed without shadowing emptyMessage; operation errors do not', () => {
    render(
      <FileBrowserPane
        {...makeProps(
          makePane({
            kind: 'remote',
            status: 'connected',
            path: '/restricted',
            connectionId: 'session',
            protocol: 'sftp',
            entries: [],
            errorMessage: 'Permission denied',
            errorOrigin: 'listing',
          }),
        )}
      />,
    );
    expect(lastFilePaneProps?.loadFailed).toBe(true);
    expect(lastFilePaneProps?.emptyMessage).toBeUndefined();

    render(
      <FileBrowserPane
        {...makeProps(
          makePane({
            kind: 'remote',
            status: 'connected',
            path: '/empty',
            connectionId: 'session',
            protocol: 'sftp',
            entries: [],
            errorMessage: 'Delete failed',
            errorOrigin: 'operation',
          }),
        )}
      />,
    );
    expect(lastFilePaneProps?.loadFailed).toBe(false);
    expect(lastFilePaneProps?.emptyMessage).toBeUndefined();
  });
});

describe('FileBrowserPane Date added column availability', () => {
  test('Date added column is offered only for local panes on macOS', () => {
    const os = vi.spyOn(platform, 'hostPlatform');
    try {
      os.mockReturnValue('macos');
      render(<FileBrowserPane {...makeProps(makePane({ kind: 'local' }))} />);
      expect(lastFilePaneProps?.availableColumns).toContain('addedAt');

      // Remote panes never offer Date added, even on macOS.
      render(
        <FileBrowserPane
          {...makeProps(
            makePane({
              kind: 'remote',
              status: 'connected',
              path: '/',
              connectionId: 'session',
              protocol: 'sftp',
            }),
          )}
        />,
      );
      expect(lastFilePaneProps?.availableColumns).not.toContain('addedAt');

      // Windows and Linux local panes never offer Date added.
      for (const nonMac of ['windows', 'linux'] as const) {
        os.mockReturnValue(nonMac);
        render(<FileBrowserPane {...makeProps(makePane({ kind: 'local' }))} />);
        expect(lastFilePaneProps?.availableColumns).not.toContain('addedAt');
      }
    } finally {
      os.mockRestore();
    }
  });
});

describe('FileBrowserPane folder size calculation', () => {
  test('Calculate size shows the Size column when hidden and starts folder size calculation', () => {
    const calculateSpy = vi.spyOn(folderSizeStore, 'calculate').mockImplementation(() => {});
    try {
      const changeLocalColumns = vi.fn();
      const props = makeProps(makePane());
      props.settings.layout.localColumns.a = ['modifiedAt'];
      props.columns.changeLocalColumns = () => changeLocalColumns;
      render(<FileBrowserPane {...props} />);

      const items = lastFilePaneProps?.getContextMenuItems?.(
        { name: 'Alpha', isDirectory: true },
        { permanent: false, folderOrder: ['Alpha'] },
      );
      const calcItem = items?.find((item) => item.label === 'paneMenu.calculateSize');
      expect(calcItem).toBeDefined();
      calcItem!.onClick!();

      expect(changeLocalColumns).toHaveBeenCalledWith(['size', 'modifiedAt']);
      expect(calculateSpy).toHaveBeenCalledWith(
        'tab-1:a',
        expect.objectContaining({ kind: 'local', path: 'C:\\' }),
        ['Alpha'],
        expect.any(Function),
      );
    } finally {
      calculateSpy.mockRestore();
      folderSizeStore.resetForTests();
    }
  });

  test('keeps slot metadata across selection re-renders for Properties sync and hides stale sizes immediately on refresh', () => {
    try {
      const pane1 = makePane({ path: 'C:\\work', refreshedAt: 1 });
      const { rerender } = render(<FileBrowserPane {...makeProps(pane1)} />);

      // Re-rendering on a selection change must keep the slot registered for Properties resolution.
      const paneSelected = makePane({
        path: 'C:\\work',
        refreshedAt: 1,
        selected: new Set(['Alpha']),
      });
      rerender(<FileBrowserPane {...makeProps(paneSelected)} />);

      const stats = {
        folders: 2,
        files: 4,
        totalBytes: 8192,
        skippedLinks: 0,
        skippedUnreadable: 0,
        truncated: false,
      };
      act(() => {
        folderSizeStore.recordResolved(
          { kind: 'local', name: 'Alpha', path: 'C:\\work\\Alpha', connectionId: null },
          stats,
        );
      });
      expect(lastFilePaneProps?.folderSizes?.get('Alpha')).toEqual({ status: 'done', stats });

      // Refreshing bumps refreshedAt and clears the rendered folderSizes on the same render commit.
      const paneRefreshed = makePane({ path: 'C:\\work', refreshedAt: 2 });
      rerender(<FileBrowserPane {...makeProps(paneRefreshed)} />);
      expect(lastFilePaneProps?.folderSizes?.size ?? 0).toBe(0);
    } finally {
      folderSizeStore.resetForTests();
    }
  });
});

describe('FileBrowserPane source switching guard', () => {
  test('switches immediately on an idle connected pane, and confirms with safe focus when transfers or open-with edits are live', () => {
    resetTransfersStoreForTests();
    try {
      const switchPaneToLocal = vi.fn();
      const startPaneConnect = vi.fn();
      const siteConnectPane = vi.fn();
      const requestConfirm = vi.fn();
      const connectedPane = makePane({
        kind: 'remote',
        status: 'connected',
        connectionId: 'conn-live',
        siteLabel: 'Prod',
        path: '/var/www',
      });
      const nextSite = {
        id: 'site-stage',
        kind: 'site' as const,
        name: 'Staging',
        protocol: 'sftp' as const,
        host: 'stage.example.com',
      };

      const buildProps = (watches?: Record<string, { connectionId: string }>) => {
        const props = makeProps(connectedPane);
        props.browser = {
          ...props.browser,
          switchPaneToLocal,
          startPaneConnect,
          siteConnectPane,
        } as unknown as PanesModel;
        props.sites = {
          ...props.sites,
          allEntries: [nextSite],
          orderedSites: [nextSite],
          connectableSites: [nextSite],
        };
        props.shell = {
          ...props.shell,
          dialogs: { ...props.shell.dialogs, requestConfirm },
          openWith: { ...props.shell.openWith, watches },
        };
        return props;
      };

      // 1. Idle connected pane switches to Computer without prompting.
      const { container, rerender } = render(<FileBrowserPane {...buildProps()} />);
      fireEvent.click(container.querySelector('.pane-source')!);
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'paneSourceSwitcher.local' }));
      expect(requestConfirm).not.toHaveBeenCalled();
      expect(switchPaneToLocal).toHaveBeenCalledWith('a');

      // 2. Live transfer on the connection prompts before switching to Computer, Connect to Server, or another bookmark.
      switchPaneToLocal.mockClear();
      setTransfersStore({
        t1: {
          id: 't1',
          name: 'dump.sql',
          status: 'paused',
          direction: 'down',
          protocol: 'sftp',
          connectionId: 'conn-live',
          remoteFile: '/dump.sql',
          localTarget: 'C:\\dump.sql',
          bytes: 10,
          total: 100,
          startedAt: 1,
        },
      });
      rerender(<FileBrowserPane {...buildProps()} />);
      fireEvent.click(container.querySelector('.pane-source')!);
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'paneSourceSwitcher.local' }));
      expect(switchPaneToLocal).not.toHaveBeenCalled();
      expect(requestConfirm).toHaveBeenCalledTimes(1);
      expect(requestConfirm.mock.calls[0]![2]).toMatchObject({
        danger: true,
        defaultFocus: 'cancel',
      });
      // Confirming runs the deferred switch.
      (requestConfirm.mock.calls[0]![1] as () => void)();
      expect(switchPaneToLocal).toHaveBeenCalledWith('a');

      // 3. Open-with watch on the connection also guards switching to another bookmark.
      resetTransfersStoreForTests();
      requestConfirm.mockClear();
      rerender(<FileBrowserPane {...buildProps({ w1: { connectionId: 'conn-live' } })} />);
      fireEvent.click(container.querySelector('.pane-source')!);
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'Staging' }));
      expect(siteConnectPane).not.toHaveBeenCalled();
      expect(requestConfirm).toHaveBeenCalledTimes(1);
      expect(requestConfirm.mock.calls[0]![2]).toMatchObject({
        danger: true,
        defaultFocus: 'cancel',
      });
      (requestConfirm.mock.calls[0]![1] as () => void)();
      expect(siteConnectPane).toHaveBeenCalledWith('a', nextSite);

      // 4. Open SSH terminal (even docked in the opposite pane) guards "Connect to Server".
      requestConfirm.mockClear();
      const snapshot = new Map<string, TerminalSessionSnapshot>([
        [
          'conn-live',
          {
            connectionId: 'conn-live',
            terminalId: 'term-1',
            status: 'open',
            mode: 'split',
            dock: 'other',
            message: null,
            exitCode: null,
            hostElement: null,
            hasSelection: false,
          },
        ],
      ]);
      const termSpy = vi.spyOn(terminalStore, 'getSnapshot').mockReturnValue(snapshot);
      try {
        rerender(<FileBrowserPane {...buildProps()} />);
        fireEvent.click(container.querySelector('.pane-source')!);
        fireEvent.click(
          screen.getByRole('menuitemradio', { name: 'paneSourceSwitcher.connectToServer' }),
        );
        expect(startPaneConnect).not.toHaveBeenCalled();
        expect(requestConfirm).toHaveBeenCalledTimes(1);
        expect(requestConfirm.mock.calls[0]![2]).toMatchObject({
          danger: true,
          defaultFocus: 'cancel',
        });
        (requestConfirm.mock.calls[0]![1] as () => void)();
        expect(startPaneConnect).toHaveBeenCalledWith('a');
      } finally {
        termSpy.mockRestore();
      }
    } finally {
      resetTransfersStoreForTests();
    }
  });
});
