import type { SiteLayout } from '../../platform/api/sites.ts';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import { canReparentFolder, normalizeFolderName } from './siteManagerModel.ts';

export const FOLDERS = '__folders__';
export const ROOT = '__root__';

export interface VisibleSiteEntry {
  id: string;
  kind: 'site' | 'folder';
}

export interface VerticalRect {
  top: number;
  bottom: number;
  height: number;
}

export interface FolderDragRects {
  group: VerticalRect;
  header: VerticalRect;
}

export interface DragSceneRects {
  folders: ReadonlyMap<string, FolderDragRects>;
  sites: ReadonlyMap<string, VerticalRect>;
  rootZone: VerticalRect | null;
}

export type FolderDragOutcome =
  | { kind: 'swap'; siblingId: string }
  | { kind: 'move'; container: string; siblingId: string | null; insertAfter: boolean }
  | { kind: 'nest'; folderId: string }
  | { kind: 'root' }
  | { kind: 'slot' }
  | { kind: 'none' };

export type SiteDragOutcome =
  | { kind: 'folder'; folderId: string }
  | { kind: 'root' }
  | { kind: 'root-end' }
  | { kind: 'site'; siteId: string; container: string; insertAfter: boolean }
  | { kind: 'none' };

export function moveListItem<T>(list: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= list.length ||
    toIndex >= list.length
  ) {
    return [...list];
  }
  const next = [...list];
  const [item] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, item!);
  return next;
}

/**
 * Computes live vertical `translateY` offsets (in CSS pixels) for siblings inside a
 * single container while `activeId` hovers at `overId`.
 */
export function computeRowShifts(
  list: readonly string[],
  activeId: string,
  overId: string | null,
  rowHeight: number,
): Map<string, number> {
  const shifts = new Map<string, number>();
  if (!overId || rowHeight <= 0) return shifts;
  const fromIndex = list.indexOf(activeId);
  const toIndex = list.indexOf(overId);
  if (fromIndex === -1 || toIndex === -1 || fromIndex === toIndex) return shifts;
  if (fromIndex < toIndex) {
    for (let i = fromIndex + 1; i <= toIndex; i += 1) {
      shifts.set(list[i]!, -rowHeight);
    }
  } else {
    for (let i = toIndex; i < fromIndex; i += 1) {
      shifts.set(list[i]!, rowHeight);
    }
  }
  return shifts;
}

/**
 * Resolves a folder drag against live untransformed DOM rects:
 * - Staying inside the dragged folder's own placeholder keeps its current slot.
 * - Crossing a sibling's far edge swaps folders live in `containers`, moving the
 *   placeholder directly under the pointer so it cannot oscillate back.
 * - Hovering anywhere else on an allowed folder's group nests inside the deepest match.
 */
