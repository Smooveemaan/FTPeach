import type { MutableRefObject } from 'react';
import { useCallback, useEffect, useRef } from 'react';
import i18n from '../../../i18n/index.ts';
import type { CommandResult } from '../../../platform/ipcContracts.ts';
import { isolate } from '../../../shared/bidi.ts';
import type { FriendlyErrorInput } from '../../../shared/errorMessages.ts';
import { commandResultError, friendlyError } from '../../../shared/errorMessages.ts';
import { pruneInvisibleSelection } from '../../../shared/paneContracts.ts';
import {
  hasActiveTransfersForConnection,
  isConnectionDead,
  retainConnectionRequest,
} from '../../transfers/index.ts';
import { backendFor } from './paneBackend.ts';
import { browseUnavailablePane, isLostConnection, lostConnectionPane } from './paneModel.ts';
import type { PaneId, PaneState, TabState } from './paneModel.ts';

type UpdatePane = (
  id: PaneId,
  patch: Partial<PaneState> | ((pane: PaneState) => Partial<PaneState>),
  tabId?: string,
) => void;

export interface RefreshPaneOptions {
  /** When a startup local listing fails, open the OS home folder instead. */
  fallbackToHome?: boolean;
}

interface UsePaneRefreshOptions {
  panes: Record<PaneId, PaneState>;
  tabs?: TabState[];
  activeTabId: string;
  updatePane: UpdatePane;
  reportError: (error: FriendlyErrorInput, owner?: string) => unknown;
  withdrawError?: (error: FriendlyErrorInput, owner: string) => unknown;
  defaultLocalPath: string;
  showHiddenFiles?: boolean;
}

export type PaneRequestIds = Record<string, Record<PaneId, number>>;
export type PaneRefreshes = Record<
  string,
  {
    key: string;
    promise: Promise<CommandResult | void>;
    /** True once a startup fallback moved this slot to the OS home folder. */
    didFallback?: () => boolean;
    /** The listing again, once this one ends, for refreshes asked meanwhile. */
    again?: Promise<CommandResult | void>;
  }
>;

export interface PaneRefreshModel {
  refreshPane: (
    id: PaneId,
    targetPath?: string,
    paneOverride?: PaneState,
    tabId?: string,
    options?: RefreshPaneOptions,
  ) => Promise<CommandResult | void>;
  /**
   * Lists a pane again if it still shows `path` on the tab that was active
   * when this was made. A transfer that reports or ends after the user browsed
   * elsewhere leaves the pane where it is.
   */
  refreshPaneIfAt: (id: PaneId, path: string, tabId?: string) => Promise<CommandResult | void>;
  ensureRequestIds: (tabId: string) => Record<PaneId, number>;
  requestIdsRef: MutableRefObject<PaneRequestIds>;
  inFlightRefreshesRef: MutableRefObject<PaneRefreshes>;
}

