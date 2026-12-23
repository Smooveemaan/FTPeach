import type { SiteLayout } from '../../platform/api/sites.ts';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import { canReparentFolder, normalizeFolderName } from './siteManagerModel.ts';

export const FOLDERS = '__folders__';
export const ROOT = '__root__';

export interface VisibleSiteEntry {
  id: string;
  kind: 'site' | 'folder';
}

function isFolderInContainers(id: string, containers: SiteContainers): boolean {
  return Object.prototype.hasOwnProperty.call(containers, id);
}

/**
 * Visible tree order in preorder: root folders (recursing into expanded
 * folders, emitting child folders before child sites) followed by root sites.
 */
export function computeVisibleSiteOrder(
  containers: SiteContainers,
  expandedFolderIds: ReadonlySet<string>,
): VisibleSiteEntry[] {
  const order: VisibleSiteEntry[] = [];
  const visited = new Set<string>();

  const walkFolder = (folderId: string) => {
    if (visited.has(folderId)) return;
    visited.add(folderId);
    order.push({ id: folderId, kind: 'folder' });
    if (!expandedFolderIds.has(folderId)) return;
    const children = containers[folderId] || [];
    const childFolders: string[] = [];
    const childSites: string[] = [];
    for (const childId of children) {
      if (isFolderInContainers(childId, containers)) childFolders.push(childId);
      else childSites.push(childId);
    }
    for (const subId of childFolders) walkFolder(subId);
    for (const siteId of childSites) order.push({ id: siteId, kind: 'site' });
  };

  for (const folderId of containers[FOLDERS]) {
    walkFolder(folderId);
  }
  for (const siteId of containers[ROOT]) {
    order.push({ id: siteId, kind: 'site' });
  }
  return order;
}

export function buildSiteContainers(entries: readonly ManagedSite[]): SiteContainers {
  const folderIds = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === 'folder') folderIds.add(entry.id);
  }
  const rootFolders: string[] = [];
  const rootSites: string[] = [];
  const childFoldersByFolder = new Map<string, string[]>();
  const childSitesByFolder = new Map<string, string[]>();
  for (const folderId of folderIds) {
    childFoldersByFolder.set(folderId, []);
    childSitesByFolder.set(folderId, []);
  }

  for (const entry of entries) {
    const pid =
      entry.parentId && folderIds.has(entry.parentId) && entry.parentId !== entry.id
        ? entry.parentId
        : null;
    if (entry.kind === 'folder') {
      if (pid) childFoldersByFolder.get(pid)!.push(entry.id);
      else rootFolders.push(entry.id);
    } else if (pid) {
      childSitesByFolder.get(pid)!.push(entry.id);
    } else {
      rootSites.push(entry.id);
    }
  }

  const containers: SiteContainers = { [FOLDERS]: rootFolders, [ROOT]: rootSites };
  for (const folderId of folderIds) {
    containers[folderId] = [
      ...(childFoldersByFolder.get(folderId) ?? []),
      ...(childSitesByFolder.get(folderId) ?? []),
    ];
  }
  return containers;
}

export function siteContainersMatch(left: SiteContainers, right: SiteContainers): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    const leftItems = left[key] || [];
    const rightItems = right[key] || [];
    if (leftItems.length !== rightItems.length) return false;
    if (leftItems.some((id, index) => id !== rightItems[index])) return false;
  }
  return true;
}

export function findSiteContainer(id: string, containers: SiteContainers): string | undefined {
  for (const [key, items] of Object.entries(containers)) {
    if (key !== FOLDERS && items.includes(id)) return key;
  }
  return undefined;
}

/** Finds the container holding either a folder (`FOLDERS` or parent folder id) or a site (`ROOT` or parent folder id). */
export function findEntryContainer(
  id: string,
  kind: 'folder' | 'site',
  containers: SiteContainers,
): string | undefined {
  if (kind === 'site') return findSiteContainer(id, containers);
  if (containers[FOLDERS].includes(id)) return FOLDERS;
  for (const [key, items] of Object.entries(containers)) {
    if (key === FOLDERS || key === ROOT) continue;
    if (items.includes(id)) return key;
  }
  return undefined;
}

