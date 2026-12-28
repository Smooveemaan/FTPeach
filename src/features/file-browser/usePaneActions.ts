import type { MouseEvent as ReactMouseEvent } from 'react';
import { currentLocalRoot } from '../../shared/paths.ts';
import type { MenuItem as ShellMenuItem } from '../../components/MenuItems.tsx';
import { api } from '../../platform/api/index.ts';
import { clipboard as systemClipboard } from '../../platform/clipboard.ts';
import { hostPlatform } from '../../platform/os.ts';
import { reportAsyncFailure, reportRejection } from '../../shared/asyncFailure.ts';
import type { FriendlyErrorInput } from '../../shared/errorMessages.ts';
import { commandResultError } from '../../shared/errorMessages.ts';
import type { FileEntry, FolderPropertiesTarget } from '../../shared/paneContracts.ts';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import type { Translate } from '../../shared/translate.ts';
import { formatBinding } from '../../shortcuts/bindings.ts';
import type { ShortcutOverrides } from '../../shortcuts/resolve.ts';
import { effectiveBinding } from '../../shortcuts/resolve.ts';
import type { OpenWithTarget } from '../open-with/index.ts';
import { getOpenWithCandidates } from '../open-with/index.ts';
import type { TransfersModel } from '../transfers/index.ts';
import type { DroppedFile } from './components/useFileDragDrop.ts';
import type { PaneId, PaneState } from './panes/paneModel.ts';
import { otherPaneId } from './panes/paneModel.ts';
import type { FileClipboardModel } from './useFileClipboard.ts';
import type { PanesModel } from './usePanes.ts';

interface MenuItem {
  label?: string;
  shortcut?: string;
  disabled?: boolean;
  danger?: boolean;
  separator?: boolean;
  onClick?: () => unknown;
  submenu?: MenuItem[] | undefined;
}
interface PaneMenuOptions {
  permanent?: boolean;
  folderOrder?: string[];
  /** Starts renaming the entry in place; absent where the pane cannot rename. */
  rename?: (() => unknown) | undefined;
}

/**
 * What only the application can do for a pane. `app/` passes the objects that
 * own these (its dialog state, transfers, the "Open with" lifecycle), so a
 * call names the owner rather than an alias for it.
 */
export interface FileBrowserShell {
  dialogs: {
    setNewFolderTarget: (id: PaneId) => unknown;
    setNewFileTarget: (id: PaneId) => unknown;
    setMoveToTarget: (target: { id: PaneId; names: string[]; folders: string[] }) => unknown;
    setChmodTarget: (target: { id: PaneId; entry: FileEntry; mode: string }) => unknown;
    setFolderPropertiesTarget: (target: FolderPropertiesTarget | null) => unknown;
    setSiteManagerDialog: (
      request: { kind: 'bookmarks' | 'localPaths'; paneId?: PaneId } | null,
    ) => unknown;
    requestConfirm?: (
      message: string,
      onConfirm: () => unknown,
      options: {
        title: string;
        confirmLabel: string;
        danger?: boolean;
        defaultFocus?: 'confirm' | 'cancel' | undefined;
      },
    ) => unknown;
    driveMenu: { id: PaneId } | null;
    setDriveMenu: (
      menu: {
        id: PaneId;
        x: number;
        y: number;
        aboveY?: number | undefined;
        items: ShellMenuItem[];
      } | null,
    ) => unknown;
  };
  transfers: Pick<TransfersModel, 'copyEntries' | 'handleOsDropFiles'>;
  openWith: {
    setTarget: (target: OpenWithTarget) => unknown;
    watches?: Record<string, { connectionId: string }> | undefined;
  };
  /** Opens the dialog that saves the pane as a bookmark or a local path. */
  saveSite: (id: PaneId) => () => unknown;
  reportError: (error: FriendlyErrorInput) => unknown;
}

