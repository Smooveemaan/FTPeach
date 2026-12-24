import { readyUnsubscribe } from '../../src/platform/ipcContracts.ts';
import type { RecoveredEdit, UpdaterStatus } from '../../src/platform/ipcContracts.ts';
import type { TerminalEvent } from '../../src/platform/api/terminal.ts';
import type { LogEntry } from '../../src/shared/logEntry.ts';
import defaults from '../../src/shared/settingsDefaults.json';
import type { FileEntry } from '../../src/shared/paneContracts.ts';
import type { ManagedSite } from '../../src/shared/siteContracts.ts';

const ok = { ok: true } as const;
const unsubscribe = readyUnsubscribe(() => {});
const updateListeners = new Set<(_status: UpdaterStatus) => void>();
const emitUpdate = (status: UpdaterStatus) =>
  updateListeners.forEach((listener) => listener(status));
let lastOpenedCopyId: string | null = null;
const openWithChangedListeners = new Set<(_payload: { id: string; revision: string }) => void>();
(
  window as Window & { __emitOpenWithChanged?: ((_revision?: string) => void) | undefined }
).__emitOpenWithChanged = (revision = '1') => {
  if (!lastOpenedCopyId) return;
  const id = lastOpenedCopyId;
  openWithChangedListeners.forEach((listener) => listener({ id, revision }));
};
const appMenuListeners = new Set<(_actionId: string) => void>();
export const triggerAppMenuAction = (actionId: string) =>
  appMenuListeners.forEach((listener) => listener(actionId));

interface VisualTerminalSession {
  cols: number;
  rows: number;
  line: string;
  onEvent: (_event: TerminalEvent) => void;
}

const visualTerminals = new Map<string, VisualTerminalSession>();
let visualTerminalSeq = 0;

function encodeTerminalBase64(text: string): { data: string; bytes: number } {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return { data: btoa(binary), bytes: bytes.length };
}

function emitTerminalText(session: VisualTerminalSession, text: string) {
  const { data, bytes } = encodeTerminalBase64(text);
  session.onEvent({ event: 'output', data, bytes });
}

const localEntries: FileEntry[] = [
  { name: 'Projects', isDirectory: true, modifiedAt: '2026-08-30T12:00:00Z' },
  { name: 'Downloads', isDirectory: true, modifiedAt: '2026-08-29T08:15:00Z' },
  {
    name: 'release-notes.md',
    isDirectory: false,
    size: 18_432,
    modifiedAt: '2026-09-01T09:30:00Z',
  },
  {
    name: 'ftpeach-backup.zip',
    isDirectory: false,
    size: 7_340_032,
    modifiedAt: '2026-08-28T18:42:00Z',
  },
];

/** `?manyFiles=N` lists N files locally, enough to make the list virtualized. */
function manyFiles(): FileEntry[] | null {
  const count = Number(new URLSearchParams(window.location.search).get('manyFiles'));
  if (!count) return null;
  return Array.from({ length: count }, (_, index) => ({
    name: `file-${String(index).padStart(4, '0')}.txt`,
    isDirectory: false,
    size: 1024,
    modifiedAt: '2026-09-01T09:30:00Z',
  }));
}

const remoteEntries: FileEntry[] = [
  {
    name: 'public_html',
    isDirectory: true,
    permissions: 'drwxr-xr-x',
    modifiedAt: '2026-08-31T20:00:00Z',
  },
  {
    name: 'backups',
    isDirectory: true,
    permissions: 'drwx------',
    modifiedAt: '2026-08-27T06:40:00Z',
  },
  {
    name: 'index.html',
    isDirectory: false,
    size: 28_672,
    permissions: '-rw-r--r--',
    modifiedAt: '2026-09-01T10:05:00Z',
  },
  {
    name: 'robots.txt',
    isDirectory: false,
    size: 248,
    permissions: '-rw-r--r--',
    modifiedAt: '2026-08-22T14:12:00Z',
  },
];

