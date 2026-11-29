import {
  friendlyConnectError,
  friendlyError,
  webdavUrlError,
} from '../../../shared/errorMessages.ts';
import { buildFormFromSite, initialForm, otherPaneId } from './paneModel.ts';
import { reportRejection } from '../../../shared/asyncFailure.ts';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { CommandResult } from '../../../platform/ipcContracts.ts';
import type { ConnectRequest } from '../../../platform/api/session.ts';
import type { ConnectionForm, ManagedSite } from '../../../shared/siteContracts.ts';
import type { PaneId, PaneState, TabState } from './paneModel.ts';
import { api } from '../../../platform/api/index.ts';
import { adoptClosedConnections } from '../../transfers/index.ts';
import { terminalStore } from '../../terminal/index.ts';

type PanePatch = Partial<PaneState> | ((pane: PaneState) => Partial<PaneState>);
type RequestIds = Record<string, Record<PaneId, number>>;
type InFlightRefreshes = Record<string, { key: string; promise: Promise<CommandResult | void> }>;

interface PaneSessionLifecycleOptions {
  client?: Pick<Window['api'], 'session'>;
  connectTimeout: number;
  ftpActiveMode: boolean;
  panes: Record<PaneId, PaneState>;
  activeTabId: string;
  setTabs: Dispatch<SetStateAction<TabState[]>>;
  updatePane: (id: PaneId, patch: PanePatch, tabId?: string) => void;
  ensureRequestIds: (tabId: string) => RequestIds[string];
  refreshPane: (
    id: PaneId,
    path: string,
    paneOverride?: PaneState,
    tabId?: string,
  ) => Promise<CommandResult | void>;
  pushRecentSite: (siteId: string) => void;
  onVaultUnlockRequired: (retry: () => unknown) => void;
  inFlightRefreshesRef: MutableRefObject<InFlightRefreshes>;
  stopTransfersForConnection: (connectionId: string) => Promise<unknown>;
  /** The window's error line, which a working connection leaves nothing to say. */
  clearErrorMessage?: () => void;
}