interface PaneActionsOptions {
  t: Translate;
  keyboardShortcuts?: ShortcutOverrides | null | undefined;
  browser: Pick<
    PanesModel,
    | 'panes'
    | 'activeTabId'
    | 'paneJoin'
    | 'navigatePane'
    | 'refreshPane'
    | 'refreshPaneIfAt'
    | 'canCopyBetween'
    | 'deletePaneSelected'
    | 'deletePaneEntry'
    | 'connectPane'
    | 'siteConnectPane'
    | 'goPaneHome'
  > & {
    reportPaneError?: PanesModel['reportPaneError'] | undefined;
    clearPaneOperationError?: PanesModel['clearPaneOperationError'] | undefined;
  };
  /** The bookmarks a pane reconnects through and goes home to. */
  sites: readonly ManagedSite[];
  shell: Pick<FileBrowserShell, 'dialogs' | 'transfers' | 'openWith' | 'reportError'>;
  clipboard?: Pick<Clipboard, 'writeText'> | null;
  /** The files held by Cut and Copy, which the keyboard reaches too. */
  fileClipboard: Pick<
    FileClipboardModel,
    'copyToClipboard' | 'cutToClipboard' | 'canPaste' | 'pasteClipboard'
  >;
  folderSizes?:
    | {
        calculate: (id: PaneId, names: readonly string[]) => unknown;
        cancel: (id: PaneId, names: readonly string[]) => unknown;
        isAnyCounting: (id: PaneId, names: readonly string[]) => boolean;
      }
    | undefined;
  isFlatpak?: boolean;
}

export function moveToFolders(names: readonly string[], folderOrder: readonly string[]): string[] {
  return folderOrder.filter((name) => !names.includes(name));
}

export function permissionStringToOctal(value?: string | null, fallback = '644'): string {
  if (!/^[rwx-]{9}$/.test(value || '')) return fallback;
  const permissions = value!;
  return [0, 3, 6]
    .map((offset) =>
      String(
        (permissions[offset] === 'r' ? 4 : 0) +
          (permissions[offset + 1] === 'w' ? 2 : 0) +
          (permissions[offset + 2] === 'x' ? 1 : 0),
      ),
    )
    .join('');
}

export interface PaneActionsModel {
  buildPaneMenu: (id: PaneId) => (entry: FileEntry | null, options?: PaneMenuOptions) => MenuItem[];
  /** Reconnects a pane, through its bookmark while the bookmark still exists. */
  connect: (id: PaneId, options?: { openTerminal?: boolean }) => () => unknown;
  /** Opens a local file with its program; the backend asks before running one. */
  openLocalFile: (path: string, id?: PaneId) => Promise<void>;
  dropFiles: (id: PaneId, files: DroppedFile[], targetFolder: string | null) => Promise<void>;
  moveTo: (id: PaneId, folderOrder: string[]) => void;
  goHome: (id: PaneId) => void;
  openDriveMenu: (id: PaneId) => (event: ReactMouseEvent<HTMLElement>) => Promise<void>;
}