export function moveSiteToContainerEnd(
  containers: SiteContainers,
  siteId: string,
  destination: string,
): SiteContainers {
  const source = findSiteContainer(siteId, containers);
  const sourceItems = source === undefined ? undefined : containers[source];
  const destinationItems = containers[destination];
  if (source === undefined || !sourceItems || !destinationItems) return containers;
  if (source === destination && sourceItems.at(-1) === siteId) return containers;

  const remaining = sourceItems.filter((id) => id !== siteId);
  const next = { ...containers, [source]: remaining };
  next[destination] = [...(source === destination ? remaining : destinationItems), siteId];
  return next;
}

export function moveSiteRelative(
  containers: SiteContainers,
  siteId: string,
  destination: string,
  overId: string,
  insertAfter: boolean,
): SiteContainers {
  const source = findSiteContainer(siteId, containers);
  const sourceContainer = source === undefined ? undefined : containers[source];
  const destinationContainer = containers[destination];
  if (source === undefined || !sourceContainer || !destinationContainer) return containers;

  const sourceItems = sourceContainer.filter((id) => id !== siteId);
  const destinationItems =
    source === destination ? sourceItems : destinationContainer.filter((id) => id !== siteId);
  const overIndex = destinationItems.indexOf(overId);
  const insertIndex =
    overIndex === -1 ? destinationItems.length : overIndex + (insertAfter ? 1 : 0);
  destinationItems.splice(insertIndex, 0, siteId);
  const next = {
    ...containers,
    [source]: sourceItems,
    [destination]: destinationItems,
  };
  return siteContainersMatch(next, containers) ? containers : next;
}

/** Moves a folder or site into `targetFolderId` (or to root when `null`), keeping subfolders ahead of sites inside a folder. */
export function moveEntryIntoFolder(
  containers: SiteContainers,
  entryId: string,
  kind: 'folder' | 'site',
  targetFolderId: string | null,
): SiteContainers {
  const source = findEntryContainer(entryId, kind, containers);
  const destination = targetFolderId ?? (kind === 'folder' ? FOLDERS : ROOT);
  const sourceItems = source === undefined ? undefined : containers[source];
  const destinationItems = containers[destination];
  if (source === undefined || !sourceItems || !destinationItems) return containers;
  if (source === destination) return containers;

  const nextSource = sourceItems.filter((id) => id !== entryId);
  let nextDest: string[];
  if (destination === FOLDERS || destination === ROOT || kind === 'site') {
    nextDest = [...destinationItems.filter((id) => id !== entryId), entryId];
  } else {
    // Keep child folders ahead of child sites inside a folder container.
    const cleanDest = destinationItems.filter((id) => id !== entryId);
    const firstSiteIndex = cleanDest.findIndex((id) => !isFolderInContainers(id, containers));
    if (firstSiteIndex === -1) {
      nextDest = [...cleanDest, entryId];
    } else {
      nextDest = [
        ...cleanDest.slice(0, firstSiteIndex),
        entryId,
        ...cleanDest.slice(firstSiteIndex),
      ];
    }
  }
  const next: SiteContainers = {
    ...containers,
    [source]: nextSource,
    [destination]: nextDest,
  };
  return siteContainersMatch(next, containers) ? containers : next;
}

/**
 * Resolves the effective top-level roots of a drag selection:
 * - If `activeId` is outside `selectedIds` (or only 1 item is selected), drags `[activeId]`.
 * - Otherwise excludes any selected item whose ancestor folder is also selected so whole
 *   folder subtrees move intact, preserving visible tree order.
 */
