import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import TitleBar from './TitleBar.tsx';
import { hostPlatform } from '../platform/os.ts';
import MenuBar from '../components/MenuBar.tsx';
import ViewToolbar from './ViewToolbar.tsx';
import {
  rememberConnectionLabels,
  TRANSFERS_FAILED_OWNER,
  useTransfers,
} from '../features/transfers/index.ts';
import { useRememberedConnectionLabels } from '../features/logs/index.ts';
import { useTranslation } from 'react-i18next';
import { useTooltip } from '../hooks/useTooltip.ts';
import {
  FileBrowserPane,
  parentRemotePath,
  TabStrip,
  useFileClipboard,
  usePanes,
} from '../features/file-browser/index.ts';
import type { FileBrowserShell, FileSearchHandle } from '../features/file-browser/index.ts';
import { useOpenWithLifecycle, useRecoveredEdits } from '../features/open-with/index.ts';
import { useTerminalSession } from '../features/terminal/index.ts';
import { useAppBootstrap } from './useAppBootstrap.ts';
import { anyDialogOpen, useAppDialogs } from './useAppDialogs.ts';
import { useAppEffects } from './useAppEffects.ts';
import { useWindowReveal } from './useWindowReveal.ts';
import { useStatusNotice } from '../hooks/useStatusNotice.ts';
import { useWorkspaceLayout } from './useWorkspaceLayout.ts';
import AppBanners from './AppBanners.tsx';
import Workspace from './Workspace.tsx';
import {
  settingsValues,
  useLogTimeFormatter,
  useSettings,
  useSettingsTransfer,
} from '../features/settings/index.ts';
import { useSites, useSiteSaveWorkflow } from '../features/sites/index.ts';
import AppDialogs from './AppDialogs.tsx';
import { useApplicationSettings } from './useApplicationSettings.ts';
import UpdateStatus from './UpdateStatus.tsx';
import { useSupportPrompt } from './useSupportPrompt.ts';
import { useUpdateBanner } from './useUpdateBanner.ts';
import { createResetLayout } from './resetLayout.ts';
import { useTrayBridge } from './tray/useTrayBridge.ts';
import { useVaultState } from './useVaultState.ts';
import QuitDialog from './quit/QuitDialog.tsx';
import { useQuitWhenIdle } from './quit/useQuitWhenIdle.ts';
import { useApplicationError } from './useApplicationError.ts';
import { useApplicationMenuCommands } from './useApplicationMenuCommands.ts';
import {
  buildApplicationWorkspaceModel,
  connectionVisualState,
} from './applicationWorkspaceModel.ts';
import { buildApplicationDialogsModel } from './applicationDialogsModel.ts';
import { handler, reportRejection } from '../shared/asyncFailure.ts';
import { api } from '../platform/api/index.ts';
import { TRANSFER_HEADER_HEIGHT, TRANSFER_HEADER_HEIGHT_NARROW } from '../shared/layoutMetrics.ts';
import type { PaneId } from '../shared/paneContracts.ts';

