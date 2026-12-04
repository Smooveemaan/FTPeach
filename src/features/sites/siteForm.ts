import { MAX_SITE_CONNECTIONS } from '../../platform/ipcContracts.ts';
import { DEFAULT_PORTS } from '../../shared/siteContracts.ts';
import type {
  ConnectionForm,
  ManagedSite,
  ServerSettings,
  SiteProtocol,
} from '../../shared/siteContracts.ts';

export const PENDING_FOLDER_ID = '__pending_folder__';

export type NormalizedSitePayload = Record<string, unknown> & { id?: string; name: string };

export type SiteFormErrorField =
  'name' | 'localPath' | 'host' | 'webdavUrl' | 'port' | 'maxConnections';

export type SiteFormErrorKey =
  | 'siteManagerDialog.validation.nameRequired'
  | 'siteManagerDialog.validation.localPathRequired'
  | 'siteManagerDialog.validation.addressRequired'
  | 'siteManagerDialog.validation.invalidPort'
  | 'siteManagerDialog.validation.invalidConnections';

export type SiteFormErrors = Partial<Record<SiteFormErrorField, SiteFormErrorKey>>;

export function createSiteForm(site?: ManagedSite | null): SiteForm {
  return {
    maxConnections: site?.maxConnections ? String(site.maxConnections) : '',
    kind: site?.kind === 'local' ? 'local' : 'site',
    name: site?.name || '',
    localPath: site?.localPath || '',
    protocol: site?.protocol || 'ftp',
    host: site?.host || '',
    port: site?.port ? String(site.port) : '',
    webdavUrl: site?.webdavUrl || '',
    user: site?.user || '',
    password: '',
    hasPassword: !!site?.hasPassword,
    removePassword: false,
    // The root is the default, which the field shows as its placeholder.
    remotePath: site?.remotePath === '/' ? '' : site?.remotePath || '',
    allowInvalidCert: !!site?.allowInvalidCert,
    allowCleartextAuth: !!site?.allowCleartextAuth,
    caCertPath: site?.caCertPath || '',
    encoding: site?.encoding || '',
    useKeyAuth: !!site?.useKeyAuth,
    keyPath: site?.keyPath || '',
    keyPassphrase: '',
    hasKeyPassphrase: !!site?.hasKeyPassphrase,
    removeKeyPassphrase: false,
    openTerminalOnConnect: !!site?.openTerminalOnConnect,
    parentId: site?.parentId ?? null,
    icon: site?.icon || 'bookmark',
    color: site?.color || '',
  };
}

export function siteFormsEqual(a: SiteForm, b: SiteForm): boolean {
  return (Object.keys(a) as (keyof SiteForm)[]).every((key) => a[key] === b[key]);
}

export function createPaneSiteForm(pane: {
  kind?: 'local' | 'remote';
  form: ConnectionForm;
  path: string;
  openTerminalOnConnect?: boolean;
}): SiteForm {
  if (pane.kind === 'local') {
    return {
      ...createSiteForm(),
      kind: 'local',
      name: pane.path.split(/[\\/]/).filter(Boolean).at(-1) || pane.path,
      localPath: pane.path,
    };
  }
  return {
    ...createSiteForm(),
    ...pane.form,
    name: pane.form.protocol === 'webdav' ? pane.form.webdavUrl : pane.form.host,
    remotePath: pane.path === '/' ? '' : pane.path,
    openTerminalOnConnect: pane.form.protocol === 'sftp' && !!pane.openTerminalOnConnect,
  };
}

export interface SiteFormSecrets {
  password: string;
  keyPassphrase: string;
}

/** The first free "Name (2)", "Name (3)"… for a copy; a copy of a copy counts on. */
export function duplicateName(name: string, taken: Iterable<string>): string {
  const base = name.replace(/ \(\d+\)$/, '');
  const names = new Set(taken);
  for (let n = 2; ; n += 1) {
    const candidate = `${base} (${n})`;
    if (!names.has(candidate)) return candidate;
  }
}

