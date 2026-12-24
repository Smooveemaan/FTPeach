import { getCurrentWebview } from '@tauri-apps/api/webview';
import {
  checkedResponse,
  commandFailure,
  isCommandRecord,
  isFileEntry,
  isFolderStats,
  isFolderStatsProgress,
  isRecord,
  optionalString,
  voidOutcome,
} from '../ipcContracts.ts';
import type {
  CommandResult,
  EventRegistrar,
  FolderStatsProgress,
  FolderStatsResult,
  InvokeFn,
} from '../ipcContracts.ts';
import type { FileEntry } from '../../shared/paneContracts.ts';
import { reportAsyncFailure } from '../../shared/asyncFailure.ts';
import { hostPlatform } from '../os.ts';

export interface FilesystemListResult extends CommandResult {
  path: string;
  entries: FileEntry[];
  volumeId?: string;
  ancestorVolumes?: Record<string, string>;
}

export interface OsDragDropPayload {
  type: string;
  paths: string[] | null;
  point: { x: number; y: number } | null;
}
export interface LocalDrive {
  path: string;
  label: string;
}
export interface SelectedSshKey {
  path: string;
  isRsa: boolean;
}
export interface FsDeleteBatchItem extends CommandResult {
  path: string;
}
export interface FsDeleteBatchResult extends CommandResult {
  items: FsDeleteBatchItem[];
}

function isDeleteBatchItem(value: unknown): value is FsDeleteBatchItem {
  return (
    isRecord(value) &&
    typeof value.path === 'string' &&
    typeof value.ok === 'boolean' &&
    (value.error === undefined || typeof value.error === 'string') &&
    (value.errorCode === undefined || typeof value.errorCode === 'string')
  );
}

let rootDriveLabel = 'Macintosh HD';

export function getRootDriveLabel(): string {
  return rootDriveLabel;
}

export function setRootDriveLabel(label: string): void {
  if (label) rootDriveLabel = label;
}

function onOsDragDrop(callback: (payload: OsDragDropPayload) => void) {
  let unlisten: (() => void) | null = null;
  let cancelled = false;
  getCurrentWebview()
    .onDragDropEvent((event) => {
      const payload = event.payload;
      // workaround: Wry's WKWebView drag events use AppKit points, not physical pixels.
      const ratio =
        hostPlatform() === 'macos'
          ? Number(document.documentElement.dataset.interfaceScale || 100) / 100
          : window.devicePixelRatio || 1;
      const position = 'position' in payload ? payload.position : null;
      const paths = 'paths' in payload ? payload.paths : null;
      const point = position ? { x: position.x / ratio, y: position.y / ratio } : null;
      callback({ type: payload.type, paths: paths || null, point });
    })
    .then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    })
    // Without this listener, dragging files in from Explorer silently does
    // nothing — a failure worth surfacing rather than swallowing.
    .catch(reportAsyncFailure);
  return () => {
    cancelled = true;
    if (unlisten) unlisten();
  };
}

let dropAllowed = true;

/** Whether the spot under a drag from Explorer takes the drop: the cursor
 * Windows shows there. Sent only when it changes. */
function setDropAllowed(invoke: InvokeFn, allowed: boolean) {
  if (allowed === dropAllowed) return;
  dropAllowed = allowed;
  invoke('app_set_drop_allowed', { allowed }).catch(reportAsyncFailure);
}

/** What `fs_list` answers when it worked. */
interface FilesystemList {
  path: string;
  entries: FileEntry[];
  volumeId?: string;
  ancestorVolumes?: Record<string, string>;
}

function isStringMap(value: unknown): value is Record<string, string> {
  return isCommandRecord(value) && Object.values(value).every((entry) => typeof entry === 'string');
}

function isFilesystemList(value: unknown): value is FilesystemList {
  return (
    isRecord(value) &&
    typeof value.path === 'string' &&
    Array.isArray(value.entries) &&
    value.entries.every(isFileEntry) &&
    optionalString(value.volumeId) &&
    (value.ancestorVolumes === undefined || isStringMap(value.ancestorVolumes))
  );
}

function isLocalDrive(value: unknown): value is LocalDrive {
  return isRecord(value) && typeof value.path === 'string' && typeof value.label === 'string';
}

function isSelectedSshKey(value: unknown): value is SelectedSshKey {
  return isRecord(value) && typeof value.path === 'string' && typeof value.isRsa === 'boolean';
}

const isOptionalPath = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