export default function Application() {
  const { t } = useTranslation();

  useEffect(() => {
    const syncFocus = () => document.body.classList.toggle('window-blurred', !document.hasFocus());
    const onBlur = () => document.body.classList.add('window-blurred');
    const onFocus = () => document.body.classList.remove('window-blurred');
    syncFocus();
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      document.body.classList.remove('window-blurred');
    };
  }, []);

  const { errorMessages, setErrorMessage, reportError, withdrawError, dismissError } =
    useApplicationError();
  const dialogs = useAppDialogs();
  // Only the names Application itself reads; the whole object goes to the
  // dialogs model and the panes, so a new dialog does not need a line here.
  const {
    showSaveSite,
    setShowSaveSite,
    newFolderTarget,
    newFileTarget,
    moveToTarget,
    confirmState,
    vaultUnlockRetries,
    setVaultUnlockRetries,
    requestConfirm,
    requestNameConflict,
  } = dialogs;
  // Settings arrive grouped by owner; each consumer below takes the group it
  // is about rather than a handful of loose fields.
  const {
    settings,
    update: updateSettings,
    applySettings: applySettingsState,
    applySettingsDialogPatch,
    persistSettingsDialogPatch,
    refreshProxyPasswordSet,
  } = useSettings();
  const { layout, logging } = settings;
  const formatLogTime = useLogTimeFormatter();

  const searchInputARef = useRef<FileSearchHandle | null>(null);
  const searchInputBRef = useRef<FileSearchHandle | null>(null);
  const searchInputRefs = useMemo(() => ({ a: searchInputARef, b: searchInputBRef }), []);

  // The toggles go to the menu bar with the object; the rest is read here.
  const workspace = useWorkspaceLayout({
    layout,
    logging,
    compactTransferRows: settings.transfers.compactTransferRows,
    update: updateSettings,
  });
  const {
    windowNarrow,
    effectivePaneOrientation,
    panesRef,
    splitRatio,
    resizing,
    startResize,
    resetSplitRatio,
    terminalSplitRatio,
    setTerminalSplitRatio,
    commitTerminalSplitRatio,
    resetTerminalSplitRatio,
    transferQueueHeight,
    logPanelHeight,
    transferManuallyResized,
    logManuallyResized,
    resizingSection,
    startSectionResize,
    resetSectionHeight,
    transferLogRef,
    transferLogSplitRatio,
    resizingTransferLog,
    startTransferLogResize,
    resetTransferLogSplitRatio,
    hydrateFromSettings: hydrateSectionResizeFromSettings,
    toggleLocalPane,
    toggleRemotePane,
    toggleTransferQueue,
    toggleLog,
    togglePaneOrientation,
  } = workspace;

  useTooltip();

  // Settings and theme

  // The pane columns and the theme go on with the object; the rest is read here.
  const applicationSettings = useApplicationSettings({
    interface: settings.interface,
    layout,
    applySettings: applySettingsState,
    hydrateLayout: hydrateSectionResizeFromSettings,
    update: updateSettings,
  });
  const {
    applySettings,
    changeTransferColumnWidths,
    changeTransferColumnOrder,
    changeTransferHiddenColumns,
    changeShowTransferOverallProgress,
    changeTransferOverallProgressDetails,
    changeCompactTransferRows,
  } = applicationSettings;

  const {
    settingsLoaded,
    initialSettings,
    sites,
    getInitialSites,
    refreshSites,
    legacyPasswordNotice,
    setLegacyPasswordNotice,
    plaintextSecretNotice,
    setPlaintextSecretNotice,
    secretNotPersistedNotice,
    setSecretNotPersistedNotice,
  } = useAppBootstrap({ applySettings });

  const handleExtendedLoggingExpired = useCallback(() => {
    updateSettings.logging({ extendedLogging: false, extendedLoggingUntil: null });
  }, [updateSettings]);

  useAppEffects({
    interface: settings.interface,
    settingsLoaded,
    onExtendedLoggingExpired: handleExtendedLoggingExpired,
  });

  // Panes and tabs

  const handleVaultUnlockRequired = useCallback(
    (retry: () => unknown) => setVaultUnlockRetries((previous) => [...previous, retry]),
    [setVaultUnlockRetries],
  );
  const vault = useVaultState();
  // Locked, the unlock dialog opens with nothing to retry; it asks Windows
  // Hello itself. Open, it locks at once.
  const toggleVault = () => {
    if (vault?.locked) handleVaultUnlockRequired(() => undefined);
    else reportRejection(api.vault.lock());
  };

  const remoteListingFailedRef = useRef<
    | ((
        connectionId: string,
        result: Parameters<ReturnType<typeof usePanes>['handleRemoteListingFailed']>[1],
        excludeTransferIds?: string | ReadonlySet<string>,
      ) => void)
    | undefined
  >(undefined);

  const transfers = useTransfers({
    setErrorMessage: reportError,
    withdrawErrorMessage: withdrawError,
    onRemoteListingFailed: (connectionId, result, excludeTransferIds) =>
      remoteListingFailedRef.current?.(connectionId, result, excludeTransferIds),
    overwriteAction: settings.transfers.overwriteAction,
    confirmOverwrite: (path, remaining, options) =>
      new Promise((resolve) => requestNameConflict(path, remaining, resolve, options)),
    onOverwriteSessionEnd: () => dialogs.setNameConflict(null),
  });
  const {
    runUpload,
    retryTransfer,
    pauseTransfer,
    stopTransfer,
    stopTransfersForConnection,
    pauseAllTransfers,
    stopAllTransfers,
    resumeAllTransfers,
    retryAllTransfers,
    removeTransfer,
    clearCompletedTransfers,
    clearFailedTransfers,
    clearAllTransfers,
    dismissFailedErrors,
    hasActiveTransfers,
    hasPausableTransfers,
    pauseUnsupportedByWebdav,
    canResumeAllTransfers,
    activeTransfersCount,
    hasPausedTransfers,
    pausedTransfersCount,
    hasRetryableTransfers,
    succeededTransfersCount,
    transfersEmpty,
  } = transfers;

  const {
    status: updateStatus,
    checkForUpdates: runUpdateCheck,
    installUpdate,
    downloadUpdate,
    banner: updateBanner,
  } = useUpdateBanner(settings.updates.autoCheckUpdates, hasActiveTransfers);

  const quitWhenIdle = useQuitWhenIdle({
    hasActiveTransfers,
    hasPausedTransfers,
    pausedTransfersCount,
    installUpdate,
  });

  // `connectTimeout` and `ftpActiveMode` come from the live settings on every
  // render: the settings dialog previews them before they are saved.
  const browser = usePanes({
    reportError,
    withdrawError,
    setErrorMessage,
    requestConfirm,
    connectTimeout: settings.connection.connectTimeout,
    paneOrientation: effectivePaneOrientation,
    ftpActiveMode: settings.connection.ftpActiveMode,
    saveSessionOnExit: settings.connection.saveSessionOnExit,
    defaultLocalPath: settings.interface.defaultLocalPath,
    showHiddenFiles: layout.showHiddenFiles,
    sites,
    getInitialSites,
    onVaultUnlockRequired: handler(handleVaultUnlockRequired),
    stopTransfersForConnection,
  });
  const { tabs, activeTabId, panes } = browser;
  remoteListingFailedRef.current = browser.handleRemoteListingFailed;
  const logConnectionLabels = useRememberedConnectionLabels(browser.connectionLabels);
  const routeConnectionLabels = useMemo(
    () =>
      new Map(
        tabs.flatMap((tab) =>
          (['a', 'b'] as const).flatMap((side) => {
            const pane = tab.panes[side];
            return pane.kind === 'remote' && pane.connectionId
              ? [
                  [
                    pane.connectionId,
                    pane.siteLabel ||
                      (pane.form.protocol === 'webdav' ? pane.form.webdavUrl : pane.form.host) ||
                      '?',
                  ] as const,
                ]
              : [];
          }),
        ),
      ),
    [tabs],
  );
  // Here rather than in the transfer list, which is not mounted while hidden:
  // a transfer should still name its server once that connection is closed.
  useEffect(() => rememberConnectionLabels(routeConnectionLabels), [routeConnectionLabels]);

  const openWith = useOpenWithLifecycle(tabs, api.openWith, {
    autoUploadAll: settings.transfers.openWithUploadAction === 'upload',
    uploadCopy: async (watch) => {
      const targetPane = tabs.find((tab) => tab.id === watch.tabId)?.panes[watch.paneId];
      if (
        !targetPane?.protocol ||
        targetPane.status !== 'connected' ||
        targetPane.connectionId !== watch.connectionId
      ) {
        return { ok: false };
      }
      return runUpload(
        watch.connectionId,
        targetPane.protocol,
        watch.localPath,
        watch.name,
        parentRemotePath(watch.remotePath),
        undefined,
        true,
      );
    },
    afterUpload: (watch) => {
      const targetPane = tabs.find((tab) => tab.id === watch.tabId)?.panes[watch.paneId];
      if (!targetPane) return undefined;
      return browser.refreshPane(watch.paneId, targetPane.path, targetPane, watch.tabId);
    },
  });
  const recoveredEdits = useRecoveredEdits();

  // These dialogs resolve against the active tab. Blocking tab commands while
  // one is open keeps that implicit target stable until the action completes.
  const tabDialogOpen = !!(
    openWith.target ||
    openWith.changed ||
    newFolderTarget ||
    newFileTarget ||
    moveToTarget ||
    showSaveSite ||
    vaultUnlockRetries.length > 0 ||
    confirmState ||
    quitWhenIdle.promptOpen
  );
  // Shortcuts and menu commands wait for any dialog, Settings, the bookmark
  // manager and the recovered-edits prompt included: they would act on the
  // panes behind it.
  const modalOpen = tabDialogOpen || anyDialogOpen(dialogs) || recoveredEdits.edits.length > 0;

  const savedSites = useSites({
    sites,
    recentSiteIds: browser.recentSiteIds,
    refreshSites,
    reportError,
    onSecretNotPersisted: () => setSecretNotPersistedNotice(true),
  });

  useTrayBridge({
    t,
    transfers: {
      hasActiveTransfers,
      activeTransfersCount,
      hasPausableTransfers,
      canResumeAllTransfers,
      hasPausedTransfers,
      pausedTransfersCount,
      hasRetryableTransfers,
    },
    pauseAllTransfers,
    resumeAllTransfers: () => {
      reportRejection(resumeAllTransfers(browser.refreshBothPanes));
    },
    quit: quitWhenIdle,
    settings: settings.transfers,
    updateTransfers: updateSettings.transfers,
    updateInterface: updateSettings.interface,
    recentSites: savedSites.orderedSites,
    connectableSites: savedSites.connectableSites,
    connectSavedSite: browser.connectSavedSite,
    freeConnectTargetPaneId: browser.freeConnectTargetPaneId,
    updateVersion: updateStatus?.state === 'downloaded' ? updateStatus.version : null,
  });

  const [statusNotice, showStatusNotice] = useStatusNotice();
  const supportPrompt = useSupportPrompt({
    initialSettings,
    succeededTransfersCount,
    queueBusy: hasActiveTransfers || hasPausedTransfers,
    suppressed:
      Boolean(updateBanner) ||
      quitWhenIdle.pending ||
      errorMessages.length > 0 ||
      secretNotPersistedNotice ||
      browser.aggregateStatus === 'error',
  });
  const settingsTransfer = useSettingsTransfer({ applySettings, refreshSites, reportError });

  const { handleSaveSite, saveFromPane: handleSaveSiteFromPane } = useSiteSaveWorkflow({
    panes,
    activeTabId,
    setShowSaveSite,
    saveSite: savedSites.saveSite,
    updatePane: browser.updatePane,
  });

  // A check the user asked for says so when there is nothing new; the status
  // bar otherwise only speaks up about an update.
  const manualUpdateCheck = useRef(false);
  const checkForUpdates = () => {
    manualUpdateCheck.current = true;
    return runUpdateCheck();
  };
  useEffect(() => {
    if (!manualUpdateCheck.current || !updateStatus || updateStatus.state === 'checking') return;
    manualUpdateCheck.current = false;
    if (updateStatus.state === 'not-available')
      showStatusNotice({
        text: t('settings.updateStatus.notAvailable'),
        short: t('statusBar.upToDate'),
      });
  }, [updateStatus, showStatusNotice, t]);

  const clipboard = useFileClipboard({ browser, transfers });

  const [transferLayoutVersion, setTransferLayoutVersion] = useState(0);
  const revealFailedSeqRef = useRef(0);
  const [revealFailedToken, setRevealFailedToken] = useState(0);
  const resetLayout = createResetLayout({
    onReset: () => setTransferLayoutVersion((version) => version + 1),
    confirm: requestConfirm,
    confirmTitle: t('confirm.resetLayoutTitle'),
    confirmMessage: t('confirm.resetLayout'),
    confirmLabel: t('common.reset'),
    reportError,
    hydrateLayout: (resetSettings) => {
      hydrateSectionResizeFromSettings(resetSettings);
      // The transfer list and log come out as a double-click on their
      // dividers leaves them, narrow or not.
      resetSectionHeight('transfers')();
      resetSectionHeight('log')();
    },
    update: updateSettings,
  });

  const menus = useApplicationMenuCommands({
    modalOpen,
    settings,
    browser,
    clipboard,
    workspace,
    dialogs,
    transfers,
    applicationSettings,
    searchInputRefs,
    bookmarks: {
      entries: sites,
      onConnect: (site) => browser.connectSavedSite(site),
    },
    saveSite: handleSaveSite,
    quit: quitWhenIdle,
    resetLayout,
    checkForUpdates: updateStatus?.state === 'store-managed' ? undefined : checkForUpdates,
  });

  // Docking a terminal to the opposite side opens that slot even when the
  // user hid its file pane, without changing the saved layout toggle.
  const paneATerminal = useTerminalSession(
    panes.a.kind === 'remote' && panes.a.status === 'connected' ? panes.a.connectionId : null,
  );
  const paneBTerminal = useTerminalSession(
    panes.b.kind === 'remote' && panes.b.status === 'connected' ? panes.b.connectionId : null,
  );
  const showPaneA =
    layout.showLocalPane || (layout.showRemotePane && paneBTerminal?.dock === 'other');
  const showPaneB =
    layout.showRemotePane || (layout.showLocalPane && paneATerminal?.dock === 'other');

  useWindowReveal({
    sessionHydrated: browser.sessionHydrated,
    panes,
    showPaneA,
    showPaneB,
  });

  // What a pane cannot do inside the file browser: the dialogs, transfers and
  // error banner this shell owns.
  const paneShell = useMemo<FileBrowserShell>(
    () => ({
      dialogs,
      transfers,
      openWith,
      saveSite: handleSaveSite,
      reportError,
    }),
    [dialogs, transfers, openWith, handleSaveSite, reportError],
  );
  const terminalLayout = useMemo(
    () => ({
      splitRatio: terminalSplitRatio,
      onChange: setTerminalSplitRatio,
      onCommit: commitTerminalSplitRatio,
      onReset: resetTerminalSplitRatio,
    }),
    [terminalSplitRatio, setTerminalSplitRatio, commitTerminalSplitRatio, resetTerminalSplitRatio],
  );
  const handleRetryTransfer = useCallback(
    (id: string) => retryTransfer(id, browser.refreshBothPanes),
    [retryTransfer, browser.refreshBothPanes],
  );
  const handleRetryAllTransfers = useCallback(
    () => reportRejection(retryAllTransfers(browser.refreshBothPanes)),
    [retryAllTransfers, browser.refreshBothPanes],
  );
  const handleResumeAllTransfers = useCallback(
    () => reportRejection(resumeAllTransfers(browser.refreshBothPanes)),
    [resumeAllTransfers, browser.refreshBothPanes],
  );
  const handleShowFailedTransfers = useCallback(() => {
    if (!layout.showTransferQueue) toggleTransferQueue();
    const minExpanded = windowNarrow ? TRANSFER_HEADER_HEIGHT_NARROW : TRANSFER_HEADER_HEIGHT;
    if (transferQueueHeight <= minExpanded) resetSectionHeight('transfers')();
    revealFailedSeqRef.current += 1;
    setRevealFailedToken(revealFailedSeqRef.current);
  }, [
    layout.showTransferQueue,
    resetSectionHeight,
    toggleTransferQueue,
    transferQueueHeight,
    windowNarrow,
  ]);
  const handleFailedRevealed = useCallback(() => {
    setRevealFailedToken(0);
  }, []);
  const handleDismissError = useCallback(
    (id: number) => {
      if (errorMessages.some((item) => item.id === id && item.owner === TRANSFERS_FAILED_OWNER)) {
        dismissFailedErrors();
      }
      dismissError(id);
    },
    [dismissError, dismissFailedErrors, errorMessages],
  );
  const handlePauseTransfer = useCallback(
    (id: string) => handler(pauseTransfer)(id),
    [pauseTransfer],
  );
  const handleStopTransfer = useCallback((id: string) => handler(stopTransfer)(id), [stopTransfer]);
  const handleOpenLoggingSettings = useCallback(
    () => dialogs.setShowSettings('logging'),
    [dialogs],
  );
  const renderPane = (id: PaneId, style: CSSProperties) => (
    <FileBrowserPane
      key={`${activeTabId}:${id}`}
      id={id}
      style={style}
      searchInputRef={searchInputRefs[id]}
      browser={browser}
      clipboard={clipboard}
      sites={savedSites}
      settings={settings}
      columns={applicationSettings}
      paneOrientation={effectivePaneOrientation}
      otherPaneEnabled={id === 'a' ? layout.showRemotePane : layout.showLocalPane}
      shell={paneShell}
      terminalLayout={terminalLayout}
    />
  );

  const workspaceModel = buildApplicationWorkspaceModel({
    effectivePaneOrientation,
    showLocalPane: showPaneA,
    showRemotePane: showPaneB,
    panesRef,
    splitRatio,
    resizing,
    startResize,
    resetSplitRatio,
    renderPane,
    dragMove: clipboard.dragMove,
    transferLogLayout: {
      windowNarrow,
      showTransferQueue: layout.showTransferQueue,
      logEnabled: logging.logEnabled,
      resizingSection,
      startSectionResize,
      resetSectionHeight,
      transferLogRef,
      transferQueueHeight,
      logPanelHeight,
      transferManuallyResized,
      logManuallyResized,
      transferLogSplitRatio,
      resizingTransferLog,
      startTransferLogResize,
      resetTransferLogSplitRatio,
    },
    transfer: {
      empty: transfersEmpty,
      onRetry: handleRetryTransfer,
      onRetryAll: handleRetryAllTransfers,
      onPause: handlePauseTransfer,
      onPauseAll: pauseAllTransfers,
      onResumeAll: handleResumeAllTransfers,
      onStop: handleStopTransfer,
      onStopAll: stopAllTransfers,
      onRemove: removeTransfer,
      onClearCompleted: clearCompletedTransfers,
      onClearFailed: clearFailedTransfers,
      onClearAll: clearAllTransfers,
      connectionLabels: routeConnectionLabels,
      columnWidths: layout.transferColumnWidths,
      onColumnWidthsChange: changeTransferColumnWidths,
      columnOrder: layout.transferColumnOrder,
      onColumnOrderChange: changeTransferColumnOrder,
      layoutVersion: transferLayoutVersion,
      hiddenColumns: layout.transferHiddenColumns,
      onHiddenColumnsChange: changeTransferHiddenColumns,
      showOverallProgress: settings.transfers.showTransferOverallProgress,
      overallProgressDetails: settings.transfers.transferOverallProgressDetails,
      compactRows: settings.transfers.compactTransferRows,
      onShowOverallProgressChange: changeShowTransferOverallProgress,
      onOverallProgressDetailsChange: changeTransferOverallProgressDetails,
      onCompactRowsChange: changeCompactTransferRows,
      revealFailedToken,
      onFailedRevealed: handleFailedRevealed,
    },
    log: {
      activeConnectionIds: browser.openConnectionIds,
      connectionLabels: logConnectionLabels,
      showTimestamps: logging.logShowTimestamps,
      formatTime: formatLogTime,
    },
    status: {
      status: browser.aggregateStatus,
      syncBrowsing: browser.syncBrowsing,
      extendedLogging: logging.extendedLogging,
      onOpenLoggingSettings: handleOpenLoggingSettings,
      connectionVisualState: connectionVisualState(
        browser.aggregateStatus,
        hasActiveTransfers,
        hasPausedTransfers,
      ),
      activeTransfersCount,
      hasPausedTransfers,
    },
  });

  const dialogsModel = buildApplicationDialogsModel({
    settings: {
      values: settingsValues(settings),
      preview: applySettingsDialogPatch,
      save: persistSettingsDialogPatch,
      // A reset removes the secrets the site list and the proxy settings show
      // as saved; both flags are the backend's to tell.
      vaultReset: handler(() => Promise.all([refreshSites(), refreshProxyPasswordSet()])),
      transfer: settingsTransfer,
      notify: showStatusNotice,
    },
    dialogs,
    updater: { status: updateStatus, check: checkForUpdates },
    siteActions: {
      sites,
      save: savedSites.saveSite,
      saveFromPane: handleSaveSiteFromPane,
      delete: savedSites.deleteSite,
      saveFolder: savedSites.saveFolder,
      deleteFolder: savedSites.deleteFolder,
      applyLayout: savedSites.applyLayout,
      connect: browser.connectSavedSite,
    },
    panes,
    activeTabId,
    paneActions: {
      submitNewFolder: browser.submitNewFolder,
      submitNewFile: browser.submitNewFile,
      movePaneSamePane: (id, names, folder, tabId) => {
        const pane = panes[id];
        return transfers.moveWithinPane(pane, names, folder, () =>
          browser.refreshPane(id, pane.path, undefined, tabId),
        );
      },
    },
    openWith,
    recoveredEdits,
    openWithAssociations: settings.transfers.openWithAssociations,
    refreshPane: browser.refreshPane,
    windowNarrow,
    services: {
      exportDiagnostics: api.log.exportDiagnostics,
      chmod: api.session.chmod,
      paneJoin: browser.paneJoin,
      reportError: (error, paneId, tabId) =>
        paneId ? browser.reportPaneError(paneId, error, 'operation', tabId) : reportError(error),
      clearOperationError: browser.clearPaneOperationError,
    },
  });

  return (
    <div className="app-shell">
      <TitleBar minimizeToTray={settings.interface.minimizeToTray} />
      {hostPlatform() !== 'macos' && <MenuBar menus={menus} />}

      <TabStrip
        tabs={tabs}
        activeTabId={activeTabId}
        onSelect={browser.setActiveTabId}
        onClose={browser.closeTab}
        onNew={browser.openNewTab}
        onRename={(tabId, name) => browser.updateTab(tabId, { name })}
        onReorder={browser.reorderTab}
        sites={savedSites.connectableSites}
        colored={settings.interface.coloredTabs}
        disabled={tabDialogOpen}
        lastActivePaneId={browser.lastActivePaneId}
        keyboardShortcuts={settings.shortcuts.keyboardShortcuts}
      />

      <ViewToolbar
        showLocalPane={layout.showLocalPane}
        toggleLocalPane={toggleLocalPane}
        showRemotePane={layout.showRemotePane}
        toggleRemotePane={toggleRemotePane}
        showTransferQueue={layout.showTransferQueue}
        toggleTransferQueue={toggleTransferQueue}
        logEnabled={logging.logEnabled}
        toggleLog={toggleLog}
        effectivePaneOrientation={effectivePaneOrientation}
        paneOrientation={layout.paneOrientation}
        windowNarrow={windowNarrow}
        togglePaneOrientation={togglePaneOrientation}
        hasActiveTransfers={hasActiveTransfers}
        hasPausedTransfers={hasPausedTransfers}
        hasPausableTransfers={hasPausableTransfers}
        pauseUnsupportedByWebdav={pauseUnsupportedByWebdav}
        canResumeAllTransfers={canResumeAllTransfers}
        pauseAllTransfers={pauseAllTransfers}
        resumeAllTransfers={resumeAllTransfers}
        stopAllTransfers={stopAllTransfers}
        refreshBothPanes={browser.refreshBothPanes}
        keyboardShortcuts={settings.shortcuts.keyboardShortcuts}
        vault={vault}
        toggleVault={toggleVault}
        openSettings={() => dialogs.setShowSettings(true)}
      />

      <Workspace
        {...workspaceModel}
        banners={
          <AppBanners
            errorMessages={errorMessages}
            formatErrorTime={formatLogTime.clock}
            onDismissError={handleDismissError}
            onShowFailedTransfers={handleShowFailedTransfers}
            onRetryAllTransfers={
              hasRetryableTransfers && !layout.showTransferQueue
                ? handleRetryAllTransfers
                : undefined
            }
            legacyPasswordNotice={legacyPasswordNotice}
            onDismissLegacyPasswordNotice={() => setLegacyPasswordNotice(false)}
            plaintextSecretNotice={plaintextSecretNotice}
            onDismissPlaintextSecretNotice={() => setPlaintextSecretNotice(false)}
            secretNotPersistedNotice={secretNotPersistedNotice}
            onDismissSecretNotPersistedNotice={() => setSecretNotPersistedNotice(false)}
          />
        }
        statusBar={{
          ...workspaceModel.statusBar,
          update: (
            <UpdateStatus
              update={updateBanner}
              onInstall={() => quitWhenIdle.requestInstallUpdate()}
              onDownload={handler(downloadUpdate)}
            />
          ),
          quitPending: quitWhenIdle.pending ? { onCancel: quitWhenIdle.cancel } : undefined,
          notice: statusNotice,
          supportPrompt,
        }}
      />

      <AppDialogs model={dialogsModel} />
      {quitWhenIdle.promptOpen && (
        <QuitDialog
          count={activeTransfersCount}
          pausedCount={pausedTransfersCount}
          unsyncedEdits={quitWhenIdle.unsyncedEdits}
          onQuitNow={quitWhenIdle.quitNow}
          onQuitWhenIdle={quitWhenIdle.quitWhenIdle}
          onCancel={quitWhenIdle.dismiss}
        />
      )}
    </div>
  );
}