export function usePaneActions({
  t,
  keyboardShortcuts,
  browser,
  sites,
  shell,
  clipboard = systemClipboard,
  fileClipboard,
  folderSizes,
  isFlatpak = false,
}: PaneActionsOptions): PaneActionsModel {
  const {
    panes,
    activeTabId,
    paneJoin,
    navigatePane,
    refreshPane,
    refreshPaneIfAt,
    canCopyBetween,
    deletePaneSelected,
    deletePaneEntry,
  } = browser;
  const {
    setNewFolderTarget,
    setNewFileTarget,
    setMoveToTarget,
    setChmodTarget,
    setFolderPropertiesTarget,
  } = shell.dialogs;
  const { copyEntries } = shell.transfers;
  const copyPath = (text: string) => clipboard?.writeText(text).catch(reportAsyncFailure);
  const shortcutLabel = (actionId: string) =>
    formatBinding(effectiveBinding(actionId, keyboardShortcuts));
  const reportLocalError = (id: PaneId | undefined, error: FriendlyErrorInput) => {
    if (id && browser.reportPaneError) {
      browser.reportPaneError(id, error, 'operation', activeTabId);
      return;
    }
    shell.reportError(error);
  };
  const clearLocalError = (id: PaneId | undefined) => {
    if (id) browser.clearPaneOperationError?.(id, activeTabId);
  };

  const buildPaneMenu =
    (id: PaneId) =>
    (
      entry: FileEntry | null,
      { permanent = false, folderOrder = [], rename }: PaneMenuOptions = {},
    ): MenuItem[] => {
      const pane = panes[id];
      const disabledForRemote = pane.kind === 'remote' && pane.status !== 'connected';
      // The groups come in the order of the Windows Explorer menu: what opens
      // the item, where it can be sent, the clipboard, delete and rename, and
      // its properties last.
      const grouped = (groups: MenuItem[][]) =>
        groups
          .filter((group) => group.length > 0)
          .flatMap((group, index) => (index === 0 ? group : [{ separator: true }, ...group]));
      if (!entry) {
        return grouped([
          [
            {
              label: t('paneMenu.refresh'),
              disabled: disabledForRemote,
              onClick: () => refreshPane(id, pane.path),
            },
          ],
          [
            {
              label: t('settings.shortcuts.actions.paste'),
              shortcut: shortcutLabel('paste'),
              disabled: disabledForRemote || !fileClipboard.canPaste(pane),
              onClick: () => fileClipboard.pasteClipboard(id, pane),
            },
          ],
          [
            {
              label: t('paneMenu.newFolder'),
              disabled: disabledForRemote,
              onClick: () => setNewFolderTarget(id),
            },
            {
              label: t('paneMenu.newFile'),
              disabled: disabledForRemote,
              onClick: () => setNewFileTarget(id),
            },
          ],
        ]);
      }

      // A click inside a selection acts on all of it; anywhere else, on the
      // entry under the pointer.
      const actsOnSelection = pane.selected.size > 1 && pane.selected.has(entry.name);
      const names = actsOnSelection ? [...pane.selected] : [entry.name];
      const otherId = otherPaneId(id);
      const otherPane = panes[otherId];
      const open: MenuItem[] = [];
      const send: MenuItem[] = [
        {
          label:
            pane.kind === otherPane.kind
              ? t('paneMenu.copyToOtherPane')
              : pane.kind === 'local'
                ? t('paneMenu.uploadToOtherPane')
                : t('paneMenu.downloadToOtherPane'),
          disabled: !canCopyBetween(pane, otherPane),
          onClick: () =>
            copyEntries({
              sourcePane: pane,
              targetPane: otherPane,
              names,
              move: false,
              refreshTarget: () => refreshPaneIfAt(otherId, otherPane.path),
            }),
        },
      ];
      if (entry.isDirectory) {
        open.push({
          label: t('paneMenu.open'),
          onClick: () => navigatePane(id, paneJoin(pane, entry.name)),
        });
      } else {
        const path = paneJoin(pane, entry.name);
        const openFile = (application?: string, choose = false) => {
          if (pane.kind === 'local') {
            return api.fsLocal.openWith(path, application || undefined, choose).then((result) => {
              if (result.ok) clearLocalError(id);
              else if (result.errorCode !== 'cancelled')
                reportLocalError(id, commandResultError(result));
            });
          }
          if (!pane.connectionId) return undefined;
          shell.openWith.setTarget({
            path,
            ...(application !== undefined ? { application } : {}),
            ...(choose ? { choose: true } : {}),
            size: entry.size,
            connectionId: pane.connectionId,
            paneId: id,
            tabId: activeTabId,
          });
          return undefined;
        };
        open.push({
          label: t('paneMenu.open'),
          disabled: disabledForRemote,
          onClick: () => (pane.kind === 'local' ? openLocalFile(path, id) : openFile()),
        });
        if (isFlatpak) {
          open.push({
            label: t('paneMenu.openWith'),
            disabled: disabledForRemote || (pane.kind === 'remote' && !pane.connectionId),
            onClick: () => openFile(undefined, true),
          });
        } else {
          const candidates = getOpenWithCandidates(entry.name);
          const defaultApp = candidates.find((app) => app.isDefault);
          const otherApps = candidates.filter((app) => !app.isDefault);
          const submenu: MenuItem[] = [];
          if (defaultApp) {
            submenu.push({
              label: t('paneMenu.openWithSubmenu.default', { name: defaultApp.name }),
              onClick: () => openFile(defaultApp.path),
            });
            if (otherApps.length > 0) submenu.push({ separator: true });
          }
          for (const app of otherApps) {
            submenu.push({ label: app.name, onClick: () => openFile(app.path) });
          }
          if (submenu.length > 0) submenu.push({ separator: true });
          submenu.push({
            label: t('paneMenu.openWithSubmenu.other'),
            onClick: () => openFile(undefined, true),
          });
          open.push({
            label: t('paneMenu.openWith'),
            disabled: disabledForRemote || (pane.kind === 'remote' && !pane.connectionId),
            submenu,
          });
        }
      }

      if (pane.kind === 'local') {
        open.push({
          label: t(`paneMenu.revealLocation.${hostPlatform()}`),
          onClick: () =>
            api.fsLocal.revealPath(paneJoin(pane, entry.name)).then((result) => {
              if (result.ok) clearLocalError(id);
              else if (result.errorCode !== 'cancelled')
                reportLocalError(id, commandResultError(result));
            }),
        });
      }

      const folders = moveToFolders(names, folderOrder);
      send.push({
        label: t('paneMenu.moveTo'),
        shortcut: shortcutLabel('move-to'),
        disabled: disabledForRemote || folders.length === 0,
        onClick: () => setMoveToTarget({ id, names, folders }),
      });
      // What Cut and Copy hold: the pane as it is, with what the menu acts on.
      const held = { ...pane, selected: new Set(names) };
      const remove: MenuItem = {
        label:
          pane.kind === 'local' && permanent
            ? actsOnSelection
              ? t('paneMenu.deleteSelectedPermanently', { count: pane.selected.size })
              : t('paneMenu.deletePermanently')
            : actsOnSelection
              ? t('paneMenu.deleteSelected', { count: pane.selected.size })
              : t('paneMenu.delete'),
        danger: true,
        onClick: () =>
          actsOnSelection
            ? deletePaneSelected(id, activeTabId, permanent)
            : deletePaneEntry(id, entry, activeTabId, permanent),
      };
      const properties: MenuItem[] = [];
      if (pane.kind === 'remote' && pane.form.protocol === 'sftp') {
        properties.push({
          label: t('paneMenu.permissions'),
          onClick: () =>
            setChmodTarget({ id, entry, mode: permissionStringToOctal(entry.permissions) }),
        });
      }
      let targetFolders: string[];
      if (actsOnSelection) {
        const dirNames = new Set<string>();
        for (const candidate of pane.entries) {
          if (candidate.isDirectory) dirNames.add(candidate.name);
        }
        if (entry.isDirectory) dirNames.add(entry.name);
        targetFolders = names.filter((name) => dirNames.has(name));
      } else {
        targetFolders = entry.isDirectory ? [entry.name] : [];
      }
      if (targetFolders.length > 0 && folderSizes) {
        const counting = folderSizes.isAnyCounting(id, targetFolders);
        properties.push({
          label: t(counting ? 'paneMenu.cancelCalculateSize' : 'paneMenu.calculateSize'),
          disabled: disabledForRemote || (pane.kind === 'remote' && !pane.connectionId),
          onClick: () =>
            counting
              ? folderSizes.cancel(id, targetFolders)
              : folderSizes.calculate(id, targetFolders),
        });
      }
      if (entry.isDirectory && !actsOnSelection) {
        properties.push({
          label: t('paneMenu.properties'),
          disabled: disabledForRemote || (pane.kind === 'remote' && !pane.connectionId),
          onClick: () =>
            setFolderPropertiesTarget({
              kind: pane.kind,
              name: entry.name,
              path: paneJoin(pane, entry.name),
              connectionId: pane.kind === 'remote' ? pane.connectionId : null,
              modifiedAt: entry.modifiedAt,
              permissions: entry.permissions,
            }),
        });
      }
      return grouped([
        open,
        send,
        [
          {
            label: t('settings.shortcuts.actions.cut'),
            shortcut: shortcutLabel('cut'),
            onClick: () => fileClipboard.cutToClipboard(id, held),
          },
          {
            label: t('settings.shortcuts.actions.copy'),
            shortcut: shortcutLabel('copy'),
            onClick: () => fileClipboard.copyToClipboard(id, held),
          },
          { label: t('paneMenu.copyPath'), onClick: () => copyPath(paneJoin(pane, entry.name)) },
        ],
        [
          remove,
          ...(rename
            ? [{ label: t('filePane.rename'), shortcut: shortcutLabel('rename'), onClick: rename }]
            : []),
        ],
        [{ label: t('paneMenu.refresh'), onClick: () => refreshPane(id, pane.path) }],
        properties,
      ]);
    };

  const bookmarkOf = (pane: PaneState) =>
    pane.siteId ? sites.find((candidate) => candidate.id === pane.siteId) : undefined;

  // A pane can still carry `siteId` after a disconnect, or after restoring a
  // saved tab layout, while its `form` is a snapshot from whenever it was
  // last built. Reconnecting through the plain form would silently drop the
  // bookmark's current remotePath (and any other edits) back to '/' — route
  // through siteConnectPane so a still-known bookmark stays authoritative.
  const connect = (id: PaneId, options?: { openTerminal?: boolean }) => {
    const site = bookmarkOf(panes[id]);
    if (site) {
      return options
        ? () => browser.siteConnectPane(id, site, undefined, options)
        : () => browser.siteConnectPane(id, site);
    }
    return options
      ? () => browser.connectPane(id, undefined, undefined, undefined, undefined, options)()
      : browser.connectPane(id);
  };

  const openLocalFile = (path: string, id?: PaneId) => {
    return api.fsLocal.openPath(path).then((result) => {
      if (result.ok) {
        clearLocalError(id);
        return;
      }
      // Declining the backend's confirmation is not a failure to report: the
      // user cancelled it themselves and nothing was run.
      if (result.errorCode !== 'cancelled') reportLocalError(id, commandResultError(result));
    });
  };

  const dropFiles = async (id: PaneId, files: DroppedFile[], targetFolder: string | null) => {
    const pane = panes[id];
    await shell.transfers.handleOsDropFiles(pane, files, targetFolder, () =>
      refreshPane(id, pane.path),
    );
  };

  const moveTo = (id: PaneId, folderOrder: string[]) => {
    const names = [...panes[id].selected];
    const folders = moveToFolders(names, folderOrder);
    if (folders.length > 0) setMoveToTarget({ id, names, folders });
  };

  const goHome = (id: PaneId) => {
    const pane = panes[id];
    if (pane.kind === 'local') {
      // Callers discard what this returns, so a failure to read the home
      // directory is reported here.
      reportRejection(browser.goPaneHome(id)());
      return;
    }
    if (pane.status !== 'connected') return;
    reportRejection(navigatePane(id, bookmarkOf(pane)?.remotePath || '/'));
  };

  const openDriveMenu = (id: PaneId) => async (event: ReactMouseEvent<HTMLElement>) => {
    const { driveMenu, setDriveMenu } = shell.dialogs;
    if (driveMenu?.id === id) {
      setDriveMenu(null);
      return;
    }
    const anchor = event.currentTarget.closest('.crumb-drive') ?? event.currentTarget;
    const rect = anchor.getBoundingClientRect();
    const drives = await api.fsLocal.drives();
    const currentRoot = currentLocalRoot(
      panes[id].path || '',
      drives.map((drive) => drive.path),
    );
    setDriveMenu({
      id,
      x: document.documentElement.dir === 'rtl' ? rect.right : rect.left,
      y: rect.bottom,
      aboveY: rect.top - 2,
      items: drives.map((drive) => ({
        label: drive.label,
        checked: currentRoot === drive.path,
        radio: true,
        onClick: () => navigatePane(id, drive.path),
      })),
    });
  };

  return { buildPaneMenu, connect, openLocalFile, dropFiles, moveTo, goHome, openDriveMenu };
}