const localPathAudit = new URLSearchParams(window.location.search).has('localPathAudit');
const folderAudit = new URLSearchParams(window.location.search).has('folderAudit');
const localPathAuditSites: ManagedSite[] = [
  { id: 'audit-folder', name: 'Projects', kind: 'folder', managerScope: 'localPaths' },
  {
    id: 'audit-path',
    name: 'Downloads',
    kind: 'local',
    localPath: 'C:\\Users\\developer\\Downloads',
  },
];
const sites: ManagedSite[] = [
  ...(localPathAudit ? localPathAuditSites : []),
  ...(folderAudit
    ? [
        { id: 'audit-servers', name: 'Archive', kind: 'folder' as const, parentId: null },
        { id: 'audit-sub', name: 'Projects', kind: 'folder' as const, parentId: 'audit-servers' },
      ]
    : []),
  {
    id: 'production',
    name: 'Production',
    protocol: 'sftp',
    host: 'sftp.example.com',
    port: 22,
    user: 'deploy',
    remotePath: '/var/www',
    icon: 'server',
    color: '#f59e0b',
    ...(folderAudit ? { parentId: 'audit-servers' } : {}),
  },
  {
    id: 'staging',
    name: 'Staging',
    protocol: 'webdav',
    webdavUrl: 'https://files.example.com/dav',
    user: 'editor',
    remotePath: '/',
    icon: 'cloud',
    color: '#60a5fa',
  },
  /* Three is the quicklist's cap, and the height it has to fit into is the
     tightest the connect empty state ever gets — so the fixture carries
     exactly three sites. */
  {
    id: 'archive',
    name: 'Archive',
    protocol: 'ftp',
    host: 'ftp.example.com',
    port: 21,
    user: 'archivist',
    remotePath: '/backups',
    icon: 'database',
    color: '#34d399',
  },
];

/** `?lang=ar` on the harness URL. The app takes its language (and, through
 * `i18n.dir`, the document's `dir`) from this setting, so a spec asks for an
 * RTL render the same way a user would: by choosing the language. */
const requestedLanguage = new URLSearchParams(window.location.search).get('lang');
/** `?theme=light`: the light appearance, for the guide's light screenshots. */
const requestedTheme = new URLSearchParams(window.location.search).get('theme');

const requestedExtendedLogging =
  new URLSearchParams(window.location.search).get('extendedLogging') === '1';

const settings = {
  ...defaults,
  ...(new URLSearchParams(window.location.search).has('unboundSearch')
    ? { keyboardShortcuts: { 'search-local': '' } }
    : {}),
  autoCheckUpdates: false,
  autoReconnectTabs: true,
  legacyPasswordNoticeShown: true,
  plaintextSecretNoticeShown: true,
  ...(requestedExtendedLogging
    ? { extendedLogging: true, extendedLoggingUntil: Date.now() + 23 * 60 * 60 * 1000 }
    : {}),
  ...(requestedLanguage ? { language: requestedLanguage } : {}),
  ...(requestedTheme ? { theme: requestedTheme } : {}),
};

const resolved = <T>(value: T) => Promise.resolve(value);

/** `?log=1`: a session's worth of history, every kind of line, for the log panel. */
function logHistory(): LogEntry[] {
  if (!new URLSearchParams(window.location.search).get('log')) return [];
  const base = { connectionId: 'visual-remote', ts: Date.parse('2026-09-01T10:05:00Z') };
  const lines: Omit<LogEntry, 'seq' | 'connectionId' | 'ts'>[] = [
    { kind: 'status', key: 'connecting', params: { addr: 'sftp.example.com:22' } },
    { kind: 'status', key: 'tlsInit' },
    { kind: 'command', line: 'USER deploy' },
    { kind: 'response', line: '331 Password required for deploy' },
    { kind: 'status', key: 'connected' },
    { kind: 'status', key: 'receivedEntries', params: { count: 4 } },
    { kind: 'status', key: 'davResumeUnsupportedServer', params: { expected: 206, status: 200 } },
    { kind: 'error', key: 'listFailed', params: { error: 'Permission denied' } },
  ];
  return lines.map((line, index) => ({ ...base, ...line, seq: index + 1, ts: base.ts + index }));
}

/** `?recoveredEdits=1`: edits an earlier run kept, offered once on start. */
const recoveredEdits = (): RecoveredEdit[] =>
  new URLSearchParams(window.location.search).get('recoveredEdits')
    ? [
        { name: 'index.html', remotePath: '/var/www/index.html', savedAt: '2026-09-01T10:05:00Z' },
        { name: 'notes.txt', remotePath: null, savedAt: '2026-08-31T18:20:00Z' },
      ]
    : [];

