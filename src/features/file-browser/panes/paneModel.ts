import { DEFAULT_PORTS, lastProtocol } from '../../../shared/siteContracts.ts';
import type { ConnectionForm, ManagedSite, SiteProtocol } from '../../../shared/siteContracts.ts';
import type { PaneKind, PaneStatus, FileEntry, PaneId } from '../../../shared/paneContracts.ts';
import type { ErrorStackItem } from '../../../shared/errorStack.ts';
import { pushErrorItem } from '../../../shared/errorStack.ts';

export type { ConnectionForm } from '../../../shared/siteContracts.ts';
export type { PaneId, PaneKind, PaneStatus } from '../../../shared/paneContracts.ts';

export type PaneErrorOrigin = 'listing' | 'operation' | 'connection';

export interface PaneState {
  id: PaneId;
  kind: PaneKind;
  connectionId: string | null;
  sshFingerprint?: string | undefined;
  protocol: SiteProtocol | null;
  siteLabel: string;
  siteId: string | null;
  form: ConnectionForm;
  status: PaneStatus;
  /** Browse control connection failed while transfers on this session still run. */
  browseUnavailable?: boolean | undefined;
  /** Underlying connection-loss reason preserved until transfers settle. */
  browseLostMessage?: string | undefined;
  errorMessage: string;
  errorMessages: ErrorStackItem[];
  errorOrigin?: PaneErrorOrigin | undefined;
  path: string;
  /** Filesystem/device identifier of `path` for local panes (`st_dev` on Unix, drive/UNC root on Windows). */
  volumeId?: string | undefined;
  /** Ancestor breadcrumb paths residing on a different Unix device than `path`. */
  ancestorVolumes?: Record<string, string> | undefined;
  entries: FileEntry[];
  loading: boolean;
  selected: Set<string>;
  filterText: string;
  history: string[];
  future: string[];
  refreshedAt: number | null;
}
export interface TabState {
  id: string;
  name: string;
  panes: Record<PaneId, PaneState>;
  syncBrowsing: boolean;
}

export const PANE_IDS: readonly PaneId[] = ['a', 'b'];
export const otherPaneId = (id: PaneId): PaneId => (id === 'a' ? 'b' : 'a');

export const initialForm: ConnectionForm = {
  protocol: 'ftp',
  host: '',
  port: '',
  webdavUrl: '',
  user: '',
  password: '',
  allowInvalidCert: false,
  allowCleartextAuth: false,
  caCertPath: '',
  useKeyAuth: false,
  keyPath: '',
  keyPassphrase: '',
};

export const buildFormFromSite = (site: ManagedSite): ConnectionForm => {
  const protocol = site.protocol ?? 'ftp';
  return {
    protocol,
    host: site.host ?? '',
    port: site.port ? String(site.port) : DEFAULT_PORTS[protocol],
    webdavUrl: site.webdavUrl || '',
    user: site.user || '',
    password: '',
    allowInvalidCert: !!site.allowInvalidCert,
    allowCleartextAuth: !!site.allowCleartextAuth,
    caCertPath: site.caCertPath || '',
    useKeyAuth: !!site.useKeyAuth,
    keyPath: site.keyPath || '',
    keyPassphrase: '',
  };
};

// A server reply such as "[425] ... data socket ..." came over a control
// connection that is still alive; only a lost connection sends none.
export const isConnectionLoss = (error = ''): boolean =>
  !/cancel(?:ed|led) by user/i.test(error) &&
  !/\[\d{3}\]/.test(error) &&
  /connection (?:closed|reset|lost|aborted)|broken pipe|socket|unexpected eof|timed? out/i.test(
    error,
  );

/**
 * Whether a command on a connected pane failed because the connection is
 * gone, so the pane shows the error and offers to connect again. WebDAV holds
 * no connection open: a server that refuses a new one has gone too.
 */
export const isLostConnection = (errorCode: string | undefined, error = ''): boolean =>
  errorCode === 'connectionLost' ||
  errorCode === 'timedOut' ||
  errorCode === 'connectionRefused' ||
  (errorCode !== 'cancelled' && isConnectionLoss(error));

/** A pane whose connection is gone, offering to connect again: the files it listed are no longer there to see. */
export const lostConnectionPane = (errorMessage: string): Partial<PaneState> => ({
  status: 'error',
  browseUnavailable: false,
  browseLostMessage: undefined,
  loading: false,
  errorMessage,
  errorOrigin: 'connection',
  entries: [],
  selected: new Set(),
  filterText: '',
  refreshedAt: null,
});

/**
 * Browse connection is down while transfers on the same session continue:
 * keep the pane connected (no Connect screen, no failed status bar) and say so.
 */
export const browseUnavailablePane = (
  message: string,
  lostMessage?: string,
): Partial<PaneState> => ({
  loading: false,
  browseUnavailable: true,
  ...(lostMessage ? { browseLostMessage: lostMessage } : {}),
  errorMessage: message,
  errorOrigin: 'listing',
});

/** Applies a pane patch while keeping `errorMessages` stacked in sync with `errorMessage`. */
export function applyPanePatch(pane: PaneState, patch: Partial<PaneState>): PaneState {
  const next: PaneState = { ...pane, ...patch };
  if ('errorMessage' in patch && !('errorMessages' in patch)) {
    next.errorMessages = pushErrorItem(pane.errorMessages, patch.errorMessage ?? '');
  }
  return next;
}

export function makePane(id: PaneId, kind: PaneKind): PaneState {
  return {
    id,
    kind,
    connectionId: null,
    protocol: null,
    siteLabel: '',
    siteId: null,
    form: { ...initialForm, protocol: kind === 'remote' ? lastProtocol() : initialForm.protocol },
    status: 'idle',
    errorMessage: '',
    errorMessages: [],
    path: kind === 'remote' ? '/' : '',
    entries: [],
    loading: false,
    selected: new Set(),
    filterText: '',
    history: [],
    future: [],
    refreshedAt: null,
  };
}

export function makeTab(id: string): TabState {
  return {
    id,
    name: '',
    panes: { a: makePane('a', 'local'), b: makePane('b', 'remote') },
    syncBrowsing: false,
  };
}
