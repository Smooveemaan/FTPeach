import { memo, useCallback, useEffect, useMemo } from 'react';
import type { CSSProperties, MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { hostPlatform } from '../../platform/os.ts';
import { useIsFlatpak } from '../../platform/useIsFlatpak.ts';

import FilePane from './FilePane.tsx';
import PaneConnectEmptyState from './components/PaneConnectEmptyState.tsx';
import PaneSourceSwitcher from './components/PaneSourceSwitcher.tsx';
import PaneToolbar from './components/PaneToolbar.tsx';
import { otherPaneId } from './panes/paneModel.ts';
import type { PaneId } from './panes/paneModel.ts';
import { FILE_LIST_SCALE_DEFAULT } from '../../shared/contentZoom.ts';
import { isolate } from '../../shared/bidi.ts';
import { subscribeDevError } from '../../shared/devError.ts';
import { dismissErrorItem } from '../../shared/errorStack.ts';
import { isHiddenEntry, pruneInvisibleSelection } from '../../shared/paneContracts.ts';
import { connectionLabel } from '../../shared/siteContracts.ts';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import type { FileSearchHandle } from './components/useFileSearch.ts';
import { isColumnKey } from './components/fileListModel.ts';
import { useDateFormatter } from '../settings/index.ts';
import type { SettingsState } from '../settings/index.ts';
import type { ColumnKey } from './components/fileListModel.ts';
import type { FileClipboardModel } from './useFileClipboard.ts';
import type { FileBrowserShell } from './usePaneActions.ts';
import { usePaneActions } from './usePaneActions.ts';
import { folderSizeSlotKey, folderSizeStore, usePaneFolderSizes } from './folderSizeStore.ts';
import type { PanesModel } from './usePanes.ts';
import { terminalStore, useTerminalSession } from '../terminal/index.ts';
import { hasLiveTransfersForConnection } from '../transfers/index.ts';
import { TerminalPanel } from '../terminal/ui.ts';
import type { TerminalMoveDirection } from '../terminal/ui.ts';

// Typed as ColumnKey rather than string so a name that COLUMN_DEFS does not
// define fails to compile here instead of rendering `undefined.render(...)`.
const LOCAL_COLUMNS: readonly ColumnKey[] = ['size', 'modifiedAt', 'createdAt', 'type'];
const MACOS_LOCAL_COLUMNS: readonly ColumnKey[] = [
  'size',
  'modifiedAt',
  'addedAt',
  'createdAt',
  'type',
];
const REMOTE_COLUMNS: readonly ColumnKey[] = [
  'size',
  'modifiedAt',
  'type',
  'permissions',
  'owner',
  'group',
];

/** Saves a pane's column choice; `app/` persists it with the other settings. */
export interface PaneColumnChanges {
  changeLocalColumns: (id: PaneId) => (columns: string[]) => unknown;
  changeRemoteColumns: (id: PaneId) => (columns: string[]) => unknown;
  changeLocalColumnWidths: (id: PaneId) => (widths: Record<string, number>) => unknown;
  changeRemoteColumnWidths: (id: PaneId) => (widths: Record<string, number>) => unknown;
  changeFoldersFirst?: ((foldersFirst: boolean) => unknown) | undefined;
}

export interface FileBrowserPaneProps {
  id: PaneId;
  style?: CSSProperties;
  searchInputRef?: MutableRefObject<FileSearchHandle | null> | null | undefined;
  browser: PanesModel;
  clipboard: FileClipboardModel;
  sites: {
    allEntries?: readonly ManagedSite[];
    connectableSites: readonly ManagedSite[];
    orderedSites: readonly ManagedSite[];
    recentSites?: readonly ManagedSite[];
    localPaths: readonly ManagedSite[];
  };
  settings: {
    interface?:
      Partial<Pick<SettingsState['interface'], 'fileListScale' | 'foldersFirst'>> | undefined;
    layout: Pick<
      SettingsState['layout'],
      | 'showHiddenFiles'
      | 'localColumns'
      | 'remoteColumns'
      | 'localColumnWidths'
      | 'remoteColumnWidths'
    >;
    shortcuts: Pick<SettingsState['shortcuts'], 'keyboardShortcuts'>;
  };
  columns: PaneColumnChanges;
  paneOrientation: 'horizontal' | 'vertical';
  otherPaneEnabled?: boolean | undefined;
  shell: FileBrowserShell;
  terminalLayout?: {
    splitRatio: number;
    onChange: (ratio: number) => void;
    onCommit: (ratio: number) => void;
    onReset: () => void;
  };
}

function moveDirectionForPane(
  renderedSide: PaneId,
  paneOrientation: 'horizontal' | 'vertical',
): TerminalMoveDirection {
  if (paneOrientation === 'vertical') return renderedSide === 'a' ? 'below' : 'above';
  return renderedSide === 'a' ? 'right' : 'left';
}

function FileBrowserPane({
  id,
  style,
  searchInputRef,
  browser,
  clipboard,
  sites,
  settings,
  columns,
  paneOrientation,
  otherPaneEnabled = true,
  shell,
  terminalLayout,
}: FileBrowserPaneProps) {
  const { t } = useTranslation();
  const { layout } = settings;
  const { keyboardShortcuts } = settings.shortcuts;
  const fileListScale = settings.interface?.fileListScale ?? FILE_LIST_SCALE_DEFAULT;
  const foldersFirst = settings.interface?.foldersFirst ?? true;
  const isFlatpak = useIsFlatpak();
  const formatDate = useDateFormatter();
  const { panes, activeTabId, updatePane } = browser;
  const pane = panes[id];
  const disconnected = pane.kind === 'remote' && pane.status !== 'connected';
  const persistedColumns = (pane.kind === 'local' ? layout.localColumns : layout.remoteColumns)[id];
  const visibleColumns = useMemo(() => persistedColumns.filter(isColumnKey), [persistedColumns]);
  const slotKey = folderSizeSlotKey(activeTabId, id);
  const slotMeta = useMemo(
    () => ({
      kind: pane.kind,
      connectionId: pane.kind === 'remote' ? pane.connectionId : null,
      path: pane.path,
      disconnected,
      refreshedAt: pane.refreshedAt,
    }),
    [pane.kind, pane.connectionId, pane.path, disconnected, pane.refreshedAt],
  );
  useEffect(() => {
    folderSizeStore.syncSlot(slotKey, slotMeta);
  }, [slotKey, slotMeta]);
  const folderSizes = usePaneFolderSizes(slotKey, slotMeta);
  const ensureSizeColumn = useCallback(() => {
    if (visibleColumns.includes('size')) return;
    const changeColumns =
      pane.kind === 'local' ? columns.changeLocalColumns : columns.changeRemoteColumns;
    changeColumns(id)(['size', ...visibleColumns]);
  }, [columns.changeLocalColumns, columns.changeRemoteColumns, id, pane.kind, visibleColumns]);
  const folderSizeActions = useMemo(
    () => ({
      calculate: (paneId: PaneId, names: readonly string[]) => {
        ensureSizeColumn();
        folderSizeStore.calculate(slotKey, slotMeta, names, (error) =>
          browser.reportPaneError(paneId, error, 'operation', activeTabId),
        );
      },
      cancel: (_paneId: PaneId, names: readonly string[]) => {
        folderSizeStore.cancel(slotKey, names);
      },
      isAnyCounting: (_paneId: PaneId, names: readonly string[]) =>
        folderSizeStore.isAnyCounting(slotKey, names),
    }),
    [activeTabId, browser, ensureSizeColumn, slotKey, slotMeta],
  );
  const actions = usePaneActions({
    t,
    keyboardShortcuts,
    browser,
    sites: sites.connectableSites,
    shell,
    fileClipboard: clipboard,
    folderSizes: folderSizeActions,
    isFlatpak,
  });
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    return subscribeDevError(id === 'a' ? 'pane-a' : 'pane-b', (message) =>
      updatePane(id, {
        errorMessage: message,
        errorOrigin: message ? 'operation' : undefined,
      }),
    );
  }, [id, updatePane]);
  const otherId = otherPaneId(id);
  const otherPane = panes[otherId];
  const availableColumns =
    pane.kind === 'local'
      ? hostPlatform() === 'macos'
        ? MACOS_LOCAL_COLUMNS
        : LOCAL_COLUMNS
      : REMOTE_COLUMNS;
  const columnWidths = (
    pane.kind === 'local' ? layout.localColumnWidths : layout.remoteColumnWidths
  )[id];
  const ownTerminalSession = useTerminalSession(
    pane.kind === 'remote' && pane.status === 'connected' ? pane.connectionId : null,
  );
  const otherTerminalSession = useTerminalSession(
    otherPane.kind === 'remote' && otherPane.status === 'connected' ? otherPane.connectionId : null,
  );
  const dockedFromOther =
    otherPaneEnabled && otherTerminalSession?.dock === 'other' ? otherTerminalSession : null;
  const ownInPane =
    ownTerminalSession && ownTerminalSession.dock !== 'other' ? ownTerminalSession : null;
  const moveDirection = moveDirectionForPane(id, paneOrientation);
  const otherSourceLabel = otherPane.siteLabel || otherPane.form.host || undefined;
  const showHiddenFiles = layout.showHiddenFiles;
  const entries = useMemo(
    () => (showHiddenFiles ? pane.entries : pane.entries.filter((entry) => !isHiddenEntry(entry))),
    [pane.entries, showHiddenFiles],
  );
  const copySelected = () =>
    clipboard.copySelectedWithConfirm(
      pane,
      otherPane,
      () => browser.refreshPaneIfAt(id, pane.path),
      () => browser.refreshPaneIfAt(otherId, otherPane.path),
    );
  // Switching a connected pane's source tears down live transfers, the SSH
  // terminal and open-with watches; ask first when any of those are active.
  const confirmActiveSourceSwitch = (message: string, run: () => unknown) => {
    const requestConfirm = shell.dialogs.requestConfirm;
    if (
      !requestConfirm ||
      pane.kind !== 'remote' ||
      pane.status !== 'connected' ||
      !pane.connectionId
    ) {
      run();
      return;
    }
    const hasLiveWork =
      hasLiveTransfersForConnection(pane.connectionId) ||
      Boolean(ownTerminalSession) ||
      Object.values(shell.openWith.watches ?? {}).some(
        (watch) => watch.connectionId === pane.connectionId,
      );
    if (!hasLiveWork) {
      run();
      return;
    }
    requestConfirm(message, run, {
      title: t('confirm.replaceConnectionTitle'),
      confirmLabel: t('confirm.replaceConnectionLabel'),
      danger: true,
      defaultFocus: 'cancel',
    });
  };

  return (
    <FilePane
      key={`${activeTabId}:${id}`}
      side={id}
      kind={pane.kind}
      style={style}
      updatedAt={pane.refreshedAt}
      disconnected={disconnected}
      errorMessage={pane.errorMessage}
      errorMessages={pane.errorMessages}
      loadFailed={
        pane.errorOrigin === 'listing' &&
        Boolean(pane.errorMessages.length > 0 || pane.errorMessage)
      }
      onDismissError={(errorId) =>
        errorId === undefined
          ? updatePane(id, { errorMessage: '', errorOrigin: undefined })
          : updatePane(id, (current) => {
              const next = dismissErrorItem(current.errorMessages, errorId);
              return {
                errorMessages: next,
                errorMessage: next[0]?.text ?? '',
                errorOrigin: next.length > 0 ? current.errorOrigin : undefined,
              };
            })
      }
      onActivate={() => browser.activatePane(dockedFromOther ? otherId : id)}
      searchInputRef={searchInputRef}
      filterText={pane.filterText}
      onFilterTextChange={(filterText) =>
        browser.updatePane(id, (current) => ({
          filterText,
          selected: pruneInvisibleSelection(
            current.entries,
            current.selected,
            showHiddenFiles,
            filterText,
          ),
        }))
      }
      titleSlot={
        <PaneSourceSwitcher
          pane={pane}
          allSites={sites.allEntries}
          recentSites={sites.recentSites}
          orderedSites={sites.orderedSites}
          localPaths={sites.localPaths}
          updatedAt={pane.refreshedAt}
          formatDate={formatDate}
          onSwitchLocal={() =>
            confirmActiveSourceSwitch(
              t('confirm.switchToLocalReplaces', { current: isolate(connectionLabel(pane)) }),
              () => browser.switchPaneToLocal(id),
            )
          }
          onStartConnect={() =>
            confirmActiveSourceSwitch(
              t('confirm.newConnectionReplaces', { current: isolate(connectionLabel(pane)) }),
              () => browser.startPaneConnect(id),
            )
          }
          onFormChange={(form) => browser.setPaneForm(id, form)}
          onConnect={actions.connect(id)}
          onDisconnect={() => browser.disconnectPane(id)}
          onCancelConnect={() => browser.cancelConnectPane(id)}
          onSiteConnect={(site) =>
            confirmActiveSourceSwitch(
              t('confirm.replaceConnection', {
                current: isolate(connectionLabel(pane)),
                next: isolate(site.name),
              }),
              () => browser.siteConnectPane(id, site),
            )
          }
          onLocalPathOpen={(site) => browser.switchPaneToLocal(id, activeTabId, site.localPath)}
          onSaveSite={shell.saveSite(id)}
          terminalActive={Boolean(ownTerminalSession)}
          terminalCollapsed={ownTerminalSession?.mode === 'collapsed'}
          onToggleTerminal={() => {
            if (pane.connectionId) terminalStore.toggle(pane.connectionId);
          }}
          onConnectWithTerminal={actions.connect(id, { openTerminal: true })}
          onOpenSiteManager={() =>
            shell.dialogs.setSiteManagerDialog({ kind: 'bookmarks', paneId: id })
          }
          onOpenLocalPathManager={() =>
            shell.dialogs.setSiteManagerDialog({ kind: 'localPaths', paneId: id })
          }
        />
      }
      crumbs={browser.crumbsFor(pane)}
      entries={entries}
      selectedNames={pane.selected}
      onCrumbClick={(path) => void browser.navigatePane(id, path)}
      onDriveMenuOpen={
        pane.kind === 'local' ? (event) => void actions.openDriveMenu(id)(event) : undefined
      }
      driveMenuOpen={shell.dialogs.driveMenu?.id === id}
      onSelectionChange={(selected) => browser.updatePane(id, { selected })}
      onRowDoubleClick={(entry) => {
        if (entry.isDirectory) {
          browser.openDirectory(id, entry.name);
        } else if (pane.kind === 'local') {
          void actions.openLocalFile(browser.paneJoin(pane, entry.name), id);
        } else {
          if (!pane.connectionId) return;
          shell.openWith.setTarget({
            path: browser.paneJoin(pane, entry.name),
            size: entry.size,
            connectionId: pane.connectionId,
            paneId: id,
            tabId: activeTabId,
          });
        }
      }}
      onDropFiles={
        // A local pane copies what the shell hands it and needs no session; a
        // Server pane has nowhere to put it until one exists.
        disconnected
          ? undefined
          : (files, targetFolder) => actions.dropFiles(id, files, targetFolder)
      }
      dragMoveStart={clipboard.dragMove.startDrag}
      outboundDragRef={clipboard.outboundDragRef}
      onRename={(entry, newName) => browser.renamePaneEntry(id, entry, newName)}
      onDeleteSelected={({ permanent = false } = {}) =>
        browser.deletePaneSelected(id, activeTabId, permanent)
      }
      onNavigateUp={disconnected ? undefined : () => browser.paneParent(id)}
      onNavigateBack={disconnected ? undefined : () => browser.goPaneBack(id)}
      onNavigateForward={disconnected ? undefined : () => browser.goPaneForward(id)}
      onNavigateHome={() => actions.goHome(id)}
      onMoveTo={(folderOrder) => actions.moveTo(id, folderOrder)}
      onNewFolder={disconnected ? undefined : () => shell.dialogs.setNewFolderTarget(id)}
      onNewFile={disconnected ? undefined : () => shell.dialogs.setNewFileTarget(id)}
      onCopyToOtherPane={browser.canCopyBetween(pane, otherPane) ? copySelected : undefined}
      onCopySelection={() => clipboard.copyToClipboard(id, pane)}
      onCutSelection={() => clipboard.cutToClipboard(id, pane)}
      cutNames={clipboard.cutNames(pane)}
      onPaste={
        clipboard.canPaste(pane)
          ? (options?: { move?: boolean }) =>
              options
                ? clipboard.pasteClipboard(id, pane, options)
                : clipboard.pasteClipboard(id, pane)
          : undefined
      }
      onPathSubmit={(path) =>
        browser.navigatePane(
          id,
          pane.kind === 'remote' && !path.startsWith('/') ? `/${path}` : path,
        )
      }
      getContextMenuItems={actions.buildPaneMenu(id)}
      keyboardShortcuts={keyboardShortcuts}
      fileListScale={fileListScale}
      availableColumns={availableColumns}
      visibleColumns={visibleColumns}
      folderSizes={folderSizes}
      onVisibleColumnsChange={(pane.kind === 'local'
        ? columns.changeLocalColumns
        : columns.changeRemoteColumns)(id)}
      columnWidths={columnWidths}
      onColumnWidthsChange={(pane.kind === 'local'
        ? columns.changeLocalColumnWidths
        : columns.changeRemoteColumnWidths)(id)}
      foldersFirst={foldersFirst}
      onFoldersFirstChange={columns.changeFoldersFirst}
      dockedTerminalSlot={
        dockedFromOther ? (
          <TerminalPanel
            session={dockedFromOther}
            dockedInOtherPane
            sourceLabel={otherSourceLabel}
            movePaneDirection={moveDirection}
          />
        ) : null
      }
      terminalSlot={
        ownInPane ? <TerminalPanel session={ownInPane} movePaneDirection={moveDirection} /> : null
      }
      terminalMode={ownInPane?.mode ?? 'closed'}
      terminalSplitRatio={terminalLayout?.splitRatio ?? 0.5}
      onTerminalSplitChange={terminalLayout?.onChange}
      onTerminalSplitCommit={terminalLayout?.onCommit}
      onTerminalSplitReset={terminalLayout?.onReset}
      onTerminalModeChange={
        pane.connectionId
          ? (mode) => {
              if (pane.connectionId) terminalStore.setMode(pane.connectionId, mode);
            }
          : undefined
      }
      loading={pane.loading}
      emptyMessage={
        pane.kind === 'remote' && disconnected ? (
          <PaneConnectEmptyState
            sites={sites.connectableSites}
            orderedSites={sites.orderedSites}
            onSiteConnect={(site) => browser.siteConnectPane(id, site)}
            onOpenSiteManager={() =>
              shell.dialogs.setSiteManagerDialog({ kind: 'bookmarks', paneId: id })
            }
          />
        ) : undefined
      }
      emptyScrollable={pane.kind === 'remote' && disconnected}
      toolbar={
        <PaneToolbar
          isLocal={pane.kind === 'local'}
          disconnected={disconnected}
          homeLabel={t('filePane.homeFolder')}
          canGoBack={pane.history.length > 0}
          canGoForward={pane.future.length > 0}
          hasSelection={pane.selected.size > 0}
          copyDisabled={!browser.canCopyBetween(pane, otherPane) || pane.selected.size === 0}
          copyLabel={
            paneOrientation === 'vertical'
              ? id === 'a'
                ? t('filePane.copyToPaneBelow')
                : t('filePane.copyToPaneAbove')
              : id === 'a'
                ? t('filePane.copyToPaneRight')
                : t('filePane.copyToPaneLeft')
          }
          onHome={() => actions.goHome(id)}
          onBack={() => browser.goPaneBack(id)}
          onForward={() => browser.goPaneForward(id)}
          onUp={() => browser.paneParent(id)}
          onChooseFolder={pane.kind === 'local' ? browser.chooseLocalDir(id) : undefined}
          onNewFolder={() => shell.dialogs.setNewFolderTarget(id)}
          onNewFile={() => shell.dialogs.setNewFileTarget(id)}
          onDelete={() => browser.deletePaneSelected(id)}
          onCopy={copySelected}
        />
      }
    />
  );
}

export default memo(FileBrowserPane);
