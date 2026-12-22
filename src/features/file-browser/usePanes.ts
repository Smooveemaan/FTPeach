import type { Dispatch, SetStateAction } from 'react';
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../platform/api/index.ts';
import type { CommandResult } from '../../platform/ipcContracts.ts';
import { reportRejection } from '../../shared/asyncFailure.ts';
import type { FriendlyErrorInput } from '../../shared/errorMessages.ts';
import { commandResultError, friendlyError } from '../../shared/errorMessages.ts';
import type { FileEntry } from '../../shared/paneContracts.ts';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import {
  getActiveTransferConnectionIds,
  getTransfersSnapshot,
  hasActiveTransfersForConnection,
  subscribeTransferStructure,
  transferTouchesConnection,
} from '../transfers/index.ts';
import { terminalStore } from '../terminal/index.ts';
import { folderSizeStore } from './folderSizeStore.ts';
import type { PathCrumb } from './components/PathBar.tsx';
import type { ClosedTab } from './panes/closedTabs.ts';
import {
  insertTab,
  pushClosedTab,
  restoreClosedTab,
  snapshotClosedTab,
} from './panes/closedTabs.ts';
import { createPaneFileOperations } from './panes/createPaneFileOperations.ts';
import type { NavigateOptions } from './panes/createPaneNavigation.ts';
import { createPaneNavigation } from './panes/createPaneNavigation.ts';
import { createPaneSessionLifecycle } from './panes/createPaneSessionLifecycle.ts';
import { paneJoin } from './panes/paneBackend.ts';
import { buildPaneConnectionModel } from './panes/paneConnectionModel.ts';
import { connectionLabel } from '../../shared/siteContracts.ts';
import type {
  ConnectionForm,
  PaneErrorOrigin,
  PaneId,
  PaneState,
  PaneStatus,
  TabState,
} from './panes/paneModel.ts';
import {
  PANE_IDS,
  applyPanePatch,
  browseUnavailablePane,
  isLostConnection,
  lostConnectionPane,
  makeTab,
} from './panes/paneModel.ts';
import { usePaneRefresh } from './panes/usePaneRefresh.ts';
import {
  useClearPaneSelection,
  usePruneHiddenSelection,
  useTransferConnectionLoss,
} from './panes/usePaneRuntimeEffects.ts';
import { usePaneSessionPersistence } from './panes/usePaneSessionPersistence.ts';
import { usePaneTabs } from './panes/usePaneTabs.ts';
import { useRecentSites } from './panes/useRecentSites.ts';

const LISTING_OWNER_PATTERN = /^listing:(.+):(a|b)$/;

interface ConfirmOptions {
  title: string;
  confirmLabel: string;
  danger?: boolean;
  defaultFocus?: 'confirm' | 'cancel' | undefined;
}
interface UsePanesOptions {
  reportError: (error: FriendlyErrorInput, owner?: string) => unknown;
  withdrawError?: (error: FriendlyErrorInput, owner: string) => unknown;
  setErrorMessage: Dispatch<SetStateAction<string>>;
  requestConfirm: (message: string, onConfirm: () => unknown, options: ConfirmOptions) => unknown;
  connectTimeout: number;
  paneOrientation: 'horizontal' | 'vertical';
  ftpActiveMode: boolean;
  saveSessionOnExit: boolean;
  defaultLocalPath: string;
  showHiddenFiles?: boolean;
  sites?: readonly ManagedSite[];
  getInitialSites?: (() => Promise<ManagedSite[]>) | undefined;
  onVaultUnlockRequired: (retry: () => unknown) => void;
  stopTransfersForConnection: (connectionId: string) => Promise<unknown>;
}

