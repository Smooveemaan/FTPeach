import type { Dispatch, SetStateAction } from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { registerShutdownWriter } from '../../../platform/shutdownPersistence.ts';
import { api } from '../../../platform/api/index.ts';
import type { PersistedTabsState } from '../../../platform/api/tabs.ts';
import type { CommandResult } from '../../../platform/ipcContracts.ts';
import {
  reportAsyncFailure,
  reportRejection,
  withdrawAsyncFailure,
} from '../../../shared/asyncFailure.ts';
import { commandResultError } from '../../../shared/errorMessages.ts';
import type { ManagedSite } from '../../../shared/siteContracts.ts';
import type { ConnectionForm, PaneId, PaneState, TabState } from './paneModel.ts';
import { PANE_IDS } from './paneModel.ts';
import { restorePaneTabs, serializePaneTabs } from './panePersistenceModel.ts';
import type { RefreshPaneOptions } from './usePaneRefresh.ts';

type RefreshPane = (
  id: PaneId,
  targetPath?: string,
  paneOverride?: PaneState,
  tabId?: string,
  options?: RefreshPaneOptions,
) => Promise<CommandResult | void>;

type ConnectPane = (
  id: PaneId,
  overrideForm?: ConnectionForm,
  paneOverride?: PaneState,
  tabId?: string,
  startPath?: string,
  options?: { openTerminal?: boolean; timeoutMs?: number; activeMode?: boolean },
) => () => Promise<void>;

/** Tells one failed write from a different one, so a repeat can stay quiet. */
function failureSignature(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    return [code, message].map((part) => (typeof part === 'string' ? part : '')).join(':');
  }
  return typeof error === 'string' ? error : '';
}

function hasPersistedTabs(persisted: PersistedTabsState | null | undefined): boolean {
  if (!persisted) return false;
  return (
    (Array.isArray(persisted.tabs) && persisted.tabs.length > 0) ||
    (typeof persisted.activeTabId === 'string' && persisted.activeTabId.length > 0)
  );
}

function hasPersistedSiteReference(persisted: PersistedTabsState | null | undefined): boolean {
  return (
    !!persisted &&
    Array.isArray(persisted.tabs) &&
    persisted.tabs.some((tab) =>
      PANE_IDS.some((id) => {
        const pane = tab.panes?.[id];
        return pane?.kind === 'remote' && typeof pane.siteId === 'string' && pane.siteId.length > 0;
      }),
    )
  );
}

/**
 * Compares the raw on-disk `tabs.json` shape with the normalized serialized
 * form independent of object key order, so unmodified sessions skip an idle
 * rewrite while repaired sessions (dropped siteId, fixed activeTabId, etc.)
 * still persist once.
 */
function persistedTabsEqual(raw: PersistedTabsState, serialized: PersistedTabsState): boolean {
  if ((raw.activeTabId ?? null) !== (serialized.activeTabId ?? null)) return false;
  if (!Array.isArray(raw.tabs) || !Array.isArray(serialized.tabs)) return false;
  if (raw.tabs.length !== serialized.tabs.length) return false;
  return serialized.tabs.every((expected, index) => {
    const actual = raw.tabs?.[index];
    if (!actual) return false;
    if (actual.id !== expected.id) return false;
    if ((actual.name ?? '') !== (expected.name ?? '')) return false;
    if (Boolean(actual.syncBrowsing) !== Boolean(expected.syncBrowsing)) return false;
    return PANE_IDS.every((id) => {
      const a = actual.panes?.[id];
      const e = expected.panes?.[id];
      if (!a || !e) return false;
      return (
        a.kind === e.kind &&
        (a.path ?? '') === (e.path ?? '') &&
        (a.siteId ?? undefined) === (e.siteId ?? undefined)
      );
    });
  });
}

interface UsePaneSessionPersistenceOptions {
  tabs: TabState[];
  activeTabId: string;
  setTabs: Dispatch<SetStateAction<TabState[]>>;
  setActiveTabId: Dispatch<SetStateAction<string>>;
  panes: Record<PaneId, PaneState>;
  saveSessionOnExit: boolean;
  refreshPane: RefreshPane;
  connectPane: ConnectPane;
  getInitialSites?: (() => Promise<ManagedSite[]>) | undefined;
}

