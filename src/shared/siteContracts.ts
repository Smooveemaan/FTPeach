/** Site and connection data shared by the connection bar, the panes, the site manager and IPC. */
export type SiteProtocol = 'ftp' | 'ftps' | 'sftp' | 'webdav';

const LAST_PROTOCOL_KEY = 'lastConnectionProtocol';

export function saveLastProtocol(protocol: SiteProtocol): void {
  try {
    localStorage.setItem(LAST_PROTOCOL_KEY, protocol);
  } catch {
    // Storage can be unavailable; changing protocol still works for this session.
  }
}

export function lastProtocol(): SiteProtocol {
  try {
    const protocol = localStorage.getItem(LAST_PROTOCOL_KEY);
    if (protocol === 'ftp' || protocol === 'ftps' || protocol === 'sftp' || protocol === 'webdav')
      return protocol;
  } catch {
    // Use the regular default when storage is unavailable.
  }
  return 'ftp';
}

/** What names a connection to the user: its bookmark, else its address. */
export const connectionLabel = (pane: {
  siteLabel?: string | null;
  form: Pick<ConnectionForm, 'protocol' | 'host' | 'webdavUrl'>;
}): string =>
  pane.siteLabel || (pane.form.protocol === 'webdav' ? pane.form.webdavUrl : pane.form.host) || '?';

/** The port each protocol connects to when the field is empty; WebDAV takes it from the URL. */
export const DEFAULT_PORTS: Record<SiteProtocol, string> = {
  ftp: '21',
  ftps: '21',
  sftp: '22',
  webdav: '',
};

/**
 * The port field after the protocol changes: empty or any protocol's default
 * becomes empty, so the new default applies (the field shows it as its
 * placeholder); a port the user chose stays, as in FileZilla.
 */
export function portAfterProtocolChange(port: string): string {
  const trimmed = port.trim();
  return Object.values(DEFAULT_PORTS).includes(trimmed) ? '' : port;
}
export type SiteKind = 'site' | 'local' | 'folder';

/**
 * A server as the backend stores it and connects to it: the fields of
 * `domain::ServerSettings`. It holds no secret.
 */
export interface ServerSettings {
  protocol: SiteProtocol;
  host: string;
  port: number | null;
  webdavUrl: string;
  user: string;
  /** The folder a saved site opens in. */
  remotePath: string;
  allowInvalidCert: boolean;
  /** Sending the password over an unencrypted `http://` WebDAV address. */
  allowCleartextAuth: boolean;
  caCertPath: string;
  useKeyAuth: boolean;
  keyPath: string;
  /** Whether connecting to this SFTP site also opens the integrated SSH terminal. */
  openTerminalOnConnect: boolean;
  /** FTP file name encoding; empty means UTF-8. */
  encoding: string;
  /** `0` or `null` is no limit. */
  maxConnections: number | null;
}

export interface ConnectionForm {
  protocol: SiteProtocol;
  host: string;
  port: string;
  webdavUrl: string;
  user: string;
  password: string;
  allowInvalidCert: boolean;
  /** Sending the password over an unencrypted `http://` WebDAV address. */
  allowCleartextAuth: boolean;
  caCertPath: string;
  useKeyAuth: boolean;
  keyPath: string;
  keyPassphrase: string;
}

/**
 * An entry of `sites_list`: a server bookmark, a local folder or a folder.
 * The server fields are present on a bookmark and absent on the other two.
 */
export interface ManagedSite extends Partial<ServerSettings> {
  id: string;
  kind?: SiteKind;
  name: string;
  parentId?: string | null;
  managerScope?: 'bookmarks' | 'localPaths' | null;
  localPath?: string;
  hasPassword?: boolean;
  hasKeyPassphrase?: boolean;
  icon?: string | null;
  color?: string | null;
}

/** The public connection address, without credentials. */
export function connectionAddress(form: ConnectionForm): string {
  if (form.protocol === 'webdav') {
    try {
      const url = new URL(form.webdavUrl.trim());
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
      const port = url.port || (url.protocol === 'https:' ? '443' : '80');
      return `${url.protocol}//${url.hostname}:${port}${url.pathname}${url.search}${url.hash}`;
    } catch {
      return '';
    }
  }
  const host = form.host.trim();
  if (!host) return '';
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${bracketed}:${form.port.trim() || DEFAULT_PORTS[form.protocol]}`;
}