export function resolveEffectiveDragIds(
  selectedIds: ReadonlySet<string> | undefined,
  activeId: string,
  entriesById: ReadonlyMap<string, ManagedSite>,
  visibleOrder: readonly string[],
): string[] {
  if (!selectedIds || selectedIds.size <= 1 || !selectedIds.has(activeId)) {
    return [activeId];
  }
  const hasSelectedAncestor = (id: string): boolean => {
    const seen = new Set<string>([id]);
    let cursor = entriesById.get(id)?.parentId ?? null;
    while (cursor && !seen.has(cursor)) {
      if (selectedIds.has(cursor)) return true;
      seen.add(cursor);
      cursor = entriesById.get(cursor)?.parentId ?? null;
    }
    return false;
  };
  const roots = new Set<string>();
  for (const id of selectedIds) {
    if (entriesById.has(id) && !hasSelectedAncestor(id)) roots.add(id);
  }
  if (roots.size === 0) return [activeId];
  const ordered: string[] = [];
  for (const id of visibleOrder) {
    if (roots.delete(id)) ordered.push(id);
  }
  for (const id of roots) ordered.push(id);
  return ordered;
}

/** Checks whether moving all `dragIds` into `targetFolderId` (or root when `null`) is valid and non-noop. */
export function canMoveEntriesToFolder(
  dragIds: readonly string[],
  targetFolderId: string | null,
  entries: readonly ManagedSite[],
  entriesById: ReadonlyMap<string, ManagedSite>,
  containers: SiteContainers,
): boolean {
  if (dragIds.length === 0) return false;
  if (targetFolderId !== null && !isFolderInContainers(targetFolderId, containers)) {
    return false;
  }
  const dragSet = new Set(dragIds);
  if (targetFolderId !== null && dragSet.has(targetFolderId)) return false;

  let anyChangesParent = false;
  const movingFolderNames = new Set<string>();
  for (const id of dragIds) {
    const entry = entriesById.get(id);
    if (!entry) return false;
    const kind: 'folder' | 'site' = entry.kind === 'folder' ? 'folder' : 'site';
    const currentContainer = findEntryContainer(id, kind, containers);
    const destContainer = targetFolderId ?? (kind === 'folder' ? FOLDERS : ROOT);
    if (currentContainer !== destContainer) anyChangesParent = true;
    if (kind === 'folder') {
      if (!canReparentFolder(id, targetFolderId, entries, entriesById)) return false;
      const normalized = normalizeFolderName(entry.name);
      if (movingFolderNames.has(normalized)) return false;
      movingFolderNames.add(normalized);
    }
  }
  return anyChangesParent;
}

/** Moves multiple top-level entries into `targetFolderId` (or root when `null`) in order. */
export function moveEntriesIntoFolder(
  containers: SiteContainers,
  dragIds: readonly string[],
  targetFolderId: string | null,
): SiteContainers {
  let next = containers;
  for (const id of dragIds) {
    const kind: 'folder' | 'site' = isFolderInContainers(id, next) ? 'folder' : 'site';
    next = moveEntryIntoFolder(next, id, kind, targetFolderId);
  }
  return siteContainersMatch(next, containers) ? containers : next;
}

/**
 * Moves a block of entries to sit contiguously before or after `overId` in `destination`.
 * Keeps child folders grouped ahead of child sites inside folder containers.
 */