export function usePaneRefresh({
  panes,
  tabs,
  activeTabId,
  updatePane,
  reportError,
  withdrawError = () => undefined,
  defaultLocalPath,
  showHiddenFiles = true,
}: UsePaneRefreshOptions): PaneRefreshModel {
  const showHiddenFilesRef = useRef(showHiddenFiles);
  showHiddenFilesRef.current = showHiddenFiles;
  const requestIdsRef = useRef<PaneRequestIds>({});
  const inFlightRefreshesRef = useRef<PaneRefreshes>({});
  const localRequests = useRef(
    new Map<string, { controller: AbortController; tabId: string; id: PaneId; kind: string }>(),
  );
  useEffect(() => {
    const requests = localRequests.current;
    return () => {
      for (const request of requests.values()) request.controller.abort();
      requests.clear();
    };
  }, []);
  // A pane that changed kind no longer wants the listing it started as the old
  // kind. Only those are aborted: switching Server -> Computer starts the new
  // local listing before this effect sees the new kind, and that one must live.
  const kindA = panes.a.kind;
  const kindB = panes.b.kind;
  useEffect(() => {
    const kinds: Record<PaneId, string> = { a: kindA, b: kindB };
    for (const request of localRequests.current.values()) {
      if (request.tabId === activeTabId && request.kind !== kinds[request.id]) {
        request.controller.abort();
      }
    }
  }, [activeTabId, kindA, kindB]);
  const connectionA = panes.a.kind === 'remote' ? panes.a.connectionId : null;
  const connectionB = panes.b.kind === 'remote' ? panes.b.connectionId : null;
  useEffect(() => {
    const releases = [connectionA, connectionB]
      .filter((id): id is string => !!id)
      .map(retainConnectionRequest);
    return () => releases.forEach((release) => release());
  }, [connectionA, connectionB]);

  const latestRef = useRef({ tabId: activeTabId, panes, tabs });
  latestRef.current = { tabId: activeTabId, panes, tabs };

  // The listing again after a joined one, by the refresh of the latest render.
  const refreshPaneRef = useRef<PaneRefreshModel['refreshPane']>(() => Promise.resolve());

  const ensureRequestIds = useCallback((tabId: string) => {
    if (!requestIdsRef.current[tabId]) requestIdsRef.current[tabId] = { a: 0, b: 0 };
    return requestIdsRef.current[tabId];
  }, []);

  const refreshPane = useCallback(
    async (
      id: PaneId,
      targetPath = '',
      paneOverride?: PaneState,
      tabId = activeTabId,
      options?: RefreshPaneOptions,
    ): Promise<CommandResult | void> => {
      const pane =
        paneOverride ||
        (latestRef.current.tabs
          ? latestRef.current.tabs.find((t) => t.id === tabId)?.panes[id]
          : panes[id]);
      if (!pane) return;
      const localTargetPath = targetPath || defaultLocalPath || '';
      const resolvedPath = pane.kind === 'local' ? localTargetPath : targetPath || '/';
      const refreshKey = `${pane.kind}:${pane.connectionId || ''}:${resolvedPath}`;
      const slotKey = `${tabId}:${id}`;
      const existing = inFlightRefreshesRef.current[slotKey];
      if (existing?.key === refreshKey) {
        // That listing may have been read before whatever this refresh is
        // for, so the folder is listed once more after it, one listing for
        // every refresh asked in the meantime.
        existing.again ??= existing.promise.then((settled) =>
          existing.didFallback?.()
            ? settled
            : refreshPaneRef.current(id, targetPath, paneOverride, tabId, options),
        );
        return existing.again;
      }
      localRequests.current.get(slotKey)?.controller.abort();
      const controller = new AbortController();
      const isAborted = () => controller.signal.aborted;
      localRequests.current.set(slotKey, { controller, tabId, id, kind: pane.kind });

      const releaseConnection =
        pane.kind === 'remote' && pane.connectionId
          ? retainConnectionRequest(pane.connectionId)
          : () => {};
      let fellBack = false;
      const promise = (async () => {
        const requestIds = ensureRequestIds(tabId);
        const requestId = (requestIds[id] += 1);
        updatePane(id, { loading: true }, tabId);
        const result = await backendFor(pane).list(
          pane.kind === 'local' ? localTargetPath || undefined : targetPath,
          `${slotKey}:${crypto.randomUUID()}`,
          controller.signal,
        );
        if (requestId !== requestIds[id]) return;
        if (isAborted()) {
          // Nothing newer took over this slot, so nobody else will clear the
          // spinner this listing turned on.
          updatePane(id, { loading: false }, tabId);
          return;
        }
        if (pane.kind === 'remote' && pane.connectionId && isConnectionDead(pane.connectionId)) {
          updatePane(id, { loading: false }, tabId);
          return;
        }
        if (result.ok) {
          // A local listing that came back without a path leaves the pane's
          // current path alone instead of blanking it.
          const nextPath = pane.kind === 'local' ? result.path : targetPath;
          updatePane(
            id,
            // Listing the same folder again keeps what is still there selected,
            // as selected now: the user may have chosen again while it loaded.
            // Moving to another folder clears any stale operation error from the
            // previous folder; staying in place preserves an operation error just
            // reported before this refresh.
            (current) => ({
              loading: false,
              browseUnavailable: false,
              browseLostMessage: undefined,
              ...(nextPath === undefined ? {} : { path: nextPath }),
              volumeId: pane.kind === 'local' ? result.volumeId : undefined,
              ancestorVolumes: pane.kind === 'local' ? result.ancestorVolumes : undefined,
              entries: result.entries,
              ...((nextPath ?? current.path) === current.path
                ? {
                    selected: pruneInvisibleSelection(
                      result.entries,
                      current.selected,
                      showHiddenFilesRef.current,
                      current.filterText,
                    ),
                    ...(current.browseUnavailable
                      ? { errorMessage: '', errorOrigin: undefined }
                      : {}),
                  }
                : {
                    selected: new Set<string>(),
                    filterText: '',
                    errorMessage: '',
                    errorOrigin: undefined,
                  }),
              refreshedAt: Date.now(),
            }),
            tabId,
          );
          withdrawError('', `listing:${tabId}:${id}`);
        } else if (
          pane.kind === 'remote' &&
          pane.status === 'connected' &&
          isLostConnection(result.errorCode, result.error)
        ) {
          const lostMessage =
            friendlyError(
              commandResultError(
                result.errorCode === 'connectionRefused'
                  ? { ...result, errorCode: 'connectionLost' }
                  : result,
              ),
            ) ?? '';
          if (pane.connectionId && hasActiveTransfersForConnection(pane.connectionId)) {
            updatePane(
              id,
              browseUnavailablePane(
                i18n.t('errors.browseUnavailableTransfersContinue'),
                lostMessage || undefined,
              ),
              tabId,
            );
          } else {
            // The connection is gone: the pane says so and offers to connect
            // again, instead of staying green and failing the same way each time.
            // A refusal of a server that was just answering means it went away,
            // not that its address is wrong: WebDAV opens a connection per request.
            updatePane(id, lostConnectionPane(lostMessage), tabId);
          }
        } else {
          if (
            options?.fallbackToHome &&
            pane.kind === 'local' &&
            localTargetPath &&
            result.errorCode !== 'cancelled'
          ) {
            const fallback = await backendFor(pane).list(
              undefined,
              `${slotKey}:${crypto.randomUUID()}`,
              controller.signal,
            );
            if (requestId !== requestIds[id]) return;
            if (isAborted()) {
              updatePane(id, { loading: false }, tabId);
              return;
            }
            if (fallback.ok && fallback.path) {
              fellBack = true;
              const fallbackPath = fallback.path;
              updatePane(
                id,
                () => ({
                  loading: false,
                  path: fallbackPath,
                  volumeId: fallback.volumeId,
                  ancestorVolumes: fallback.ancestorVolumes,
                  entries: fallback.entries,
                  selected: new Set<string>(),
                  filterText: '',
                  history: [],
                  future: [],
                  refreshedAt: Date.now(),
                }),
                tabId,
              );
              reportError(
                i18n.t('errors.restoredFolderUnavailable', { path: isolate(localTargetPath) }),
                `listing:${tabId}:${id}`,
              );
              return fallback;
            }
          }
          updatePane(id, { loading: false }, tabId);
          // A listing that lands after the user closed this session failed for
          // exactly the reason they asked for. Reporting it would blame the
          // server for a disconnect the user performed themselves.
          const closedOnPurpose =
            pane.kind === 'remote' && !!pane.connectionId && isConnectionDead(pane.connectionId);
          // Initial listing failures are shown by connectPane in the remote pane.
          if (!closedOnPurpose && (pane.kind !== 'remote' || pane.status !== 'connecting')) {
            reportError(commandResultError(result), `listing:${tabId}:${id}`);
          }
        }
        return result;
      })();

      inFlightRefreshesRef.current[slotKey] = {
        key: refreshKey,
        promise,
        didFallback: () => fellBack,
      };
      try {
        return await promise;
      } finally {
        releaseConnection();
        if (localRequests.current.get(slotKey)?.controller === controller)
          localRequests.current.delete(slotKey);
        // A later refresh of the same slot can have replaced or deleted this
        // entry while the promise above was in flight; the compiler still sees
        // the assignment a few lines up.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (inFlightRefreshesRef.current[slotKey]?.promise === promise) {
          delete inFlightRefreshesRef.current[slotKey];
        }
      }
    },
    [
      activeTabId,
      defaultLocalPath,
      ensureRequestIds,
      panes,
      reportError,
      updatePane,
      withdrawError,
    ],
  );

  refreshPaneRef.current = refreshPane;

  const refreshPaneIfAt = useCallback(
    (id: PaneId, path: string, tabId?: string) => {
      const latest = latestRef.current;
      const targetTabId = tabId ?? activeTabId;
      const pane = latest.tabs
        ? latest.tabs.find((tab) => tab.id === targetTabId)?.panes[id]
        : latest.tabId === targetTabId
          ? latest.panes[id]
          : undefined;
      if (!pane || pane.path !== path || (pane.kind === 'remote' && pane.status !== 'connected'))
        return Promise.resolve();
      return refreshPane(id, path, pane, targetTabId);
    },
    [activeTabId, refreshPane],
  );

  return { refreshPane, refreshPaneIfAt, ensureRequestIds, requestIdsRef, inFlightRefreshesRef };
}
