import { DEFAULT_PORTS } from '../../shared/siteContracts.ts';
import { compareNaturalNames, naturalCollator } from '../../shared/naturalSort.ts';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import type { Translate } from '../../shared/translate.ts';
import { siteMeta } from './siteMeta.ts';

export const MAX_FOLDER_DEPTH = 4;

export type SiteSortMode = 'manual' | 'name' | 'protocol';
export type SiteManagerKind = 'bookmarks' | 'localPaths';
type SiteIdentityCandidate = Pick<ManagedSite, 'name'> & Partial<ManagedSite>;

const SORT_MODE_STORAGE_PREFIX = 'bookmarkSortMode:';
const COLLAPSED_FOLDERS_STORAGE_KEY = 'collapsedBookmarkFolders';

export function loadSortMode(scope: SiteManagerKind): SiteSortMode {
  try {
    const raw = localStorage.getItem(`${SORT_MODE_STORAGE_PREFIX}${scope}`);
    if (raw === 'manual' || raw === 'name') return raw;
    if (raw === 'protocol' && scope === 'bookmarks') return raw;
  } catch {
    // Storage can be unavailable; default sorting still works for this session.
  }
  return 'manual';
}

export function saveSortMode(scope: SiteManagerKind, mode: SiteSortMode): void {
  try {
    const safeMode = scope === 'localPaths' && mode === 'protocol' ? 'manual' : mode;
    localStorage.setItem(`${SORT_MODE_STORAGE_PREFIX}${scope}`, safeMode);
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

export function loadCollapsedFolderIds(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_FOLDERS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((id): id is string => typeof id === 'string' && id.length > 0));
    }
  } catch {
    // Ignore malformed or unavailable storage.
  }
  return new Set();
}