export function normalizeSiteForm(
  form: SiteForm,
  editingId?: string | null,
  secrets: SiteFormSecrets = { password: '', keyPassphrase: '' },
): NormalizedSitePayload {
  // A new site carries no `id` key at all rather than an `id` of `undefined`:
  // the backend tells create from update by whether the field is there.
  const id = editingId === '__new__' ? undefined : editingId || undefined;
  const identity = id === undefined ? {} : { id };
  if (form.kind === 'local') {
    return {
      ...identity,
      kind: 'local',
      name: form.name.trim(),
      localPath: form.localPath.trim(),
      parentId: form.parentId,
      icon: form.icon || 'bookmark',
      color: form.color,
    };
  }
  const defaultPort = DEFAULT_PORTS[form.protocol] || '21';
  // The form keeps the flag when the protocol changes; only SFTP signs in with a key.
  const useKeyAuth = form.protocol === 'sftp' && form.useKeyAuth;
  const openTerminalOnConnect = form.protocol === 'sftp' && form.openTerminalOnConnect;
  const server: ServerSettings = {
    protocol: form.protocol,
    host: form.host.trim(),
    // Form controls expose strings, but the typed Rust contract expects a JSON number.
    port: Number(form.port.trim() || defaultPort),
    webdavUrl: form.webdavUrl.trim(),
    user: form.user.trim(),
    remotePath: form.remotePath.trim() || '/',
    allowInvalidCert: form.allowInvalidCert,
    allowCleartextAuth: form.allowCleartextAuth,
    caCertPath: form.caCertPath,
    useKeyAuth,
    keyPath: form.keyPath,
    openTerminalOnConnect,
    // Only FTP names files in a server-chosen encoding.
    encoding: form.protocol === 'ftp' || form.protocol === 'ftps' ? form.encoding : '',
    maxConnections: Number(form.maxConnections.trim() || 0),
  };
  return {
    ...identity,
    ...server,
    name: form.name.trim(),
    password: useKeyAuth ? '' : secrets.password,
    removePassword: form.removePassword,
    keyPassphrase: secrets.keyPassphrase,
    removeKeyPassphrase: form.removeKeyPassphrase,
    parentId: form.parentId,
    icon: form.icon,
    color: form.color,
  };
}

/** Blank or 0 is no limit; otherwise one browsing connection plus at least one for transfers. */
export function isValidConnectionLimit(value: string): boolean {
  const limit = value.trim();
  return (
    limit === '' ||
    (/^\d+$/.test(limit) &&
      (Number(limit) === 0 || (Number(limit) >= 2 && Number(limit) <= MAX_SITE_CONNECTIONS)))
  );
}

export function validateSiteForm(form: SiteForm): SiteFormErrors {
  const errors: SiteFormErrors = {};
  if (!form.name.trim()) errors.name = 'siteManagerDialog.validation.nameRequired';
  if (form.kind === 'local') {
    if (!form.localPath.trim()) errors.localPath = 'siteManagerDialog.validation.localPathRequired';
    return errors;
  }
  if (form.protocol === 'webdav') {
    if (!form.webdavUrl.trim()) errors.webdavUrl = 'siteManagerDialog.validation.addressRequired';
  } else {
    if (!form.host.trim()) errors.host = 'siteManagerDialog.validation.addressRequired';
    const port = form.port.trim();
    const validPort =
      port === '' || (/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535);
    if (!validPort) errors.port = 'siteManagerDialog.validation.invalidPort';
  }
  if (!isValidConnectionLimit(form.maxConnections)) {
    errors.maxConnections = 'siteManagerDialog.validation.invalidConnections';
  }
  return errors;
}

export function canSubmitSiteForm(form: SiteForm): boolean {
  return Object.keys(validateSiteForm(form)).length === 0;
}

export interface SiteForm {
  maxConnections: string;
  kind: 'site' | 'local';
  name: string;
  localPath: string;
  protocol: SiteProtocol;
  host: string;
  port: string;
  webdavUrl: string;
  user: string;
  password: string;
  hasPassword: boolean;
  removePassword: boolean;
  remotePath: string;
  allowInvalidCert: boolean;
  allowCleartextAuth: boolean;
  caCertPath: string;
  encoding: string;
  useKeyAuth: boolean;
  keyPath: string;
  keyPassphrase: string;
  hasKeyPassphrase: boolean;
  removeKeyPassphrase: boolean;
  openTerminalOnConnect: boolean;
  parentId: string | null;
  icon: string;
  color: string;
}