export function usePaneSessionPersistence({
  tabs,
  activeTabId,
  setTabs,
  setActiveTabId,
  panes,
  saveSessionOnExit,
  refreshPane,
  connectPane,
  getInitialSites,
}: UsePaneSessionPersistenceOptions): boolean {
  const [hydrated, setHydrated] = useState(false);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const persistenceEnabledRef = useRef(true);
  const prevSavePropRef = useRef(saveSessionOnExit);
  const hydrationRef = useRef({
    panes,
    setTabs,
    setActiveTabId,
    refreshPane,
    connectPane,
    getInitialSites,
  });
  const latestRef = useRef({ panes, activeTabId });
  latestRef.current = { panes, activeTabId };

  // The session is one document: `tabs_set` replaces all of it, so an older
  // snapshot answering after a newer one would put back tabs the user has
  // already left. Writes therefore run one at a time, in the order their
  // snapshots were taken, and a snapshot that a newer one replaced before its
  // turn came is dropped rather than written first.
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  const revisionRef = useRef(0);
  const savedSnapshotRef = useRef<string | null>(null);
  const reportedFailureRef = useRef<{ signature: string; error: unknown } | null>(null);
  const writeFailedRef = useRef(false);

  // A disk that refuses one write refuses the next one too, and the user
  // changes tabs while it does. The first refusal is the news; repeating it
  // every 400 ms would bury whatever else the app has to say.
  const reportWriteFailure = useCallback((error: unknown) => {
    const signature = failureSignature(error);
    if (reportedFailureRef.current?.signature === signature) return;
    reportedFailureRef.current = { signature, error };
    reportAsyncFailure(error, 'session-persistence');
  }, []);

  const writeSession = useCallback(
    (state: PersistedTabsState | null) => {
      const snapshot = state === null ? null : JSON.stringify(state);
      // Nothing changed since the last write that actually landed. A write that
      // failed leaves the stored snapshot behind, so its retry still goes out.
      const revision = ++revisionRef.current;
      writeChainRef.current = writeChainRef.current.then(async () => {
        if (revisionRef.current !== revision) return;
        if (snapshot !== null && snapshot === savedSnapshotRef.current) {
          // On-disk state already matches what we want to persist (e.g. the user
          // returned to the last saved tabs after a transient write refusal).
          writeFailedRef.current = false;
          if (reportedFailureRef.current)
            withdrawAsyncFailure(reportedFailureRef.current.error, 'session-persistence');
          reportedFailureRef.current = null;
          return;
        }
        try {
          const result = state === null ? await api.tabs.clear() : await api.tabs.set(state);
          if (!result.ok) {
            writeFailedRef.current = true;
            reportWriteFailure(commandResultError(result));
            return;
          }
          savedSnapshotRef.current = snapshot;
          writeFailedRef.current = false;
          // Saved again: the refusal on screen is no longer true.
          if (reportedFailureRef.current)
            withdrawAsyncFailure(reportedFailureRef.current.error, 'session-persistence');
          reportedFailureRef.current = null;
        } catch (error) {
          writeFailedRef.current = true;
          reportWriteFailure(error);
        }
      });
      return writeChainRef.current;
    },
    [reportWriteFailure],
  );

  useLayoutEffect(
    () =>
      registerShutdownWriter('tabs', async () => {
        if (!hydrated) return;
        if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
        await writeSession(
          persistenceEnabledRef.current ? serializePaneTabs(tabs, activeTabId) : null,
        );
        if (writeFailedRef.current) throw new Error('Tabs could not be saved before exit');
      }),
    [hydrated, tabs, activeTabId, saveSessionOnExit, writeSession],
  );

  useEffect(() => {
    let cancelled = false;
    const isCancelled = () => cancelled;
    const hydrate = async () => {
      const [persisted, storedSettings] = await Promise.all([api.tabs.get(), api.settings.get()]);
      if (isCancelled()) return;

      const shouldPersistSession = storedSettings.saveSessionOnExit !== false;
      persistenceEnabledRef.current = shouldPersistSession;
      if (!shouldPersistSession && hasPersistedTabs(persisted)) void writeSession(null);

      // Only tabs with a saved siteId depend on `sites_list`; local-only
      // sessions can restore and start their initial `fs_list` right away.
      const needsSites = shouldPersistSession && hasPersistedSiteReference(persisted);
      const initial = hydrationRef.current;
      const siteList = needsSites
        ? await (initial.getInitialSites ? initial.getInitialSites() : api.sites.list())
        : [];
      if (isCancelled()) return;

      const storedDefaultLocalPath =
        typeof storedSettings.defaultLocalPath === 'string' && storedSettings.defaultLocalPath
          ? storedSettings.defaultLocalPath
          : undefined;
      const storedConnectTimeout =
        typeof storedSettings.connectTimeout === 'number'
          ? storedSettings.connectTimeout
          : undefined;
      const storedFtpActiveMode =
        typeof storedSettings.ftpActiveMode === 'boolean'
          ? storedSettings.ftpActiveMode
          : undefined;
      const restored =
        shouldPersistSession && Array.isArray(siteList)
          ? restorePaneTabs(persisted, siteList)
          : null;
      // A folder opened while the session loaded stays open: neither the
      // start folder nor the restored one may replace it.
      const { panes: startPanes, activeTabId: startTabId } = latestRef.current;
      const opened = PANE_IDS.filter((id) => {
        const pane = startPanes[id];
        return pane.kind === 'local' && (pane.loading || !!pane.path);
      });
      if (!restored) {
        PANE_IDS.forEach((id) => {
          if (startPanes[id].kind === 'local' && !opened.includes(id)) {
            reportRejection(
              initial.refreshPane(id, storedDefaultLocalPath, undefined, undefined, {
                fallbackToHome: true,
              }),
            );
          }
        });
        setHydrated(true);
        return;
      }

      // Record the hydrated on-disk snapshot only when it matches `persisted`
      // without repairs, so an unchanged startup does not rewrite `tabs.json`
      // 400 ms later while repaired sessions still save their cleaned state.
      const restoredSerialized = serializePaneTabs(restored.tabs, restored.activeTabId);
      if (persistedTabsEqual(persisted, restoredSerialized)) {
        savedSnapshotRef.current = JSON.stringify(restoredSerialized);
      }

      if (opened.length > 0) {
        // The restored active tab takes the start tab's id, so the listing
        // already on its way lands in it, and keeps the folder opened there.
        restored.tabs = restored.tabs.map((tab) =>
          tab.id === restored.activeTabId
            ? {
                ...tab,
                id: startTabId,
                panes: {
                  ...tab.panes,
                  ...Object.fromEntries(opened.map((id) => [id, startPanes[id]])),
                },
              }
            : tab,
        );
        restored.activeTabId = startTabId;
      }
      initial.setTabs(restored.tabs);
      initial.setActiveTabId(restored.activeTabId);
      restored.tabs.forEach((tab) => {
        PANE_IDS.forEach((id) => {
          const pane = tab.panes[id];
          if (tab.id === startTabId && opened.includes(id)) return;
          if (pane.kind === 'local') {
            reportRejection(
              initial.refreshPane(id, pane.path || storedDefaultLocalPath, pane, tab.id, {
                fallbackToHome: true,
              }),
            );
          } else if (pane.siteId && storedSettings.autoReconnectTabs) {
            const site = Array.isArray(siteList)
              ? siteList.find((candidate) => candidate.id === pane.siteId)
              : undefined;
            const openTerminal =
              pane.form.protocol === 'sftp' &&
              site?.protocol === 'sftp' &&
              Boolean(site.openTerminalOnConnect);
            const connectOptions = {
              ...(openTerminal ? { openTerminal: true } : {}),
              ...(storedConnectTimeout !== undefined ? { timeoutMs: storedConnectTimeout } : {}),
              ...(storedFtpActiveMode !== undefined ? { activeMode: storedFtpActiveMode } : {}),
            };
            const connect =
              Object.keys(connectOptions).length > 0
                ? initial.connectPane(id, pane.form, pane, tab.id, pane.path || '/', connectOptions)
                : initial.connectPane(id, pane.form, pane, tab.id, pane.path || '/');
            reportRejection(connect());
          }
        });
      });
      setHydrated(true);
    };

    reportRejection(hydrate());
    return () => {
      cancelled = true;
    };
    // `writeSession` is stable, so this still runs once, on mount.
  }, [writeSession]);

  useEffect(() => {
    if (!hydrated) return;
    if (saveSessionOnExit === prevSavePropRef.current) return;
    prevSavePropRef.current = saveSessionOnExit;
    const wasEnabled = persistenceEnabledRef.current;
    persistenceEnabledRef.current = saveSessionOnExit;
    if (!saveSessionOnExit && wasEnabled) {
      if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
      void writeSession(null);
    }
  }, [hydrated, saveSessionOnExit, writeSession]);

  useEffect(() => {
    if (!hydrated || !persistenceEnabledRef.current) return;
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = setTimeout(() => {
      // A failed write here is invisible until the next launch, when the
      // user's tabs come back wrong or not at all. Say so while they can act.
      void writeSession(serializePaneTabs(tabs, activeTabId));
    }, 400);
    return () => {
      if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    };
  }, [tabs, activeTabId, hydrated, saveSessionOnExit, writeSession]);

  return hydrated;
}