export function saveCollapsedFolderIds(ids: ReadonlySet<string>): void {
  try {
    localStorage.setItem(COLLAPSED_FOLDERS_STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

export function normalizeFolderName(name: string): string {
  return name.trim().toLowerCase();
}

export function entriesForManager(
  entries: readonly ManagedSite[],
  managerKind: SiteManagerKind,
): ManagedSite[] {
  const isLocalPathManager = managerKind === 'localPaths';
  const rawFolders = entries.filter(
    (entry) =>
      entry.kind === 'folder' &&
      (isLocalPathManager
        ? entry.managerScope === 'localPaths'
        : entry.managerScope !== 'localPaths'),
  );
  const folderMap = new Map(rawFolders.map((folder) => [folder.id, folder]));

  // Break dangling links or corrupted cycles on folders so tree walks stay acyclic.
  const folders = rawFolders.map((folder) => {
    const pid = folder.parentId || null;
    if (!pid) return folder;
    if (pid === folder.id || !folderMap.has(pid)) {
      return { ...folder, parentId: null };
    }
    const seen = new Set<string>([folder.id]);
    let cursor: string | null = pid;
    while (cursor) {
      if (seen.has(cursor)) return { ...folder, parentId: null };
      seen.add(cursor);
      const next = folderMap.get(cursor);
      cursor = next?.parentId || null;
    }
    return folder;
  });

  const folderIds = new Set(folders.map((folder) => folder.id));
  const items = entries
    .filter((entry) =>
      isLocalPathManager
        ? entry.kind === 'local'
        : entry.kind !== 'folder' && entry.kind !== 'local',
    )
    .map((entry) =>
      entry.parentId && !folderIds.has(entry.parentId) ? { ...entry, parentId: null } : entry,
    );
  return [...folders, ...items];
}

/** 1-based depth of a folder (root folder = 1, max = MAX_FOLDER_DEPTH). 0 if not a folder. */
export function folderDepth(
  folderId: string | null | undefined,
  entriesById: ReadonlyMap<string, ManagedSite>,
): number {
  if (!folderId) return 0;
  let depth = 0;
  let cursor: string | null | undefined = folderId;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor)) {
    const entry = entriesById.get(cursor);
    if (!entry || entry.kind !== 'folder') break;
    seen.add(cursor);
    depth += 1;
    cursor = entry.parentId || null;
  }
  return depth;
}

/** Folder levels in the subtree rooted at `folderId`, counting `folderId` itself (leaf = 1). */
export function maxSubtreeDepth(folderId: string, entries: readonly ManagedSite[]): number {
  const childrenByParent = new Map<string, string[]>();
  for (const entry of entries) {
    if (entry.kind !== 'folder' || !entry.parentId) continue;
    const list = childrenByParent.get(entry.parentId);
    if (list) list.push(entry.id);
    else childrenByParent.set(entry.parentId, [entry.id]);
  }
  const visited = new Set<string>([folderId]);
  const walk = (id: string): number => {
    let deepest = 0;
    for (const childId of childrenByParent.get(id) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      deepest = Math.max(deepest, walk(childId));
      visited.delete(childId);
    }
    return 1 + deepest;
  };
  return walk(folderId);
}

/** All descendant folder ids under `folderId` (excluding `folderId` itself). */
export function descendantFolderIds(
  folderId: string,
  entries: readonly ManagedSite[],
): Set<string> {
  const result = new Set<string>();
  const stack = [folderId];
  while (stack.length > 0) {
    const pid = stack.pop()!;
    for (const entry of entries) {
      if (entry.kind === 'folder' && entry.parentId === pid && !result.has(entry.id)) {
        result.add(entry.id);
        stack.push(entry.id);
      }
    }
  }
  return result;
}

export function canCreateSubfolder(
  parentId: string | null | undefined,
  entriesById: ReadonlyMap<string, ManagedSite>,
): boolean {
  if (!parentId) return true;
  const depth = folderDepth(parentId, entriesById);
  return depth > 0 && depth < MAX_FOLDER_DEPTH;
}

export function hasDuplicateSiblingFolder(
  entries: readonly ManagedSite[],
  name: string,
  parentId: string | null,
  excludeId: string | null = null,
): boolean {
  const needle = normalizeFolderName(name);
  if (!needle) return false;
  return entries.some(
    (entry) =>
      entry.kind === 'folder' &&
      entry.id !== excludeId &&
      (entry.parentId || null) === (parentId || null) &&
      normalizeFolderName(entry.name) === needle,
  );
}

export function canReparentFolder(
  folderId: string,
  targetParentId: string | null,
  entries: readonly ManagedSite[],
  entriesById: ReadonlyMap<string, ManagedSite>,
): boolean {
  const folder = entriesById.get(folderId);
  if (!folder || folder.kind !== 'folder') return false;
  if (targetParentId === folderId) return false;
  if (targetParentId !== null) {
    const target = entriesById.get(targetParentId);
    if (!target || target.kind !== 'folder') return false;
    if (descendantFolderIds(folderId, entries).has(targetParentId)) return false;
    if (
      folderDepth(targetParentId, entriesById) + maxSubtreeDepth(folderId, entries) >
      MAX_FOLDER_DEPTH
    ) {
      return false;
    }
  }
  if (
    (folder.parentId || null) !== targetParentId &&
    hasDuplicateSiblingFolder(entries, folder.name, targetParentId, folderId)
  ) {
    return false;
  }
  return true;
}

export function folderPathSegments(
  folderId: string | null | undefined,
  entriesById: ReadonlyMap<string, ManagedSite>,
): string[] {
  if (!folderId) return [];
  const parts: string[] = [];
  const seen = new Set<string>();
  let cursor: string | null | undefined = folderId;
  while (cursor && !seen.has(cursor)) {
    const entry = entriesById.get(cursor);
    if (!entry || entry.kind !== 'folder') break;
    seen.add(cursor);
    parts.unshift(entry.name);
    cursor = entry.parentId || null;
  }
  return parts;
}

export function folderPathLabel(
  folderId: string | null | undefined,
  entriesById: ReadonlyMap<string, ManagedSite>,
): string {
  return folderPathSegments(folderId, entriesById).join(' / ');
}

export interface FolderBranchStats {
  subfolders: number;
  directItems: number;
  totalItems: number;
  hasDirectChildren: boolean;
}

export function folderBranchStats(
  folderId: string,
  entries: readonly ManagedSite[],
): FolderBranchStats {
  const subIds = descendantFolderIds(folderId, entries);
  const allFolderIds = new Set<string>([folderId, ...subIds]);
  let directItems = 0;
  let totalItems = 0;
  let directSubfolders = 0;
  for (const entry of entries) {
    if (entry.kind === 'folder') {
      if (entry.parentId === folderId) directSubfolders += 1;
      continue;
    }
    if (entry.parentId === folderId) directItems += 1;
    if (entry.parentId && allFolderIds.has(entry.parentId)) totalItems += 1;
  }
  return {
    subfolders: subIds.size,
    directItems,
    totalItems,
    hasDirectChildren: directSubfolders > 0 || directItems > 0,
  };
}

export interface FolderPathOption {
  id: string;
  label: string;
  depth: number;
}

export interface GroupedSiteEntries {
  entriesById: Map<string, ManagedSite>;
  foldersByParent: Map<string | null, ManagedSite[]>;
  sitesByParent: Map<string | null, ManagedSite[]>;
}

/** Groups folders and bookmarks by their valid parent folder id (orphans land at root `null`). */
export function groupEntriesByParent(entries: readonly ManagedSite[]): GroupedSiteEntries {
  const entriesById = new Map<string, ManagedSite>(entries.map((entry) => [entry.id, entry]));
  const foldersByParent = new Map<string | null, ManagedSite[]>();
  const sitesByParent = new Map<string | null, ManagedSite[]>();
  for (const entry of entries) {
    const pid =
      entry.parentId &&
      entry.parentId !== entry.id &&
      entriesById.get(entry.parentId)?.kind === 'folder'
        ? entry.parentId
        : null;
    const map = entry.kind === 'folder' ? foldersByParent : sitesByParent;
    const list = map.get(pid);
    if (list) list.push(entry);
    else map.set(pid, [entry]);
  }
  return { entriesById, foldersByParent, sitesByParent };
}

/** Formats "N folders, M bookmarks/local paths" for folder and multi-select inspectors. */
export function formatBranchSummary(
  folderCount: number,
  itemCount: number,
  isLocalPathManager: boolean,
  t: Translate,
): string {
  if (folderCount === 0 && itemCount === 0) return t('filePane.emptyFolder');
  const itemKey = isLocalPathManager
    ? 'siteManagerDialog.folderInspector.localPaths'
    : 'siteManagerDialog.folderInspector.bookmarks';
  if (folderCount === 0) return t(itemKey, { count: itemCount });
  const foldersText = t('filePane.summaryFolders', { count: folderCount });
  if (itemCount === 0) return foldersText;
  return t('filePane.summaryFoldersAndFiles', {
    folders: foldersText,
    files: t(itemKey, { count: itemCount }),
  });
}

/** Preorder folder path options, optionally excluding a folder, its subtree, and too-deep targets. */
export function orderedFolderOptions(
  entries: readonly ManagedSite[],
  options: { excludeFolderId?: string | null; maxAllowedDepth?: number } = {},
): FolderPathOption[] {
  const { excludeFolderId = null, maxAllowedDepth = MAX_FOLDER_DEPTH } = options;
  const { entriesById, foldersByParent } = groupEntriesByParent(entries);
  const excluded = new Set<string>();
  if (excludeFolderId) {
    excluded.add(excludeFolderId);
    for (const id of descendantFolderIds(excludeFolderId, entries)) excluded.add(id);
  }
  const result: FolderPathOption[] = [];
  const visited = new Set<string>();
  const walk = (parentId: string | null, depth: number) => {
    for (const folder of foldersByParent.get(parentId) ?? []) {
      if (visited.has(folder.id) || excluded.has(folder.id)) continue;
      visited.add(folder.id);
      if (depth <= maxAllowedDepth) {
        result.push({
          id: folder.id,
          label: folderPathLabel(folder.id, entriesById),
          depth,
        });
      }
      walk(folder.id, depth + 1);
    }
  };
  walk(null, 1);
  return result;
}

export function connectionIdentity(entry: SiteIdentityCandidate): string {
  if (entry.kind === 'local')
    return `local|${String(entry.localPath || '')
      .trim()
      .toLowerCase()}`;
  const address = entry.protocol === 'webdav' ? entry.webdavUrl : entry.host;
  // An empty port is the protocol's default, so 22 and none are the same SFTP server.
  // WebDAV takes its port from the URL, so any legacy stored port field is ignored.
  const port =
    entry.protocol === 'webdav'
      ? ''
      : entry.port || (entry.protocol && DEFAULT_PORTS[entry.protocol]);
  return [entry.protocol, address, port, entry.user || '']
    .map((value) =>
      String(value || '')
        .trim()
        .toLowerCase(),
    )
    .join('|');
}

export function findProbableDuplicate(
  entries: readonly ManagedSite[],
  candidate: SiteIdentityCandidate,
  editingId: string | null = null,
): ManagedSite | null {
  const identity = connectionIdentity(candidate);
  if (!identity.replaceAll('|', '')) return null;
  return (
    entries.find(
      (entry) =>
        entry.kind !== 'folder' && entry.id !== editingId && connectionIdentity(entry) === identity,
    ) || null
  );
}

export function sortManagedEntries(
  entries: readonly ManagedSite[],
  mode: SiteSortMode,
): readonly ManagedSite[] {
  if (mode === 'manual') return entries;
  const { foldersByParent, sitesByParent: itemsByParent } = groupEntriesByParent(entries);
  const collator = naturalCollator();
  const compareName = (left: ManagedSite, right: ManagedSite) =>
    compareNaturalNames(left.name, right.name, collator);
  const compare =
    mode === 'protocol'
      ? (left: ManagedSite, right: ManagedSite) =>
          String(left.kind === 'local' ? 'local' : left.protocol).localeCompare(
            String(right.kind === 'local' ? 'local' : right.protocol),
          ) || compareName(left, right)
      : compareName;

  const sorted: ManagedSite[] = [];
  const rootFolders = foldersByParent.get(null);
  if (rootFolders) {
    foldersByParent.delete(null);
    for (const folder of rootFolders.sort(compareName)) sorted.push(folder);
  }
  // Walk the growing output so nested folders and their children stay grouped
  // and each bucket is consumed at most once (safe against malformed cycles).
  for (const entry of sorted) {
    if (entry.kind !== 'folder') continue;
    const subFolders = foldersByParent.get(entry.id);
    if (subFolders) {
      foldersByParent.delete(entry.id);
      for (const child of subFolders.sort(compareName)) sorted.push(child);
    }
    const children = itemsByParent.get(entry.id);
    if (children) {
      itemsByParent.delete(entry.id);
      for (const child of children.sort(compare)) sorted.push(child);
    }
  }
  const rootItems = itemsByParent.get(null);
  if (rootItems) {
    for (const entry of rootItems.sort(compare)) sorted.push(entry);
  }
  return sorted;
}

export interface VisibleTreeRow {
  id: string;
  kind: 'folder' | 'site';
  entry: ManagedSite;
  /** 0-indexed visual nesting depth (root folders & root bookmarks = 0, children = 1..4). */
  depth: number;
  parentId: string | null;
  expanded: boolean;
  hasChildren: boolean;
  branchItemCount: number;
  /** Secondary address/path line shown only when search matched outside the entry name. */
  matchDetail?: string | undefined;
}

export function buildVisibleTreeRows(
  entries: readonly ManagedSite[],
  expandedFolderIds: ReadonlySet<string>,
  searchQuery = '',
): VisibleTreeRow[] {
  const { entriesById, foldersByParent, sitesByParent } = groupEntriesByParent(entries);
  const q = searchQuery.trim().toLowerCase();
  const isSearching = q.length > 0;

  // Precompute branch bookmark counts bottom-up (cycle-safe).
  const branchCount = new Map<string, number>();
  const countBranch = (folderId: string, visiting = new Set<string>()): number => {
    const cached = branchCount.get(folderId);
    if (cached !== undefined) return cached;
    if (visiting.has(folderId)) return 0;
    visiting.add(folderId);
    let total = sitesByParent.get(folderId)?.length ?? 0;
    for (const sub of foldersByParent.get(folderId) ?? []) {
      total += countBranch(sub.id, visiting);
    }
    branchCount.set(folderId, total);
    return total;
  };

  const matchSite = (
    site: ManagedSite,
    ancestorMatched: boolean,
  ): { matched: boolean; matchDetail?: string } => {
    if (!isSearching) return { matched: true };
    if (site.name.toLowerCase().includes(q)) return { matched: true };
    const fields =
      site.kind === 'local'
        ? [site.localPath]
        : [site.host, site.webdavUrl, site.user, site.protocol, site.remotePath];
    if (fields.some((value) => value && value.toLowerCase().includes(q))) {
      return { matched: true, matchDetail: siteMeta(site) };
    }
    if (ancestorMatched) return { matched: true };
    return { matched: false };
  };

  const folderMatchesQuery = (folder: ManagedSite) =>
    folder.name.toLowerCase().includes(q) ||
    folderPathLabel(folder.id, entriesById).toLowerCase().includes(q);

  const folderHasMatch = new Map<string, boolean>();
  const checkFolderMatch = (
    folder: ManagedSite,
    ancestorMatched: boolean,
    visiting = new Set<string>(),
  ): boolean => {
    if (ancestorMatched) return true;
    const cached = folderHasMatch.get(folder.id);
    if (cached !== undefined) return cached;
    if (visiting.has(folder.id)) return false;
    visiting.add(folder.id);
    let ok = folderMatchesQuery(folder);
    if (!ok) {
      for (const sub of foldersByParent.get(folder.id) ?? []) {
        if (checkFolderMatch(sub, false, visiting)) {
          ok = true;
          break;
        }
      }
    }
    if (!ok) {
      for (const site of sitesByParent.get(folder.id) ?? []) {
        if (matchSite(site, false).matched) {
          ok = true;
          break;
        }
      }
    }
    folderHasMatch.set(folder.id, ok);
    return ok;
  };

  const folderRows: VisibleTreeRow[] = [];
  const walkFolder = (
    folder: ManagedSite,
    depth: number,
    ancestorMatched: boolean,
    visiting = new Set<string>(),
  ) => {
    if (visiting.has(folder.id)) return;
    if (isSearching && !checkFolderMatch(folder, ancestorMatched)) return;
    visiting.add(folder.id);
    const subFolders = foldersByParent.get(folder.id) ?? [];
    const childSites = sitesByParent.get(folder.id) ?? [];
    const hasChildren = subFolders.length > 0 || childSites.length > 0;
    const expanded = isSearching ? hasChildren : expandedFolderIds.has(folder.id);
    const selfMatched = ancestorMatched || (isSearching && folderMatchesQuery(folder));
    folderRows.push({
      id: folder.id,
      kind: 'folder',
      entry: folder,
      depth,
      parentId: folder.parentId || null,
      expanded,
      hasChildren,
      branchItemCount: countBranch(folder.id),
    });
    if (expanded) {
      for (const sub of subFolders) {
        walkFolder(sub, depth + 1, selfMatched, visiting);
      }
      for (const site of childSites) {
        const result = matchSite(site, selfMatched);
        if (!result.matched) continue;
        folderRows.push({
          id: site.id,
          kind: 'site',
          entry: site,
          depth: depth + 1,
          parentId: folder.id,
          expanded: false,
          hasChildren: false,
          branchItemCount: 0,
          matchDetail: result.matchDetail,
        });
      }
    }
  };

  for (const folder of foldersByParent.get(null) ?? []) {
    walkFolder(folder, 0, false);
  }

  const rootSiteRows: VisibleTreeRow[] = [];
  for (const site of sitesByParent.get(null) ?? []) {
    const result = matchSite(site, false);
    if (!result.matched) continue;
    rootSiteRows.push({
      id: site.id,
      kind: 'site',
      entry: site,
      depth: 0,
      parentId: null,
      expanded: false,
      hasChildren: false,
      branchItemCount: 0,
      matchDetail: result.matchDetail,
    });
  }

  return [...folderRows, ...rootSiteRows];
}