export interface PanesModel {
  tabs: TabState[];
  activeTabId: string;
  setActiveTabId: Dispatch<SetStateAction<string>>;
  panes: Record<PaneId, PaneState>;
  sessionHydrated: boolean;
  syncBrowsing: boolean;
  syncEligible: boolean;
  updatePane: (
    id: PaneId,
    patch: Partial<PaneState> | ((pane: PaneState) => Partial<PaneState>),
    tabId?: string,
  ) => void;
  reportPaneError: (
    id: PaneId,
    error: FriendlyErrorInput,
    origin?: Exclude<PaneErrorOrigin, 'connection'>,
    tabId?: string,
  ) => void;
  clearPaneOperationError: (id: PaneId, tabId?: string) => void;
  updateTab: (
    tabId: string,
    patch: Partial<TabState> | ((tab: TabState) => Partial<TabState>),
  ) => void;
  reorderTab: (sourceId: string, targetId: string) => void;
  setPaneForm: (id: PaneId, form: ConnectionForm) => void;
  paneJoin: (pane: PaneState, name: string) => string;
  crumbsFor: (pane: PaneState) => PathCrumb[];
  paneParent: (id: PaneId) => void;
  refreshPane: (
    id: PaneId,
    targetPath?: string,
    paneOverride?: PaneState,
    tabId?: string,
  ) => Promise<CommandResult | void>;
  refreshPaneIfAt: (id: PaneId, path: string, tabId?: string) => Promise<CommandResult | void>;
  navigatePane: (
    id: PaneId,
    path: string,
    options?: NavigateOptions,
    tabId?: string,
  ) => Promise<void>;
  openDirectory: (id: PaneId, name: string, tabId?: string) => void;
  goPaneBack: (id: PaneId, tabId?: string) => void;
  goPaneForward: (id: PaneId, tabId?: string) => void;
  refreshBothPanes: () => void;
  toggleSync: (tabId?: string) => void;
  startPaneConnect: (id: PaneId, tabId?: string) => void;
  switchPaneToLocal: (id: PaneId, tabId?: string, targetPath?: string) => void;
  connectPane: (
    id: PaneId,
    overrideForm?: ConnectionForm,
    paneOverride?: PaneState,
    tabId?: string,
    startPath?: string,
    options?: { openTerminal?: boolean },
  ) => () => Promise<void>;
  disconnectPane: (id: PaneId, tabId?: string) => Promise<void>;
  cancelConnectPane: (id: PaneId, tabId?: string) => void;
  siteConnectPane: (
    id: PaneId,
    site: ManagedSite,
    tabId?: string,
    options?: { openTerminal?: boolean },
  ) => void;
  connectSavedSite: (site: ManagedSite, paneId?: PaneId) => void;
  recentSiteIds: string[];
  openNewTab: () => void;
  closeTab: (tabId: string) => void;
  reopenClosedTab: () => void;
  canReopenClosedTab: boolean;
  deletePaneSelected: (id: PaneId, tabId?: string, permanent?: boolean) => void;
  deletePaneEntry: (id: PaneId, entry: FileEntry, tabId?: string, permanent?: boolean) => void;
  submitNewFolder: (name: string, tabId: string, id: PaneId) => Promise<void>;
  submitNewFile: (name: string, tabId: string, id: PaneId) => Promise<void>;
  renamePaneEntry: (id: PaneId, entry: FileEntry, newName: string, tabId?: string) => Promise<void>;
  chooseLocalDir: (id: PaneId) => () => Promise<void>;
  goPaneHome: (id: PaneId) => () => Promise<void>;
  canCopyBetween: (source: PaneState, target: PaneState) => boolean;
  /** Updates pane connection status when a transfer-time remote listing loses the server. */
  handleRemoteListingFailed: (
    connectionId: string,
    result: CommandResult,
    excludeTransferIds?: string | ReadonlySet<string>,
  ) => void;
  aggregateStatus: PaneStatus;
  connectedRemotePanes: PaneState[];
  freeConnectTargetPaneId: PaneId | null;
  openConnectionIds: Set<string>;
  connectionLabels: Map<string, string>;
  lastActivePaneId: PaneId | null;
  activatePane: Dispatch<SetStateAction<PaneId | null>>;
}