export function moveEntriesBlockRelative(
  containers: SiteContainers,
  dragIds: readonly string[],
  destination: string,
  overId: string,
  insertAfter: boolean,
): SiteContainers {
  const destItems = containers[destination];
  if (!destItems || dragIds.length === 0) return containers;
  const dragSet = new Set(dragIds);
  if (dragSet.has(overId)) return containers;

  const dragFolders = dragIds.filter((id) => isFolderInContainers(id, containers));
  const dragSites = dragIds.filter((id) => !isFolderInContainers(id, containers));
  const destIsFolder = isFolderInContainers(destination, containers);

  const next: SiteContainers = { ...containers };
  const removeFromSource = (id: string, kind: 'folder' | 'site') => {
    const src = findEntryContainer(id, kind, next);
    if (!src || !next[src]) return;
    next[src] = next[src].filter((item) => item !== id);
  };

  if (dragFolders.length > 0) {
    const folderDest = destination === ROOT ? FOLDERS : destination;
    const reorderingFolders =
      folderDest === destination && isFolderInContainers(overId, containers);
    const foldersToMove = reorderingFolders
      ? dragFolders
      : dragFolders.filter((id) => findEntryContainer(id, 'folder', next) !== folderDest);
    if (foldersToMove.length > 0) {
      for (const id of foldersToMove) removeFromSource(id, 'folder');
      const base = [...(next[folderDest] || [])];
      if (reorderingFolders) {
        const overIndex = base.indexOf(overId);
        const firstSite = destIsFolder
          ? base.findIndex((id) => !isFolderInContainers(id, containers))
          : -1;
        const maxIdx = firstSite === -1 ? base.length : firstSite;
        const rawIdx = overIndex === -1 ? maxIdx : overIndex + (insertAfter ? 1 : 0);
        const insertIdx = Math.min(maxIdx, Math.max(0, rawIdx));
        base.splice(insertIdx, 0, ...foldersToMove);
      } else if (destIsFolder && folderDest === destination) {
        const firstSite = base.findIndex((id) => !isFolderInContainers(id, containers));
        const insertIdx = firstSite === -1 ? base.length : firstSite;
        base.splice(insertIdx, 0, ...foldersToMove);
      } else {
        base.push(...foldersToMove);
      }
      next[folderDest] = base;
    }
  }

  if (dragSites.length > 0) {
    const siteDest = destination === FOLDERS ? ROOT : destination;
    for (const id of dragSites) removeFromSource(id, 'site');
    const base = [...(next[siteDest] || [])];
    const firstSite = destIsFolder
      ? base.findIndex((id) => !isFolderInContainers(id, containers))
      : 0;
    const minIdx = firstSite === -1 ? base.length : firstSite;
    const overIndex = base.indexOf(overId);
    const rawIdx = overIndex === -1 ? base.length : overIndex + (insertAfter ? 1 : 0);
    const insertIdx = Math.max(minIdx, rawIdx);
    base.splice(insertIdx, 0, ...dragSites);
    next[siteDest] = base;
  }

  return siteContainersMatch(next, containers) ? containers : next;
}

export function flattenSiteContainers(containers: SiteContainers): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  // Keep root folders first, then root sites, then nested folder contents
  // recursively — matching the flat serialization order for 1-level trees
  // while visiting every nested folder and descendant exactly once.
  const folderQueue: string[] = [];
  for (const folderId of containers[FOLDERS]) {
    pushUnique(folderId);
    folderQueue.push(folderId);
  }
  for (const siteId of containers[ROOT]) {
    pushUnique(siteId);
  }
  for (let i = 0; i < folderQueue.length; i += 1) {
    const folderId = folderQueue[i]!;
    for (const childId of containers[folderId] || []) {
      const wasNew = !seen.has(childId);
      pushUnique(childId);
      if (wasNew && isFolderInContainers(childId, containers)) {
        folderQueue.push(childId);
      }
    }
  }
  return out;
}

export function buildParentMapFromContainers(
  containers: SiteContainers,
): Map<string, string | null> {
  const parentById = new Map<string, string | null>();
  for (const id of containers[FOLDERS]) parentById.set(id, null);
  for (const id of containers[ROOT]) parentById.set(id, null);
  for (const [key, ids] of Object.entries(containers)) {
    if (key === FOLDERS || key === ROOT) continue;
    for (const id of ids) parentById.set(id, key);
  }
  return parentById;
}

export function buildLayoutFromContainers(
  containers: SiteContainers,
  entriesById: ReadonlyMap<string, ManagedSite>,
): { finalEntries: ManagedSite[]; layout: SiteLayout } {
  const parentById = buildParentMapFromContainers(containers);
  const finalEntries = flattenSiteContainers(containers)
    .map((id) => entriesById.get(id))
    .filter((entry): entry is ManagedSite => entry != null)
    .map((entry) => {
      const parentId = parentById.get(entry.id) ?? null;
      return (entry.parentId || null) === parentId ? entry : { ...entry, parentId };
    });
  const layout: SiteLayout = finalEntries.map((entry) => ({
    id: entry.id,
    parentId: entry.parentId || null,
  }));
  return { finalEntries, layout };
}

/**
 * Entry ids per container. Root folders live under `FOLDERS`, root sites under
 * `ROOT`, and every folder id holds its direct child folders and child sites.
 */
export type SiteContainers = Record<string, string[]> & {
  __folders__: string[];
  __root__: string[];
};