export function createFilesystemApi(invoke: InvokeFn, onEvent: EventRegistrar) {
  // Only one native file/folder picker may be in flight at a time so rapid
  // clicks never stack duplicate OS dialogs.
  let dialogInFlight = false;
  const exclusiveDialog = <T>(open: () => Promise<T | null>): Promise<T | null> => {
    if (dialogInFlight) return Promise.resolve(null);
    dialogInFlight = true;
    return open().finally(() => {
      dialogInFlight = false;
    });
  };

  // A cancelled native dialog and a failed one are the same thing to every
  // caller — no path was chosen — so these normalize to null instead of
  // widening every call site with a CommandResult.
  const selection = (command: string) =>
    exclusiveDialog(() => checkedResponse(command, invoke(command), isOptionalPath, () => null));

  return {
    watchDirectories: (paths: string[]) => voidOutcome(invoke, 'fs_watch_directories', { paths }),
    onDirectoryChanged: onEvent<string>(
      'fs:directoryChanged',
      (value): value is string => typeof value === 'string' && value.startsWith('/'),
    ),
    list: (
      localPath?: string,
      requestKey?: string,
      signal?: AbortSignal,
    ): Promise<FilesystemListResult> => {
      if (signal?.aborted)
        return Promise.resolve({
          ok: false,
          errorCode: 'cancelled',
          path: localPath ?? '',
          entries: [],
        });
      const cancel = () => {
        if (requestKey) void invoke('fs_cancel_list', { requestKey }).catch(reportAsyncFailure);
      };
      const result = checkedResponse(
        'fs_list',
        invoke('fs_list', { localPath, ...(requestKey ? { requestKey } : {}) }),
        isFilesystemList,
        (raw): FilesystemListResult => ({
          ...commandFailure('fs_list', raw),
          path: localPath ?? '',
          entries: [],
        }),
      ).then((listing) => ('ok' in listing ? listing : { ok: true, ...listing }));
      signal?.addEventListener('abort', cancel, { once: true });
      return result.finally(() => signal?.removeEventListener('abort', cancel));
    },
    homedir: (): Promise<string | null> =>
      checkedResponse(
        'fs_homedir',
        invoke('fs_homedir'),
        (value): value is string => typeof value === 'string' && value !== '',
        () => null,
      ),
    drives: async (): Promise<LocalDrive[]> => {
      const list = await checkedResponse(
        'fs_drives',
        invoke('fs_drives'),
        (value): value is LocalDrive[] => Array.isArray(value) && value.every(isLocalDrive),
        () => [],
      );
      const root = list.find((d) => d.path === '/');
      if (root?.label) setRootDriveLabel(root.label);
      return list;
    },
    mkdir: (localPath: string) => voidOutcome(invoke, 'fs_mkdir', { localPath }),
    rename: (oldPath: string, newPath: string, overwrite: boolean) =>
      voidOutcome(invoke, 'fs_rename', {
        oldPath,
        newPath,
        overwrite,
      }),
    copyFile: (sourcePath: string, destPath: string, overwrite = false) =>
      voidOutcome(invoke, 'fs_copy_file', { sourcePath, destPath, overwrite }),
    validateCopy: (sourcePath: string, destPath: string) =>
      voidOutcome(invoke, 'fs_validate_copy', { sourcePath, destPath }),
    delete: (localPath: string, permanent = false) =>
      voidOutcome(invoke, 'fs_delete', { localPath, permanent }),
    deleteBatch: (localPaths: string[], permanent = false): Promise<FsDeleteBatchResult> =>
      checkedResponse(
        'fs_delete_batch',
        invoke('fs_delete_batch', { localPaths, permanent }),
        (value): value is FsDeleteBatchItem[] =>
          Array.isArray(value) && value.every(isDeleteBatchItem),
        (raw): FsDeleteBatchResult => ({ ...commandFailure('fs_delete_batch', raw), items: [] }),
      ).then((result) => (Array.isArray(result) ? { ok: true, items: result } : result)),
    createFile: (localPath: string) => voidOutcome(invoke, 'fs_create_file', { localPath }),
    revealPath: (localPath: string) => voidOutcome(invoke, 'fs_reveal_path', { localPath }),
    openWith: (localPath: string, application?: string, choose = false) =>
      voidOutcome(invoke, 'fs_open_with', { localPath, application, choose }),
    openPath: async (localPath: string): Promise<CommandResult> => {
      const executable = await checkedResponse(
        'fs_is_executable',
        invoke('fs_is_executable', { localPath }),
        (value): value is boolean => typeof value === 'boolean',
        (raw) => commandFailure('fs_is_executable', raw),
      );
      if (typeof executable !== 'boolean') return executable;
      return voidOutcome(invoke, executable ? 'fs_execute_path' : 'fs_open_document', {
        localPath,
      });
    },
    selectDir: () => selection('dialog_select_local_dir'),
    selectKeyFile: (): Promise<SelectedSshKey | null> =>
      exclusiveDialog(() =>
        checkedResponse(
          'dialog_select_key_file',
          invoke('dialog_select_key_file'),
          (value): value is SelectedSshKey | null => value === null || isSelectedSshKey(value),
          () => null,
        ),
      ),
    selectCaCertFile: () => selection('dialog_select_ca_cert_file'),
    selectApplication: () => selection('dialog_select_application'),
    pathForFile: (file: File & { path?: string }) => file.path || null,
    isDir: (localPath: string): Promise<boolean> =>
      checkedResponse(
        'fs_is_dir',
        invoke('fs_is_dir', { localPath }),
        (value): value is boolean => typeof value === 'boolean',
        () => false,
      ),
    folderStats: (requestId: string, localPath: string): Promise<FolderStatsResult> =>
      checkedResponse(
        'fs_folder_stats',
        invoke('fs_folder_stats', { requestId, localPath }),
        isFolderStats,
        (raw): FolderStatsResult => commandFailure('fs_folder_stats', raw),
      ).then((result) => ('ok' in result ? result : { ok: true, stats: result })),
    cancelFolderStats: (requestId: string) =>
      voidOutcome(invoke, 'fs_cancel_folder_stats', { requestId }),
    onFolderStatsProgress: onEvent<FolderStatsProgress>(
      'folder-stats:progress',
      isFolderStatsProgress,
    ),
    onOsDragDrop,
    setDropAllowed: (allowed: boolean) => setDropAllowed(invoke, allowed),
  };
}
