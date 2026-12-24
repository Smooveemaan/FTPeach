import { mapWithConcurrency } from '../../../shared/lang.ts';
import { isolate } from '../../../shared/bidi.ts';
import { commandResultError } from '../../../shared/errorMessages.ts';
import { connectionLabel } from '../../../shared/siteContracts.ts';
import type { FriendlyErrorInput } from '../../../shared/errorMessages.ts';
import type { ConfirmDefaultFocus } from '../../../components/ConfirmDialog.tsx';
import type { Translate } from '../components/fileListModel.ts';
import type { NavigateOptions } from './createPaneNavigation.ts';
import { backendFor, paneJoin } from './paneBackend.ts';
import type { FileEntry } from '../../../shared/paneContracts.ts';
import type { PaneId, PaneState } from './paneModel.ts';
import { api } from '../../../platform/api/index.ts';
import { hostPlatform } from '../../../platform/os.ts';

interface PaneFileOperationsOptions {
  client?: Pick<Window['api'], 'fsLocal' | 'session'>;
  panes: Record<PaneId, PaneState>;
  activeTabId: string;
  requestConfirm: (
    message: string,
    onConfirm: () => unknown,
    options: {
      title: string;
      confirmLabel: string;
      defaultFocus?: ConfirmDefaultFocus | undefined;
    },
  ) => unknown;
  reportError: (error: FriendlyErrorInput, id?: PaneId, tabId?: string) => unknown;
  clearOperationError?: (id: PaneId, tabId?: string) => unknown;
  refreshPane: (id: PaneId, path: string, paneOverride?: PaneState, tabId?: string) => unknown;
  navigatePane: (id: PaneId, path: string, options?: NavigateOptions, tabId?: string) => unknown;
  t: Translate;
}

