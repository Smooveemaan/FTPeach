/** Pane identity and state, and the directory entry every listing returns. */
export type PaneKind = 'local' | 'remote';
export type PaneId = 'a' | 'b';
export type PaneStatus = 'idle' | 'connecting' | 'connected' | 'error';

export type NameConflictKind = 'file' | 'folder';
export type NameConflictAction =
  'overwrite' | 'overwriteIfNewer' | 'copy' | 'skip' | 'mergeSkip' | 'resume';
export interface NameConflictDecision {
  action: NameConflictAction;
  applyToAll?: boolean;
}
export interface ConflictFileDetails {
  path: string;
  size?: number | null | undefined;
  modifiedAt?: string | number | null | undefined;
  modifiedAtPrecision?: 'exact' | 'coarse' | null | undefined;
}
export type ConflictTimeRelation = 'sourceNewer' | 'targetNewer' | 'ambiguous' | 'unknown';
export type ConflictSizeRelation = 'sourceLarger' | 'targetLarger' | 'same' | 'unknown';
export interface ConflictComparison {
  timeRelation: ConflictTimeRelation;
  sizeRelation: ConflictSizeRelation;
}

/**
 * Parses an entry's modification time in epoch seconds only when it is known
 * to carry exact UTC seconds (rejecting coarse FTP `LIST` dates and missing values).
 */
export function exactModifiedSeconds(
  entry: Pick<ConflictFileDetails, 'modifiedAt' | 'modifiedAtPrecision'> | null | undefined,
): number | null {
  if (!entry || entry.modifiedAtPrecision !== 'exact') return null;
  const raw = entry.modifiedAt;
  if (raw === null || raw === undefined || raw === '') return null;
  const ms = typeof raw === 'number' ? raw : Date.parse(raw);
  return Number.isFinite(ms) ? Math.trunc(ms / 1000) : null;
}

/**
 * Compares source and destination metadata under ADR 0005's 1-second boundary:
 * timestamps within 1 second (or missing/coarse) are never treated as strictly newer.
 */
export function compareConflictFiles(
  source:
    Pick<ConflictFileDetails, 'size' | 'modifiedAt' | 'modifiedAtPrecision'> | null | undefined,
  destination:
    Pick<ConflictFileDetails, 'size' | 'modifiedAt' | 'modifiedAtPrecision'> | null | undefined,
): ConflictComparison {
  const srcSec = exactModifiedSeconds(source);
  const dstSec = exactModifiedSeconds(destination);
  let timeRelation: ConflictTimeRelation;
  if (srcSec === null || dstSec === null) {
    timeRelation = 'unknown';
  } else {
    const diff = srcSec - dstSec;
    if (diff > 1) timeRelation = 'sourceNewer';
    else if (diff < -1) timeRelation = 'targetNewer';
    else timeRelation = 'ambiguous';
  }

  const srcSize =
    typeof source?.size === 'number' && Number.isFinite(source.size) ? source.size : null;
  const dstSize =
    typeof destination?.size === 'number' && Number.isFinite(destination.size)
      ? destination.size
      : null;
  let sizeRelation: ConflictSizeRelation;
  if (srcSize === null || dstSize === null) {
    sizeRelation = 'unknown';
  } else if (srcSize > dstSize) {
    sizeRelation = 'sourceLarger';
  } else if (srcSize < dstSize) {
    sizeRelation = 'targetLarger';
  } else {
    sizeRelation = 'same';
  }

  return { timeRelation, sizeRelation };
}
export interface NameConflictPromptOptions {
  kind?: NameConflictKind;
  /** False when moving a remote folder via native rename, which cannot merge or replace. */
  allowMerge?: boolean;
  remainingIncludesFolders?: boolean;
  source?: ConflictFileDetails | undefined;
  destination?: ConflictFileDetails | undefined;
  /** Verified FTPeach partial/staging bytes; when > 0, offers Resume. */
  resumableBytes?: number | undefined;
  /** True when an automatic "if newer" rule fell back to asking due to missing/coarse/1s mtime. */
  uncertainTimestamp?: boolean | undefined;
}

export interface FileEntry {
  name: string;
  isDirectory: boolean;
  isHidden?: boolean;
  size?: number;
  modifiedAt?: string | number | null;
  modifiedAtPrecision?: 'exact' | 'coarse' | null;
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