export function resolveFolderDragOutcome(params: {
  dragId: string;
  pointerY: number | null;
  containers: SiteContainers;
  rects: DragSceneRects;
  reorderEnabled: boolean;
  canTargetFolder: (folderId: string) => boolean;
  canTargetRoot: boolean;
  pointerAtRootEnd: boolean;
}): FolderDragOutcome {
  const {
    dragId,
    pointerY,
    containers,
    rects,
    reorderEnabled,
    canTargetFolder,
    canTargetRoot,
    pointerAtRootEnd,
  } = params;
  if (pointerY == null) return { kind: 'none' };

  const selfRect = rects.folders.get(dragId)?.group;
  if (selfRect && pointerY >= selfRect.top && pointerY <= selfRect.bottom) {
    return { kind: 'slot' };
  }

  const sourceContainer = findEntryContainer(dragId, 'folder', containers);
  if (reorderEnabled && sourceContainer) {
    const siblingFolders = (containers[sourceContainer] || []).filter((id) =>
      isFolderInContainers(id, containers),
    );
    const activeIndex = siblingFolders.indexOf(dragId);
    if (activeIndex !== -1) {
      for (let idx = 0; idx < activeIndex; idx += 1) {
        const id = siblingFolders[idx]!;
        const folderRects = rects.folders.get(id);
        if (!folderRects) continue;
        const edge = Math.min(6, folderRects.header.height * 0.25);
        const prevRect = idx > 0 ? rects.folders.get(siblingFolders[idx - 1]!)?.group : undefined;
        if (
          pointerY <= folderRects.group.top + edge &&
          (!prevRect || pointerY >= prevRect.bottom)
        ) {
          return { kind: 'swap', siblingId: id };
        }
      }
      for (let idx = siblingFolders.length - 1; idx > activeIndex; idx -= 1) {
        const id = siblingFolders[idx]!;
        const folderRects = rects.folders.get(id);
        if (!folderRects) continue;
        const edge = Math.min(6, folderRects.header.height * 0.25);
        const nextRect =
          idx < siblingFolders.length - 1
            ? rects.folders.get(siblingFolders[idx + 1]!)?.group
            : undefined;
        if (
          pointerY >= folderRects.group.bottom - edge &&
          (!nextRect || pointerY <= nextRect.top)
        ) {
          return { kind: 'swap', siblingId: id };
        }
      }
    }

    // Cross-container edge placement: hovering the top/bottom edge of a folder in
    // another allowed container moves the dragged folder directly into that slot
    // (e.g., pulling a nested subfolder out between root folders).
    const firstRootFolderId = containers[FOLDERS][0];
    let bestEdgeMove: {
      container: string;
      siblingId: string;
      insertAfter: boolean;
      height: number;
    } | null = null;
    for (const [id, folderRects] of rects.folders) {
      if (id === dragId) continue;
      const destContainer = findEntryContainer(id, 'folder', containers);
      if (!destContainer || destContainer === sourceContainer) continue;
      const canTargetDest =
        destContainer === FOLDERS ? canTargetRoot : canTargetFolder(destContainer);
      if (!canTargetDest) continue;
      const edge = Math.min(6, folderRects.header.height * 0.25);
      const atTop =
        (id === firstRootFolderId && pointerY <= folderRects.group.top + edge) ||
        (pointerY >= folderRects.group.top && pointerY <= folderRects.group.top + edge);
      const parentRect = destContainer !== FOLDERS ? rects.folders.get(destContainer) : undefined;
      // Do not trigger child-folder bottom-edge insertion when the child is flush
      // with its parent's bottom border; otherwise pulling a following outer folder
      // slightly upward silently swallows it into the parent at the same Y.
      const flushWithParentBottom = Boolean(
        parentRect && Math.abs(folderRects.group.bottom - parentRect.group.bottom) <= 1,
      );
      const atBottom =
        !flushWithParentBottom &&
        pointerY >= folderRects.group.bottom - edge &&
        pointerY <= folderRects.group.bottom;
      if (!atTop && !atBottom) continue;
      const insertAfter = atBottom && !atTop;
      // When a parent and its last child share a bottom edge, prefer the outer
      // container so dragging out of a folder lands between outer siblings.
      if (!bestEdgeMove || folderRects.group.height > bestEdgeMove.height) {
        bestEdgeMove = {
          container: destContainer,
          siblingId: id,
          insertAfter,
          height: folderRects.group.height,
        };
      }
    }
    if (bestEdgeMove) {
      return {
        kind: 'move',
        container: bestEdgeMove.container,
        siblingId: bestEdgeMove.siblingId,
        insertAfter: bestEdgeMove.insertAfter,
      };
    }

    // Keep a thin seam dead-zone on immediate siblings in the same container so
    // moving a folder into a slot via atTop/atBottom does not immediately hijack
    // into nesting on the very next pixel before the pointer enters the sibling.
    if (activeIndex !== -1) {
      const prevId = activeIndex > 0 ? siblingFolders[activeIndex - 1] : undefined;
      const prevRect = prevId ? rects.folders.get(prevId) : undefined;
      if (prevRect) {
        const edge = Math.min(6, prevRect.header.height * 0.25);
        if (pointerY >= prevRect.group.bottom - edge && pointerY <= prevRect.group.bottom) {
          return { kind: 'slot' };
        }
      }
      const nextId =
        activeIndex < siblingFolders.length - 1 ? siblingFolders[activeIndex + 1] : undefined;
      const nextRect = nextId ? rects.folders.get(nextId) : undefined;
      if (nextRect) {
        const edge = Math.min(6, nextRect.header.height * 0.25);
        if (pointerY >= nextRect.group.top && pointerY <= nextRect.group.top + edge) {
          return { kind: 'slot' };
        }
      }
    }
  }

  let bestNestId: string | null = null;
  let bestNestHeight = Number.POSITIVE_INFINITY;
  for (const [id, folderRects] of rects.folders) {
    if (id === dragId || !canTargetFolder(id)) continue;
    const rect = folderRects.group;
    if (pointerY < rect.top || pointerY > rect.bottom) continue;
    if (rect.height < bestNestHeight) {
      bestNestHeight = rect.height;
      bestNestId = id;
    }
  }
  if (bestNestId) return { kind: 'nest', folderId: bestNestId };

  if (
    canTargetRoot &&
    (pointerAtRootEnd ||
      (rects.rootZone && pointerY >= rects.rootZone.top && pointerY <= rects.rootZone.bottom))
  ) {
    if (reorderEnabled) {
      return { kind: 'move', container: FOLDERS, siblingId: null, insertAfter: true };
    }
    return { kind: 'root' };
  }

  return { kind: 'none' };
}

