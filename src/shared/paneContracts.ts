/** Pane identity and state, and the directory entry every listing returns. */
export type PaneKind = 'local' | 'remote';
export type PaneId = 'a' | 'b';
export type PaneStatus = 'idle' | 'connecting' | 'connected' | 'error';

export type NameConflictKind = 'file' | 'folder';
export type NameConflictAction = 'overwrite' | 'copy' | 'skip' | 'mergeSkip';
export interface NameConflictDecision {
  action: NameConflictAction;
  applyToAll?: boolean;
}
export interface NameConflictPromptOptions {
  kind?: NameConflictKind;
  /** False when moving a remote folder via native rename, which cannot merge or replace. */
  allowMerge?: boolean;
  remainingIncludesFolders?: boolean;
}

export interface FileEntry {
  name: string;
  isDirectory: boolean;
  isHidden?: boolean;
  size?: number;
  modifiedAt?: string | number | null;
  addedAt?: string | number | null;
  createdAt?: string | number | null;
  permissions?: string | null;
  owner?: string | null;
  group?: string | null;
  path?: string;
  /** Filesystem/device identifier for local mount-point directories on Unix. */
  volumeId?: string;
}

export interface FolderPropertiesTarget {
  kind: PaneKind;
  name: string;
  path: string;
  connectionId?: string | null | undefined;
  modifiedAt?: string | number | null | undefined;
  permissions?: string | null | undefined;
}

export function isHiddenEntry(entry: Pick<FileEntry, 'name' | 'isHidden'>): boolean {
  return Boolean(entry.isHidden || entry.name.startsWith('.'));
}

/** Keeps only selected names that stay visible under the current hidden-file and search filters. */
export function pruneInvisibleSelection(
  entries: readonly Pick<FileEntry, 'name' | 'isHidden'>[],
  selected: Set<string>,
  showHiddenFiles: boolean,
  filterText = '',
): Set<string> {
  if (selected.size === 0) return selected;
  const needle = filterText.toLowerCase();
  const next = new Set<string>();
  for (const entry of entries) {
    if (!selected.has(entry.name)) continue;
    if (!showHiddenFiles && isHiddenEntry(entry)) continue;
    if (needle && !entry.name.toLowerCase().includes(needle)) continue;
    next.add(entry.name);
  }
  return next.size === selected.size ? selected : next;
}