export const visualTestApi = {
  settings: {
    get: () =>
      resolved(
        new URLSearchParams(window.location.search).get('support') === '1'
          ? {
              ...settings,
              supportPromptDays: [
                '2026-09-01',
                '2026-09-02',
                '2026-09-03',
                '2026-09-04',
                '2026-09-05',
                '2026-09-06',
                '2026-09-07',
              ],
              supportPromptDismissed: false,
            }
          : settings,
      ),
    set: () => resolved(ok),
    confirmSecurityChange: () => resolved(ok),
    releaseSecurityChange: () => {},
    revealProxyPassword: () => resolved(null),
    onExtendedLoggingExpired: () => unsubscribe,
  },
  sites: {
    list: () => resolved(sites),
    save: () => resolved(ok),
    delete: () => resolved(ok),
    saveFolder: () => resolved(ok),
    deleteFolder: () => resolved(ok),
    applyLayout: () => resolved(ok),
    hasLegacySecret: () => resolved(false),
    hasPlaintextSecret: () => resolved(false),
    revealSecret: () => resolved({ ...ok, value: '' }),
  },
  tabs: {
    get: () =>
      resolved({
        activeTabId: 'production-tab',
        tabs: [
          {
            id: 'production-tab',
            name: 'Production',
            panes: {
              a: { kind: 'local' as const, path: 'C:\\Users\\developer\\Projects' },
              b: { kind: 'remote' as const, siteId: 'production', path: '/var/www' },
            },
          },
          {
            id: 'staging-tab',
            name: 'Staging',
            panes: {
              a: { kind: 'local' as const, path: 'C:\\Users\\developer\\Downloads' },
              b: { kind: 'remote' as const, siteId: 'staging', path: '/' },
            },
          },
        ],
      }),
    set: () => resolved(ok),
    clear: () => resolved(ok),
  },
  terminal: {
    open: (
      _connectionId: string,
      cols: number,
      rows: number,
      onEvent: (_event: TerminalEvent) => void,
    ) => {
      if (new URLSearchParams(window.location.search).get('terminal') === 'refused') {
        return resolved({
          ok: true as const,
          outcome: 'shellRefused' as const,
          message: 'SFTP-only account',
        });
      }
      visualTerminalSeq += 1;
      const terminalId = `visual-term-${visualTerminalSeq}`;
      const session: VisualTerminalSession = { cols, rows, line: '', onEvent };
      visualTerminals.set(terminalId, session);
      window.setTimeout(() => {
        if (visualTerminals.get(terminalId) === session) {
          emitTerminalText(session, 'deploy@sftp:~$ ');
        }
      }, 0);
      return resolved({ ok: true as const, outcome: 'opened' as const, terminalId });
    },
    write: (terminalId: string, data: string) => {
      const session = visualTerminals.get(terminalId);
      if (!session) return resolved(ok);
      for (const ch of data) {
        if (ch === '\r' || ch === '\n') {
          const cmd = session.line.trim();
          session.line = '';
          emitTerminalText(session, '\r\n');
          if (cmd === 'size') {
            emitTerminalText(session, `SIZE:${session.cols}x${session.rows}\r\n`);
          } else if (cmd === 'ansi') {
            emitTerminalText(
              session,
              '\x1b[30;107mBLK_ON_BRWHT\x1b[0m \x1b[97;40mBRWHT_ON_BLK\x1b[0m \x1b[97mBARE_BRWHT\x1b[0m\r\n',
            );
          } else if (cmd === 'flood') {
            let bulk = '';
            for (let i = 1; i <= 60; i += 1) {
              bulk += `LINE_${String(i).padStart(2, '0')}\r\n`;
            }
            emitTerminalText(session, bulk);
          } else if (cmd.startsWith('exit')) {
            const parsed = Number.parseInt(cmd.slice(4).trim(), 10);
            const code = Number.isFinite(parsed) ? parsed : 0;
            visualTerminals.delete(terminalId);
            session.onEvent({ event: 'exit', code });
            return resolved(ok);
          } else if (cmd.length > 0) {
            emitTerminalText(session, `OUT:${cmd}\r\n`);
          }
          emitTerminalText(session, 'deploy@sftp:~$ ');
        } else {
          session.line += ch;
          emitTerminalText(session, ch);
        }
      }
      return resolved(ok);
    },
    resize: (terminalId: string, cols: number, rows: number) => {
      const session = visualTerminals.get(terminalId);
      if (session) {
        session.cols = cols;
        session.rows = rows;
      }
      return resolved(ok);
    },
    ack: () => resolved(ok),
    close: (terminalId: string) => {
      visualTerminals.delete(terminalId);
      return resolved(ok);
    },
  },
  fsLocal: {
    watchDirectories: () => resolved(ok),
    onDirectoryChanged: () => unsubscribe,
    list: (path = 'C:\\Users\\developer\\Projects') =>
      resolved({ ok: true, path, entries: manyFiles() ?? localEntries }),
    homedir: () => resolved('C:\\Users\\developer'),
    drives: () => resolved([{ path: 'C:\\', label: 'Windows (C:)' }]),
    mkdir: () => resolved(ok),
    rename: () => resolved(ok),
    copyFile: () => resolved(ok),
    delete: () => resolved(ok),
    deleteBatch: (localPaths: string[]) =>
      resolved({ ok: true, items: localPaths.map((path) => ({ path, ok: true })) }),
    createFile: () => resolved(ok),
    revealPath: () => resolved(ok),
    openPath: () => resolved(ok),
    openWith: () => resolved(ok),
    selectDir: () => resolved(null),
    selectKeyFile: () => resolved(null),
    selectCaCertFile: () => resolved(null),
    // Open with… asks for a program first; the audit picks one to reach its dialog.
    selectApplication: () => resolved('C:\\Program Files\\Editor\\editor.exe'),
    pathForFile: () => null,
    isDir: () => resolved(false),
    folderStats: () =>
      resolved({
        ok: true,
        stats: {
          folders: 3,
          files: 18,
          totalBytes: 4_820_992,
          skippedLinks: 0,
          skippedUnreadable: 0,
          truncated: false,
        },
      }),
    cancelFolderStats: () => resolved(ok),
    onFolderStatsProgress: () => unsubscribe,
    onOsDragDrop: () => unsubscribe,
    setDropAllowed: () => {},
    validateCopy: () => resolved(ok),
  },
  session: {
    connect: () => resolved(ok),
    cancelConnect: () => resolved(ok),
    disconnect: () => resolved(ok),
    list: () => resolved({ ok: true, entries: remoteEntries }),
    fileMtime: () => resolved(null),
    folderStats: () =>
      resolved({
        ok: true,
        stats: {
          folders: 4,
          files: 27,
          totalBytes: 12_582_912,
          skippedLinks: 1,
          skippedUnreadable: 0,
          truncated: false,
        },
      }),
    cancelFolderStats: () => resolved(ok),
    mkdir: () => resolved(ok),
    createFile: () => resolved(ok),
    delete: () => resolved(ok),
    rename: () => resolved(ok),
    chmod: () => resolved(ok),
    trustHostKey: () => resolved(ok),
  },
  transfer: {
    upload: () => resolved(ok),
    checkResumable: () => resolved(null),
    download: () => resolved(ok),
    remoteCopy: () => resolved(ok),
    cancel: () => resolved(ok),
    cancelRemoteCopy: () => resolved(ok),
    onProgress: () => unsubscribe,
    onDragOutStarted: () => unsubscribe,
    onDragOutBatch: () => unsubscribe,
    recursive: () => new Promise<never>(() => {}),
    cancelRecursive: () => resolved(ok),
    discardRecursive: () => resolved(ok),
    validateRemoteCopy: () => resolved(ok),
  },
  updater: {
    status: () => resolved(null),
    check: () => resolved(ok),
    download: () => {
      emitUpdate({ state: 'downloading', version: '0.3.2', percent: 0 });
      let percent = 0;
      const timer = window.setInterval(() => {
        percent += 5;
        emitUpdate(
          percent < 100
            ? { state: 'downloading', version: '0.3.2', percent }
            : { state: 'downloaded', version: '0.3.2' },
        );
        if (percent >= 100) window.clearInterval(timer);
      }, 250);
      return resolved(ok);
    },
    install: () => resolved(ok),
    onStatus: (callback: (_status: UpdaterStatus) => void) => {
      const params = new URLSearchParams(window.location.search);
      const state = params.get('update');
      updateListeners.add(callback);
      if (state === 'available' || state === 'downloaded' || state === 'downloading') {
        const rawPercent = params.get('percent');
        const percent = rawPercent == null ? undefined : Number(rawPercent);
        callback(
          state !== 'downloading'
            ? { state, version: '0.3.2' }
            : {
                state,
                version: '0.3.2',
                ...(percent != null && Number.isFinite(percent) ? { percent } : {}),
              },
        );
      }
      return readyUnsubscribe(() => {
        updateListeners.delete(callback);
      });
    },
  },
  proxy: { test: () => resolved(ok) },
  openWith: {
    start: (_connectionId: string, _remotePath: string, id: string) => {
      if (new URLSearchParams(window.location.search).get('openWithChanged') === '1') {
        lastOpenedCopyId = id;
        return resolved({ ok: true, id, localPath: 'C:\\tmp\\index.html' });
      }
      return resolved(ok);
    },
    stop: () => resolved(ok),
    markSynced: () => resolved(ok),
    recoveredEdits: () => resolved(recoveredEdits()),
    revealRecoveredEdits: () => resolved(ok),
    discardRecoveredEdits: () => resolved(ok),
    applications: () => resolved([]),
    onChanged: (callback: (_payload: { id: string; revision: string }) => void) => {
      openWithChangedListeners.add(callback);
      return readyUnsubscribe(() => {
        openWithChangedListeners.delete(callback);
      });
    },
    onProgress: () => unsubscribe,
  },
  log: {
    openFolder: () => resolved(ok),
    recent: () => resolved(logHistory()),
    save: () => resolved(ok),
    exportDiagnostics: () => resolved(ok),
    onMessage: () => unsubscribe,
  },
  shortcuts: {
    onKeyDown: (callback: (_event: KeyboardEvent) => void) => {
      window.addEventListener('keydown', callback, { capture: true });
      return () => window.removeEventListener('keydown', callback, { capture: true });
    },
  },
  vault: {
    lockState: () => resolved({ configured: true, locked: false }),
    status: () =>
      resolved({
        configured: true,
        locked: false,
        systemUnlockAvailable: true,
        systemUnlockEnabled: true,
      }),
    setup: () => resolved(ok),
    unlock: () => resolved(ok),
    lock: () => resolved(ok),
    noteActivity: () => {},
    onLocked: () => unsubscribe,
    onUnlocked: () => unsubscribe,
    enableSystemUnlock: () => resolved(ok),
    unlockSystem: () => resolved(ok),
    disableSystemUnlock: () => resolved(ok),
    changePassword: () => resolved(ok),
    reset: () => resolved(ok),
    useSystemProtection: () => resolved(ok),
  },
  app: {
    version: () => resolved('0.2.0-visual'),
    isFlatpak: () => resolved(false),
    doubleClickTime: () => resolved(null),
    systemHourCycle: () => resolved<'h23'>('h23'),
    setWindowTheme: () => {},
    resetLayout: () => resolved(ok),
    exportSettings: () => resolved(ok),
    importPreview: () => resolved(ok),
    importDiscard: () => resolved(ok),
    /** `?import=sites` reports added and duplicate sites, the longest message. */
    importApply: () =>
      resolved(
        new URLSearchParams(window.location.search).get('import') === 'sites'
          ? { ok: true, sitesAdded: 12, sitesSkipped: 3 }
          : ok,
      ),
    openExternal: () => resolved(ok),
    openDevtools: () => resolved(ok),
    showSystemMenu: () => resolved(ok),
    windowReady: () => {},
    quit: () => resolved(ok),
  },
  notifications: { transfersComplete: () => resolved(ok) },
  dragOut: {
    onMotion: () => readyUnsubscribe(() => {}),
    start: () => resolved(ok),
    startLocal: () => resolved(ok),
  },
  tray: {
    setModel: () => resolved(ok),
    hideWindow: () => resolved(ok),
    /** `?tray=quitRequested` delivers that action once the app listens, as
     * closing the window with transfers running does. */
    onAction: (callback: (_action: { kind: 'quitRequested' }) => void) => {
      if (new URLSearchParams(window.location.search).get('tray') === 'quitRequested') {
        window.setTimeout(() => callback({ kind: 'quitRequested' }), 0);
      }
      return unsubscribe;
    },
  },
  appMenu: {
    setModel: () => resolved(ok),
    onAction: (callback: (_actionId: string) => void) => {
      appMenuListeners.add(callback);
      return readyUnsubscribe(() => {
        appMenuListeners.delete(callback);
      });
    },
  },
} satisfies Window['api'];