export function createPaneFileOperations({
  client = api,
  panes,
  activeTabId,
  requestConfirm,
  reportError,
  clearOperationError,
  refreshPane,
  navigatePane,
  t,
}: PaneFileOperationsOptions) {
  /**
   * Deletes `entries` of a pane, then lists it again. Those in a place
   * Windows keeps no Recycle Bin for (a share, a removable drive) are left
   * alone and offered for a permanent delete instead, as Explorer does.
   */
  const removeEntries = async (
    id: PaneId,
    pane: PaneState,
    tabId: string,
    entries: FileEntry[],
    permanent: boolean,
  ) => {
    const unrecyclable: FileEntry[] = [];
    let failedCount = 0;
    if (pane.kind === 'local' && entries.length > 1) {
      const paths = entries.map((entry) => paneJoin(pane, entry.name));
      const batch = await client.fsLocal.deleteBatch(paths, permanent);
      if (!batch.ok) {
        failedCount += 1;
        reportError(commandResultError(batch), id, tabId);
      } else {
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i]!;
          const item = batch.items[i];
          if (!item || item.ok) continue;
          if (item.errorCode === 'noRecycleBin') unrecyclable.push(entry);
          else {
            failedCount += 1;
            reportError(commandResultError(item), id, tabId);
          }
        }
      }
    } else {
      const backend = backendFor(pane, client);
      // The browse connection runs one command at a time. Serial admission also
      // keeps case-only siblings from colliding in the conservative path leases.
      await mapWithConcurrency(entries, 1, async (entry) => {
        const res = await backend.remove(paneJoin(pane, entry.name), entry.isDirectory, permanent);
        if (res.ok) return;
        if (res.errorCode === 'noRecycleBin') unrecyclable.push(entry);
        else {
          failedCount += 1;
          reportError(commandResultError(res), id, tabId);
        }
      });
    }
    if (failedCount === 0 && unrecyclable.length === 0) clearOperationError?.(id, tabId);
    refreshPane(id, pane.path, undefined, tabId);
    if (unrecyclable.length > 0) {
      requestConfirm(
        t('confirm.noRecycleBin', { count: unrecyclable.length, context: hostPlatform() }),
        () => removeEntries(id, pane, tabId, unrecyclable, true),
        { title: t('paneMenu.deletePermanently'), confirmLabel: t('paneMenu.delete') },
      );
    }
  };

  // Toolbar actions

  const deletePaneSelected = (id: PaneId, tabId = activeTabId, permanent = false) => {
    const pane = panes[id];
    if (pane.selected.size === 0) return;
    const recyclable = pane.kind === 'local' && !permanent;
    requestConfirm(
      t(
        pane.kind === 'local'
          ? permanent
            ? 'confirm.deletePermanentSelected'
            : 'confirm.recycleSelected'
          : 'confirm.deleteRemoteSelected',
        {
          count: pane.selected.size,
          ...(pane.kind === 'remote'
            ? { server: isolate(connectionLabel(pane)), path: isolate(pane.path || '/') }
            : {}),
          context: hostPlatform(),
        },
      ),
      () =>
        removeEntries(
          id,
          pane,
          tabId,
          pane.entries.filter((entry) => pane.selected.has(entry.name)),
          permanent,
        ),
      {
        title: t(recyclable ? 'paneMenu.delete' : 'paneMenu.deletePermanently'),
        confirmLabel: t('paneMenu.delete'),
        ...(recyclable ? { defaultFocus: 'confirm' as const } : {}),
      },
    );
  };

  const deletePaneEntry = (
    id: PaneId,
    entry: FileEntry,
    tabId = activeTabId,
    permanent = false,
  ) => {
    const pane = panes[id];
    const recyclable = pane.kind === 'local' && !permanent;
    requestConfirm(
      t(
        pane.kind === 'local'
          ? permanent
            ? 'confirm.deletePermanentEntry'
            : 'confirm.recycleEntry'
          : 'confirm.deleteRemoteEntry',
        {
          name: isolate(entry.name),
          ...(pane.kind === 'remote'
            ? { server: isolate(connectionLabel(pane)), path: isolate(pane.path || '/') }
            : {}),
          context: hostPlatform(),
        },
      ),
      () => removeEntries(id, pane, tabId, [entry], permanent),
      {
        title: t(recyclable ? 'paneMenu.delete' : 'paneMenu.deletePermanently'),
        confirmLabel: t('paneMenu.delete'),
        ...(recyclable ? { defaultFocus: 'confirm' as const } : {}),
      },
    );
  };

  const submitNewFolder = async (name: string, tabId: string, id: PaneId) => {
    const pane = panes[id];
    if (pane.kind === 'remote' && pane.entries.some((e) => e.name === name)) {
      reportError(t('errors.alreadyExists', { name: isolate(name) }), id, tabId);
      return;
    }
    const res = await backendFor(pane, client).mkdir(paneJoin(pane, name));
    if (!res.ok) {
      reportError(commandResultError(res), id, tabId);
      // Relisting a missing parent would repeat the same failure in the pane banner.
      if (res.errorCode === 'notFound') return;
    } else {
      clearOperationError?.(id, tabId);
    }
    refreshPane(id, pane.path, undefined, tabId);
  };

  const submitNewFile = async (name: string, tabId: string, id: PaneId) => {
    const pane = panes[id];
    if (pane.kind === 'remote' && pane.entries.some((e) => e.name === name)) {
      reportError(t('errors.alreadyExists', { name: isolate(name) }), id, tabId);
      return;
    }
    const res = await backendFor(pane, client).createFile(paneJoin(pane, name));
    if (!res.ok) {
      reportError(commandResultError(res), id, tabId);
      if (res.errorCode === 'notFound') return;
    } else {
      clearOperationError?.(id, tabId);
    }
    refreshPane(id, pane.path, undefined, tabId);
  };

  const chooseLocalDir = (id: PaneId) => async () => {
    const tabId = activeTabId;
    const dir = await client.fsLocal.selectDir();
    if (typeof dir === 'string' && dir) navigatePane(id, dir, undefined, tabId);
  };

  const goPaneHome = (id: PaneId) => async () => {
    const tabId = activeTabId;
    const home = await client.fsLocal.homedir();
    if (typeof home === 'string') navigatePane(id, home, undefined, tabId);
  };

  // Rename

  const renamePaneEntry = async (
    id: PaneId,
    entry: FileEntry,
    newName: string,
    tabId = activeTabId,
  ) => {
    const pane = panes[id];
    const backend = backendFor(pane, client);
    const res = await backend.rename(paneJoin(pane, entry.name), paneJoin(pane, newName), false);
    // On this computer only a file may replace a file: Windows refuses to
    // replace a folder, or to put one in a file's place. Names there differ
    // by more than case.
    const localTarget = pane.entries.find(
      (other) => other.name.toLowerCase() === newName.toLowerCase(),
    );
    const replaceable =
      pane.kind === 'remote' ||
      (!entry.isDirectory && localTarget !== undefined && !localTarget.isDirectory);
    if (!res.ok && res.errorCode === 'alreadyExists' && replaceable) {
      requestConfirm(
        t('confirm.overwriteSingleExists', { name: isolate(newName) }),
        async () => {
          const result = await backend.rename(
            paneJoin(pane, entry.name),
            paneJoin(pane, newName),
            true,
          );
          if (!result.ok) reportError(commandResultError(result), id, tabId);
          else clearOperationError?.(id, tabId);
          refreshPane(id, pane.path, undefined, tabId);
        },
        { title: t('confirm.nameConflictTitle'), confirmLabel: t('confirm.overwriteLabel') },
      );
      return;
    }
    if (!res.ok) reportError(commandResultError(res), id, tabId);
    else clearOperationError?.(id, tabId);
    refreshPane(id, pane.path, undefined, tabId);
  };

  return {
    deletePaneSelected,
    deletePaneEntry,
    submitNewFolder,
    submitNewFile,
    renamePaneEntry,
    chooseLocalDir,
    goPaneHome,
  };
}