/**
 * Resolves a site drag against live untransformed DOM rects:
 * - Folder headers win strictly by pointer Y (nearest center on ties).
 * - In sort modes (`!reorderEnabled`), only folder headers and the root zone accept drops.
 * - In manual mode, same-container reorder uses sibling midpoints (zero oscillation), while
 *   cross-container hover targets the containing or nearest visible site row.
 */
export function resolveSiteDragOutcome(params: {
  dragId: string;
  pointerY: number | null;
  containers: SiteContainers;
  rects: DragSceneRects;
  reorderEnabled: boolean;
  canTargetFolder: (folderId: string) => boolean;
  canTargetRoot: boolean;
  pointerAtRootEnd: boolean;
}): SiteDragOutcome {
  const {
    dragId,
    pointerY,
    containers,
    rects,
    reorderEnabled,
    canTargetFolder,
    canTargetRoot,
    pointerAtRootEnd,
  } = params;
  if (pointerY == null) return { kind: 'none' };

  // 1. Folder headers always take precedence by pointer Y. Match any containing
  //    header first so hovering a non-targetable header (own parent or blocked
  //    multi-drag folder) never falls through to `nearestId` in another folder.
  let bestFolderId: string | null = null;
  let bestFolderDist = Number.POSITIVE_INFINITY;
  for (const [id, folderRects] of rects.folders) {
    const header = folderRects.header;
    if (pointerY < header.top || pointerY > header.bottom) continue;
    const dist = Math.abs(pointerY - (header.top + header.height / 2));
    if (dist < bestFolderDist) {
      bestFolderDist = dist;
      bestFolderId = id;
    }
  }
  if (bestFolderId) {
    return canTargetFolder(bestFolderId)
      ? { kind: 'folder', folderId: bestFolderId }
      : { kind: 'none' };
  }

  // 2. Sort modes only allow dropping into folders or root.
  if (!reorderEnabled) {
    if (
      canTargetRoot &&
      (pointerAtRootEnd ||
        (rects.rootZone && pointerY >= rects.rootZone.top && pointerY <= rects.rootZone.bottom))
    ) {
      return { kind: 'root' };
    }
    return { kind: 'none' };
  }

  // 3. Bottom edge of populated root zone lands at root end; empty root zone highlights root.
  const rootItems = containers[ROOT];
  const lastRootId = rootItems[rootItems.length - 1];
  const lastRootRect = lastRootId ? rects.sites.get(lastRootId) : undefined;
  if (
    lastRootId &&
    (pointerAtRootEnd ||
      (rects.rootZone &&
        lastRootRect &&
        pointerY >= lastRootRect.bottom &&
        pointerY <= rects.rootZone.bottom))
  ) {
    return { kind: 'root-end' };
  }
  if (
    rootItems.length === 0 &&
    canTargetRoot &&
    (pointerAtRootEnd ||
      (rects.rootZone && pointerY >= rects.rootZone.top && pointerY <= rects.rootZone.bottom))
  ) {
    return { kind: 'root' };
  }

  // 4. Find the visible site row containing pointerY, or nearest by center distance.
  let containingId: string | null = null;
  let containingDist = Number.POSITIVE_INFINITY;
  let nearestId: string | null = null;
  let nearestDist = Number.POSITIVE_INFINITY;
  for (const [id, siteRect] of rects.sites) {
    const dist = Math.abs(pointerY - (siteRect.top + siteRect.height / 2));
    if (pointerY >= siteRect.top && pointerY <= siteRect.bottom) {
      if (dist < containingDist) {
        containingDist = dist;
        containingId = id;
      }
    }
    if (dist < nearestDist) {
      nearestDist = dist;
      nearestId = id;
    }
  }
  const hitId = containingId ?? nearestId;
  if (!hitId) return { kind: 'none' };

  const sourceContainer = findSiteContainer(dragId, containers);
  const destContainer = findSiteContainer(hitId, containers);
  if (!destContainer) return { kind: 'none' };

  // Never let a pointer sitting above the root zone (e.g. in the top padding
  // above collapsed folders) snap to the first root bookmark below all folders.
  if (
    containingId == null &&
    destContainer === ROOT &&
    rects.folders.size > 0 &&
    rects.rootZone &&
    pointerY < rects.rootZone.top
  ) {
    return { kind: 'none' };
  }

  // Same container: determine target slot by crossing sibling midpoints so
  // hovering near a sibling's far edge never oscillates or jumps prematurely.
  if (sourceContainer === destContainer) {
    const list = (containers[sourceContainer] || []).filter(
      (id) => !isFolderInContainers(id, containers),
    );
    const activeIndex = list.indexOf(dragId);
    if (activeIndex === -1) return { kind: 'none' };
    let targetIndex = activeIndex;
    for (let i = activeIndex + 1; i < list.length; i += 1) {
      const r = rects.sites.get(list[i]!);
      if (r && pointerY >= r.top + r.height / 2) targetIndex = i;
    }
    if (targetIndex === activeIndex) {
      for (let i = activeIndex - 1; i >= 0; i -= 1) {
        const r = rects.sites.get(list[i]!);
        if (r && pointerY <= r.top + r.height / 2) targetIndex = i;
      }
    }
    return {
      kind: 'site',
      siteId: list[targetIndex]!,
      container: sourceContainer,
      insertAfter: false,
    };
  }

  const hitRect = rects.sites.get(hitId);
  const insertAfter = Boolean(hitRect && pointerY > hitRect.top + hitRect.height / 2);
  return { kind: 'site', siteId: hitId, container: destContainer, insertAfter };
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

export function moveFolderRelative(
  containers: SiteContainers,
  folderId: string,
  destination: string,
  targetSiblingId: string | null,
  insertAfter: boolean,
): SiteContainers {
  const source = findEntryContainer(folderId, 'folder', containers);
  const sourceItems = source === undefined ? undefined : containers[source];
  const destinationItems = containers[destination];
  if (source === undefined || !sourceItems || !destinationItems) return containers;

  const remainingSource = sourceItems.filter((id) => id !== folderId);
  const destItems =
    source === destination
      ? [...remainingSource]
      : destinationItems.filter((id) => id !== folderId);

  let insertIndex: number;
  const targetIndex = targetSiblingId ? destItems.indexOf(targetSiblingId) : -1;
  if (targetIndex !== -1) {
    insertIndex = insertAfter ? targetIndex + 1 : targetIndex;
  } else if (destination === FOLDERS) {
    insertIndex = destItems.length;
  } else {
    insertIndex = destItems.filter((id) => isFolderInContainers(id, containers)).length;
  }

  destItems.splice(insertIndex, 0, folderId);
  const next = { ...containers, [source]: remainingSource };
  next[destination] = destItems;
  return next;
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
 * Temporarily removes companion multi-drag items (all `dragIds` except `leaderId`)
 * from their parent lists so live row shifting operates around a single empty slot
 * under the dragged overlay. Folder keys remain intact for child lookup.
 */
export function collapseCompanionDragEntries(
  containers: SiteContainers,
  leaderId: string,
  dragIds: readonly string[],
): SiteContainers {
  const companionSet = new Set(dragIds.filter((id) => id !== leaderId));
  if (companionSet.size === 0) return containers;
  const next: SiteContainers = { ...containers };
  for (const key of Object.keys(next)) {
    const list = next[key];
    if (!list) continue;
    const filtered = list.filter((id) => !companionSet.has(id));
    if (filtered.length !== list.length) next[key] = filtered;
  }
  return next;
}

/**
 * Expands the single leader placeholder back into the full contiguous `dragIds` block
 * at the leader's final container and index, keeping child folders ahead of child sites.
 */
export function expandLeaderIntoMultiBlock(
  leaderContainers: SiteContainers,
  leaderId: string,
  leaderKind: 'folder' | 'site',
  dragIds: readonly string[],
): SiteContainers {
  const dest = findEntryContainer(leaderId, leaderKind, leaderContainers);
  if (!dest || dragIds.length <= 1) return leaderContainers;

  const dragFolders = dragIds.filter((id) => isFolderInContainers(id, leaderContainers));
  const dragSites = dragIds.filter((id) => !isFolderInContainers(id, leaderContainers));
  const next: SiteContainers = { ...leaderContainers };
  const destIsFolder = isFolderInContainers(dest, leaderContainers);

  const destList = [...(next[dest] || [])];
  const leaderIndex = destList.indexOf(leaderId);
  if (leaderIndex === -1) return leaderContainers;

  if (leaderKind === 'site') {
    destList.splice(leaderIndex, 1, ...dragSites);
    next[dest] = destList;
    if (dragFolders.length > 0) {
      const folderDest = dest === ROOT ? FOLDERS : dest;
      const folderList = [...(next[folderDest] || [])];
      if (destIsFolder && folderDest === dest) {
        const firstSite = folderList.findIndex((id) => !isFolderInContainers(id, leaderContainers));
        const insertAt = firstSite === -1 ? folderList.length : firstSite;
        folderList.splice(insertAt, 0, ...dragFolders);
      } else {
        folderList.push(...dragFolders);
      }
      next[folderDest] = folderList;
    }
  } else {
    destList.splice(leaderIndex, 1, ...dragFolders);
    next[dest] = destList;
    if (dragSites.length > 0) {
      const siteDest = dest === FOLDERS ? ROOT : dest;
      const siteList = [...(next[siteDest] || [])];
      siteList.push(...dragSites);
      next[siteDest] = siteList;
    }
  }

  return next;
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