export function createPaneSessionLifecycle({
  client = api,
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
  clearErrorMessage,
}: PaneSessionLifecycleOptions) {
  const closeConnection = async (connectionId: string) => {
    terminalStore.close(connectionId);
    // Cancellation is signalled synchronously; backend teardown can now cancel
    // a busy browse request instead of waiting behind its cleanup.
    const stopping = stopTransfersForConnection(connectionId);
    const results = await Promise.allSettled([stopping, client.session.disconnect(connectionId)]);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  };
  // A bookmark is named by its id: the backend reads its server and saved
  // secrets itself. A typed-in server travels with what the form holds.
  const connectRequest = (f: ConnectionForm, siteId: string | null = null): ConnectRequest =>
    siteId
      ? { kind: 'savedSite', siteId }
      : {
          kind: 'direct',
          server: {
            protocol: f.protocol,
            host: f.host,
            port: f.port && !Number.isNaN(Number(f.port)) ? Number(f.port) : null,
            webdavUrl: f.webdavUrl,
            user: f.user,
            remotePath: '/',
            allowInvalidCert: !!f.allowInvalidCert,
            allowCleartextAuth: !!f.allowCleartextAuth,
            caCertPath: f.caCertPath,
            useKeyAuth: f.protocol === 'sftp' && !!f.useKeyAuth,
            keyPath: f.keyPath,
            openTerminalOnConnect: false,
            // The connection bar has no fields for these.
            encoding: '',
            maxConnections: null,
          },
          credentials: { password: f.password, keyPassphrase: f.keyPassphrase },
        };

  const startPaneConnect = (id: PaneId, tabId = activeTabId) => {
    const pane = panes[id];
    if (pane.kind === 'remote' && (pane.status === 'connected' || pane.status === 'connecting')) {
      reportRejection(closeConnection(pane.connectionId!));
      if (pane.status === 'connecting') ensureRequestIds(tabId)[id] += 1;
    }
    updatePane(
      id,
      {
        kind: 'remote',
        status: 'idle',
        errorMessage: '',
        form: initialForm,
        sshFingerprint: undefined,
        siteLabel: '',
        siteId: null,
        path: '/',
        entries: [],
        selected: new Set(),
        filterText: '',
        history: [],
        future: [],
        refreshedAt: null,
      },
      tabId,
    );
  };

  const switchPaneToLocal = (id: PaneId, tabId = activeTabId, targetPath = '') => {
    const pane = panes[id];
    if (pane.kind === 'remote' && (pane.status === 'connected' || pane.status === 'connecting')) {
      reportRejection(closeConnection(pane.connectionId!));
      // See startPaneConnect's identical bump for why this matters.
      if (pane.status === 'connecting') ensureRequestIds(tabId)[id] += 1;
    }
    // A jump to a saved path is normal pane navigation, so it joins the Back
    // stack too — unless the pane's kind changes, which resets history/future.
    const staysLocal = pane.kind === 'local';
    const previousPath = pane.path;
    const nextPane: PaneState = {
      ...pane,
      kind: 'local',
      connectionId: null,
      sshFingerprint: undefined,
      protocol: null,
      status: 'idle',
      errorMessage: '',
      siteId: null,
      path: targetPath || '',
      ...(!staysLocal || previousPath !== (targetPath || '')
        ? { selected: new Set<string>(), filterText: '' }
        : {}),
      history:
        staysLocal && previousPath && previousPath !== (targetPath || '')
          ? [...pane.history, previousPath]
          : [],
      future: [],
    };
    updatePane(id, nextPane, tabId);
    if (panes[otherPaneId(id)].kind === 'local') {
      setTabs((prev) => prev.map((t) => (t.id !== tabId ? t : { ...t, syncBrowsing: false })));
    }
    reportRejection(refreshPane(id, targetPath, nextPane, tabId));
  };

  // Hand-editing the form detaches the pane from whatever bookmark filled it
  // in, so the bookmark's *name* has to go with its id: `siteLabel` is what
  // the source button, the tab title and the transfer rows display, and a
  // stale one would caption an ad-hoc connection with the bookmark the user
  // just edited away from (e.g. "SFTP" over a hand-typed 127.0.0.1 FTP host).
  const setPaneForm = (id: PaneId, form: ConnectionForm) =>
    updatePane(id, { form, siteId: null, siteLabel: '', sshFingerprint: undefined });

  const connectPane =
    (
      id: PaneId,
      overrideForm?: ConnectionForm,
      paneOverride?: PaneState,
      tabId = activeTabId,
      startPath = '/',
      options?: { openTerminal?: boolean },
    ) =>
    async () => {
      const pane = paneOverride || panes[id];
      const f = overrideForm || pane.form;
      const urlError = f.protocol === 'webdav' ? webdavUrlError(f.webdavUrl) : null;
      if (urlError) {
        updatePane(id, { status: 'error', errorMessage: urlError }, tabId);
        return;
      }
      if (pane.siteId) pushRecentSite(pane.siteId);
      const previousConnectionId = pane.connectionId;
      const connectionId = crypto.randomUUID();
      const requestIds = ensureRequestIds(tabId);
      const requestId = (requestIds[id] += 1);
      delete inFlightRefreshesRef.current[`${tabId}:${id}`];
      if (previousConnectionId) {
        if (pane.status === 'connecting') {
          reportRejection(client.session.cancelConnect(previousConnectionId));
        }
        reportRejection(closeConnection(previousConnectionId));
      }
      updatePane(
        id,
        {
          kind: 'remote',
          status: 'connecting',
          sshFingerprint: undefined,
          errorMessage: '',
          loading: false,
          connectionId,
          form: f,
          path: '/',
          entries: [],
          selected: new Set(),
          filterText: '',
          history: [],
          future: [],
          refreshedAt: null,
        },
        tabId,
      );
      const res = await client.session.connect(connectionId, connectRequest(f, pane.siteId), {
        timeoutMs: connectTimeout,
        activeMode: !!ftpActiveMode,
      });
      if (requestId !== requestIds[id]) {
        // This connect was superseded by a newer one; closing the orphan is
        // housekeeping the user never asked for, so a failure has nothing to
        // tell them and must not displace the newer attempt's own message.
        if (res.ok) void client.session.disconnect(connectionId);
        return;
      }
      if (res.ok) {
        // Rows a closed connection to the same server and account left can
        // be retried over this one.
        adoptClosedConnections(
          connectionId,
          JSON.stringify([f.protocol, f.host.toLowerCase(), f.port, f.webdavUrl, f.user]),
        );
        const nextPane: PaneState = {
          ...pane,
          kind: 'remote',
          status: 'connecting',
          errorMessage: '',
          protocol: f.protocol,
          sshFingerprint: res.sshFingerprint,
          history: [],
          future: [],
          connectionId,
          form: f,
        };
        updatePane(id, nextPane, tabId);
        const listing = refreshPane(id, startPath || '/', nextPane, tabId);
        const listingRequestId = requestIds[id];
        const listRes = await listing;
        if (listingRequestId !== requestIds[id]) return;
        if (listRes === undefined) return; // cancelled, or superseded, while listing
        if (listRes.ok) {
          updatePane(id, { status: 'connected', errorMessage: '' }, tabId);
          clearErrorMessage?.();
          if (f.protocol === 'sftp' && options?.openTerminal) {
            reportRejection(terminalStore.open(connectionId));
          }
        } else {
          // The listing failure below is the message worth showing; a
          // failure to close the half-open session would only overwrite it.
          void client.session.disconnect(connectionId);
          updatePane(
            id,
            {
              status: 'error',
              errorMessage:
                friendlyConnectError(
                  listRes.errorCode
                    ? { code: listRes.errorCode, message: listRes.error }
                    : listRes.error,
                ) || '',
            },
            tabId,
          );
        }
        return;
      }
      updatePane(id, { status: 'error' }, tabId);
      if (res.errorCode === 'vaultLocked') {
        updatePane(id, { status: 'idle', errorMessage: '' }, tabId);
        onVaultUnlockRequired(() => connectPane(id, f, pane, tabId, startPath, options)());
        return;
      }
      if (res.hostKeyMismatch) {
        // The backend's own window shows both fingerprints and is the
        // confirmation; a cancelled one rejects and leaves the pane idle.
        const trusted = await client.session.trustHostKey(res.hostKeyMismatch);
        if (!trusted.ok) {
          if (trusted.errorCode !== 'cancelled') {
            updatePane(
              id,
              {
                errorMessage:
                  friendlyError(
                    trusted.errorCode
                      ? { code: trusted.errorCode, message: trusted.error }
                      : trusted.error,
                  ) || '',
              },
              tabId,
            );
          }
          return;
        }
        reportRejection(connectPane(id, f, pane, tabId, startPath, options)());
        return;
      }
      updatePane(
        id,
        {
          errorMessage:
            friendlyConnectError(
              res.errorCode ? { code: res.errorCode, message: res.error } : res.error,
            ) || '',
        },
        tabId,
      );
    };

  const disconnectPane = async (id: PaneId, tabId = activeTabId) => {
    const pane = panes[id];
    if (!pane.connectionId) return;
    ensureRequestIds(tabId)[id] += 1;
    delete inFlightRefreshesRef.current[`${tabId}:${id}`];
    updatePane(
      id,
      {
        status: 'idle',
        entries: [],
        selected: new Set(),
        filterText: '',
        path: '/',
        history: [],
        future: [],
        refreshedAt: null,
        errorMessage: '',
      },
      tabId,
    );
    setTabs((prev) => prev.map((t) => (t.id !== tabId ? t : { ...t, syncBrowsing: false })));
    await closeConnection(pane.connectionId);
  };

  const cancelConnectPane = (id: PaneId, tabId = activeTabId) => {
    const pane = panes[id];
    if (pane.status !== 'connecting' || !pane.connectionId) return;
    reportRejection(client.session.cancelConnect(pane.connectionId));
    ensureRequestIds(tabId)[id] += 1;
    updatePane(id, { status: 'idle', errorMessage: '' }, tabId);
  };

  const siteConnectPane = (
    id: PaneId,
    site: ManagedSite,
    tabId = activeTabId,
    options?: { openTerminal?: boolean },
  ) => {
    const f = buildFormFromSite(site);
    const nextPane: PaneState = {
      ...panes[id],
      kind: 'remote',
      form: f,
      siteLabel: site.name,
      siteId: site.id,
      sshFingerprint: undefined,
    };
    const openTerminal =
      options?.openTerminal ?? (site.protocol === 'sftp' && Boolean(site.openTerminalOnConnect));
    updatePane(id, nextPane, tabId);
    reportRejection(
      connectPane(id, f, nextPane, tabId, site.remotePath || '/', { openTerminal })(),
    );
  };

  return {
    startPaneConnect,
    switchPaneToLocal,
    setPaneForm,
    connectPane,
    disconnectPane,
    cancelConnectPane,
    siteConnectPane,
  };
}