export function usePanes({
  reportError,
  withdrawError = () => undefined,
  setErrorMessage,
  requestConfirm,
  connectTimeout,
  paneOrientation,
  ftpActiveMode,
  saveSessionOnExit,
  defaultLocalPath,
  showHiddenFiles = false,
  sites = [],
  getInitialSites,
  onVaultUnlockRequired,
  stopTransfersForConnection,
}: UsePanesOptions): PanesModel {
  const { t } = useTranslation();
  const {
    tabs,
    setTabs,
    activeTabId,
    setActiveTabId,
    panes,
    syncBrowsing,
    updatePane,
    updateTab,
    reorderTab,
    lastActivePaneId,
    activatePane,
  } = usePaneTabs();
  useTransferConnectionLoss(setTabs, t('errors.connectionReset'), t('errors.timeout'));
  useClearPaneSelection(activeTabId, setTabs);
  usePruneHiddenSelection(showHiddenFiles, setTabs);
  const { recentSiteIds, pushRecentSite } = useRecentSites();

  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const syncAnchorsRef = useRef<Record<string, Record<PaneId, string>>>({});
  const pendingDescendRef = useRef<Record<string, string[]>>({});

  const reportPaneError = useCallback(
    (
      id: PaneId,
      error: FriendlyErrorInput,
      origin: Exclude<PaneErrorOrigin, 'connection'> = 'operation',
      tabId = activeTabId,
    ) => {
      const message = friendlyError(error);
      if (!message) return;
      updatePane(id, { errorMessage: message, errorOrigin: origin }, tabId);
    },
    [activeTabId, updatePane],
  );

  const clearPaneOperationError = useCallback(
    (id: PaneId, tabId = activeTabId) => {
      updatePane(
        id,
        (current) =>
          current.errorOrigin === 'operation' ? { errorMessage: '', errorOrigin: undefined } : {},
        tabId,
      );
    },
    [activeTabId, updatePane],
  );

  const reportListingError = useCallback(
    (error: FriendlyErrorInput, owner?: string) => {
      const match = owner ? LISTING_OWNER_PATTERN.exec(owner) : null;
      if (match) {
        reportPaneError(match[2] as PaneId, error, 'listing', match[1]);
        return;
      }
      reportError(error, owner);
    },
    [reportError, reportPaneError],
  );

  const withdrawListingError = useCallback(
    (error: FriendlyErrorInput, owner: string) => {
      const match = LISTING_OWNER_PATTERN.exec(owner);
      if (match) {
        updatePane(
          match[2] as PaneId,
          (current) =>
            current.errorOrigin === 'listing' ? { errorMessage: '', errorOrigin: undefined } : {},
          match[1],
        );
        return;
      }
      withdrawError(error, owner);
    },
    [updatePane, withdrawError],
  );

  const { refreshPane, refreshPaneIfAt, ensureRequestIds, requestIdsRef, inFlightRefreshesRef } =
    usePaneRefresh({
      panes,
      tabs,
      activeTabId,
      updatePane,
      reportError: reportListingError,
      withdrawError: withdrawListingError,
      defaultLocalPath,
      showHiddenFiles,
    });

  const {
    crumbsFor,
    paneParent,
    toggleSync,
    syncEligible,
    navigatePane,
    openDirectory,
    goPaneBack,
    goPaneForward,
    refreshBothPanes,
  } = createPaneNavigation({
    panes,
    tabsRef,
    activeTabId,
    syncBrowsing,
    setTabs,
    syncAnchorsRef,
    inFlightRefreshesRef,
    pendingDescendRef,
    refreshPane,
    updatePane,
  });

  // Connections

  const {
    startPaneConnect,
    switchPaneToLocal,
    setPaneForm,
    connectPane,
    disconnectPane,
    cancelConnectPane,
    siteConnectPane,
  } = createPaneSessionLifecycle({
    connectTimeout,
    ftpActiveMode,
    panes,
    activeTabId,
    setTabs,
    updatePane,
    ensureRequestIds,
    refreshPane,
    pushRecentSite,
    onVaultUnlockRequired,
    inFlightRefreshesRef,
    stopTransfersForConnection,
    hasTab: (tabId) => tabsRef.current.some((tab) => tab.id === tabId),
    clearErrorMessage: () => setErrorMessage(''),
  });

  const sessionHydrated = usePaneSessionPersistence({
    tabs,
    activeTabId,
    setTabs,
    setActiveTabId,
    panes,
    saveSessionOnExit,
    refreshPane,
    connectPane,
    getInitialSites,
  });

  // Tabs
  // "Transfers"/"Log" intentionally shared across the entire application, not per-tab.

  const [closedTabs, setClosedTabs] = useState<ClosedTab[]>([]);

  const openNewTab = () => {
    const tab = makeTab(crypto.randomUUID());
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(tab.id);
    PANE_IDS.forEach((id) => {
      if (tab.panes[id].kind === 'local')
        reportRejection(refreshPane(id, undefined, tab.panes[id], tab.id));
    });
  };

  const closeTab = (tabId: string) => {
    const initialTabs = tabsRef.current;
    if (initialTabs.length <= 1) return;
    const initialTab = initialTabs.find((t) => t.id === tabId);
    if (!initialTab) return;
    const initialConnectionIds = PANE_IDS.map((id) => initialTab.panes[id].connectionId).filter(
      (id): id is string => Boolean(id),
    );
    const hasActive = Object.values(getTransfersSnapshot()).some(
      (t) =>
        initialConnectionIds.some((cid) => transferTouchesConnection(t, cid)) &&
        (t.status === 'progress' || t.status === 'queued' || t.status === 'paused'),
    );
    const proceed = () => {
      const currentTabs = tabsRef.current;
      if (currentTabs.length <= 1) return;
      const idx = currentTabs.findIndex((t) => t.id === tabId);
      if (idx === -1) return;
      const currentTab = currentTabs[idx]!;
      const next = currentTabs.filter((t) => t.id !== tabId);
      tabsRef.current = next;
      setTabs((previous) => {
        if (previous.length <= 1 || !previous.some((t) => t.id === tabId)) return previous;
        return previous.filter((t) => t.id !== tabId);
      });
      setClosedTabs((previous) => pushClosedTab(previous, snapshotClosedTab(currentTab, idx)));
      if (activeTabIdRef.current === tabId) {
        const nextActive = next[idx - 1] ?? next[0];
        if (nextActive) {
          activeTabIdRef.current = nextActive.id;
          setActiveTabId(nextActive.id);
        }
      }
      const closingIds = requestIdsRef.current[tabId];
      if (closingIds) {
        closingIds.a += 1;
        closingIds.b += 1;
        delete requestIdsRef.current[tabId];
      }
      delete syncAnchorsRef.current[tabId];
      folderSizeStore.clearTab(tabId);
      // The queue outlives the tab, so settle its transfers the same way a pane
      // disconnect does before tearing the sessions down: cancelled on purpose
      // rather than racing the teardown into a spurious connection-lost error,
      // and with the connection marked gone so nothing offers a dead Retry.
      const currentConnectionIds = PANE_IDS.map((id) => currentTab.panes[id].connectionId).filter(
        (id): id is string => Boolean(id),
      );
      currentConnectionIds.forEach((cid) => {
        terminalStore.close(cid);
        reportRejection(stopTransfersForConnection(cid).then(() => api.session.disconnect(cid)));
      });
    };
    if (hasActive) {
      requestConfirm(t('confirm.closeTabWithActiveTransfers'), proceed, {
        title: t('confirm.closeTabTitle'),
        confirmLabel: t('confirm.closeTabLabel'),
        danger: true,
      });
    } else {
      proceed();
    }
  };

  // The most recently closed tab comes back first, in its old place, with its
  // folders listed again and the connections it had open reopened.
  const reopenClosedTab = () => {
    const closed = closedTabs.at(-1);
    if (!closed) return;
    setClosedTabs((previous) => previous.slice(0, -1));
    const tab = restoreClosedTab(closed, crypto.randomUUID());
    setTabs((previous) => insertTab(previous, tab, closed.index));
    setActiveTabId(tab.id);
    PANE_IDS.forEach((id) => {
      const pane = tab.panes[id];
      if (pane.kind === 'local') {
        reportRejection(refreshPane(id, pane.path || undefined, pane, tab.id));
      } else if (closed.panes[id].reconnect) {
        const site = pane.siteId
          ? sites.find((candidate) => candidate.id === pane.siteId)
          : undefined;
        const openTerminal =
          pane.form.protocol === 'sftp' &&
          site?.protocol === 'sftp' &&
          Boolean(site.openTerminalOnConnect);
        reportRejection(
          connectPane(id, pane.form, pane, tab.id, pane.path || '/', { openTerminal })(),
        );
      }
    });
  };

  const canCopyBetween = (source: PaneState, target: PaneState) => {
    if (source.kind === 'remote' && source.status !== 'connected') return false;
    if (target.kind === 'remote' && target.status !== 'connected') return false;
    return true;
  };

  const activeTransferConnectionIds = useSyncExternalStore(
    subscribeTransferStructure,
    getActiveTransferConnectionIds,
  );

  const handleRemoteListingFailed = useCallback(
    (
      connectionId: string,
      result: CommandResult,
      excludeTransferIds?: string | ReadonlySet<string>,
    ) => {
      if (!isLostConnection(result.errorCode, result.error)) return;
      const lostMessage =
        friendlyError(
          commandResultError(
            result.errorCode === 'connectionRefused'
              ? { ...result, errorCode: 'connectionLost' }
              : result,
          ),
        ) ?? '';
      const patch = hasActiveTransfersForConnection(connectionId, excludeTransferIds)
        ? browseUnavailablePane(
            t('errors.browseUnavailableTransfersContinue'),
            lostMessage || undefined,
          )
        : lostConnectionPane(lostMessage);
      setTabs((previous) => {
        const next = previous.map((tab) => {
          const hitA =
            tab.panes.a.kind === 'remote' &&
            tab.panes.a.connectionId === connectionId &&
            tab.panes.a.status === 'connected';
          const hitB =
            tab.panes.b.kind === 'remote' &&
            tab.panes.b.connectionId === connectionId &&
            tab.panes.b.status === 'connected';
          if (!hitA && !hitB) return tab;
          return {
            ...tab,
            panes: {
              a: hitA ? applyPanePatch(tab.panes.a, patch) : tab.panes.a,
              b: hitB ? applyPanePatch(tab.panes.b, patch) : tab.panes.b,
            },
          };
        });
        return next.every((tab, index) => tab === previous[index]) ? previous : next;
      });
    },
    [setTabs, t],
  );

  const {
    aggregateStatus,
    connectedRemotePanes,
    freeConnectTargetPaneId,
    openConnectionIds,
    connectionLabels,
  } = useMemo(
    () =>
      buildPaneConnectionModel({
        tabs,
        panes,
        paneOrientation,
        translate: t,
        activeTransferConnectionIds,
      }),
    [tabs, panes, paneOrientation, t, activeTransferConnectionIds],
  );

  const connectSavedSite = (site: ManagedSite, paneId?: PaneId) => {
    // No pane clicked yet this session: bookmarks default to the right pane,
    // local paths to the left — matching each manager's usual pane.
    const targetId = paneId || lastActivePaneId || (site.kind === 'local' ? 'a' : 'b');
    if (site.kind === 'local') {
      switchPaneToLocal(targetId, activeTabId, site.localPath);
      return;
    }
    const targetPane = panes[targetId];
    if (targetPane.status === 'connected') {
      requestConfirm(
        t('confirm.replaceConnection', {
          current: connectionLabel(targetPane),
          next: site.name,
        }),
        () => siteConnectPane(targetId, site),
        {
          title: t('confirm.replaceConnectionTitle'),
          confirmLabel: t('confirm.replaceConnectionLabel'),
          danger: true,
          defaultFocus: 'confirm',
        },
      );
      return;
    }
    siteConnectPane(targetId, site);
  };

  const {
    deletePaneSelected,
    deletePaneEntry,
    submitNewFolder,
    submitNewFile,
    renamePaneEntry,
    chooseLocalDir,
    goPaneHome,
  } = createPaneFileOperations({
    panes,
    activeTabId,
    requestConfirm,
    reportError: (error, id, tabId) =>
      id ? reportPaneError(id, error, 'operation', tabId) : reportError(error),
    clearOperationError: clearPaneOperationError,
    refreshPane,
    navigatePane,
    t,
  });
  return {
    tabs,
    activeTabId,
    setActiveTabId,
    panes,
    sessionHydrated,
    syncBrowsing,
    syncEligible,
    updatePane,
    reportPaneError,
    clearPaneOperationError,
    updateTab,
    reorderTab,
    setPaneForm,
    paneJoin,
    crumbsFor,
    paneParent,
    refreshPane,
    refreshPaneIfAt,
    navigatePane,
    openDirectory,
    goPaneBack,
    goPaneForward,
    refreshBothPanes,
    toggleSync,
    startPaneConnect,
    switchPaneToLocal,
    connectPane,
    disconnectPane,
    cancelConnectPane,
    siteConnectPane,
    connectSavedSite,
    recentSiteIds,
    openNewTab,
    closeTab,
    reopenClosedTab,
    canReopenClosedTab: closedTabs.length > 0,
    deletePaneSelected,
    deletePaneEntry,
    submitNewFolder,
    submitNewFile,
    renamePaneEntry,
    chooseLocalDir,
    goPaneHome,
    canCopyBetween,
    handleRemoteListingFailed,
    aggregateStatus,
    connectedRemotePanes,
    freeConnectTargetPaneId,
    openConnectionIds,
    connectionLabels,
    lastActivePaneId,
    activatePane,
  };
}
