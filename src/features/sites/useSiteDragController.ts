import type {
  ClientRect,
  CollisionDetection,
  DragEndEvent,
  DragOverEvent,
  DragStartEvent,
  Modifier,
  SensorDescriptor,
  SensorOptions,
  UniqueIdentifier,
} from '@dnd-kit/core';
import {
  closestCenter,
  getFirstCollision,
  PointerSensor,
  pointerWithin,
  rectIntersection,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { arrayMove } from '@dnd-kit/sortable';
import type { Dispatch, SetStateAction } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { SiteLayout, SiteMutationResult } from '../../platform/api/sites.ts';
import { commandResultError, friendlyError } from '../../shared/errorMessages.ts';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import type { SiteContainers } from './siteDragModel.ts';
import {
  buildLayoutFromContainers,
  buildSiteContainers,
  canMoveEntriesToFolder,
  computeVisibleSiteOrder,
  findEntryContainer,
  findSiteContainer,
  FOLDERS,
  moveEntriesBlockRelative,
  moveEntriesIntoFolder,
  moveEntryIntoFolder,
  moveSiteRelative,
  moveSiteToContainerEnd,
  resolveEffectiveDragIds,
  ROOT,
  siteContainersMatch,
} from './siteDragModel.ts';
import { canReparentFolder } from './siteManagerModel.ts';
import type { SiteManagerKind } from './siteManagerModel.ts';

export interface DropIndicator {
  rowId: string;
  position: 'before' | 'after';
}

export interface SiteDragControllerOptions {
  entries: readonly ManagedSite[];
  /** Preserved manual-order entries so folder drops in Name/Protocol sort modes don't overwrite manual ordering. */
  manualEntries?: readonly ManagedSite[];
  managerScope?: SiteManagerKind;
  reorderEnabled?: boolean;
  selectedIds?: ReadonlySet<string>;
  expandedFolderIds?: ReadonlySet<string>;
  onExpandFolder?: (folderId: string) => void;
  onApplyLayout: (
    layout: SiteLayout,
    managerScope?: SiteManagerKind,
  ) => Promise<SiteMutationResult | undefined>;
  onCommitStart?: () => void;
  onCommitSuccess?: () => void;
  onCommitError?: (message: string) => void;
}

interface AutoScrollState {
  container: HTMLElement | null;
  frame: number | null;
  pointerX: number | null;
  pointerY: number | null;
  rootEnd: boolean;
}

interface ActiveRectSize {
  width: number;
  height: number;
}

type CollisionArgs = Parameters<CollisionDetection>[0];

const AUTO_SCROLL_EDGE_PX = 48;
const HOVER_EXPAND_DELAY_MS = 500;

class RowPointerSensor extends PointerSensor {
  static override activators: (typeof PointerSensor)['activators'] = [
    {
      eventName: 'onPointerDown',
      handler: ({ nativeEvent }) =>
        !(nativeEvent.target instanceof Element && nativeEvent.target.closest('button, input')),
    },
  ];
}

const collisionDetectionStrategy: CollisionDetection = (args) => {
  const rectCollisions = rectIntersection(args);
  const intersections = rectCollisions.length > 0 ? rectCollisions : pointerWithin(args);
  const overId = getFirstCollision(intersections, 'id');
  if (overId != null) return intersections;
  return closestCenter(args);
};

function pointerAtRootEnd({ container, pointerX, pointerY }: AutoScrollState): boolean {
  if (!container || pointerX == null || pointerY == null) return false;
  const bounds = container.getBoundingClientRect();
  const rootBounds = container.querySelector('.site-manage-root-zone')?.getBoundingClientRect();
  if (!rootBounds || bounds.height <= 0) return false;
  return (
    pointerX >= bounds.left &&
    pointerX <= bounds.right &&
    pointerY >= bounds.bottom - AUTO_SCROLL_EDGE_PX &&
    pointerY >= rootBounds.top &&
    rootBounds.bottom <= bounds.bottom + 1
  );
}

const restrictToVerticalAxis: Modifier = ({ transform }) => {
  return { ...transform, x: 0 };
};

function folderBlockCollisions(
  args: CollisionArgs,
  siblingFolderIds: string[],
  folderNodes: Map<UniqueIdentifier, HTMLElement>,
) {
  const initialRect = args.active.rect.current.initial;
  const currentRect = args.collisionRect;
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- may run before layout
  if (!initialRect || !currentRect) return [];

  const activeIndex = siblingFolderIds.indexOf(String(args.active.id));
  if (activeIndex === -1) return [];

  const deltaY = currentRect.top - initialRect.top;
  if (deltaY === 0) return [];

  if (deltaY > 0) {
    for (let index = siblingFolderIds.length - 1; index > activeIndex; index -= 1) {
      const id = siblingFolderIds[index];
      if (id === undefined) continue;
      const rect = args.droppableRects.get(id);
      const headerHeight = folderNodes.get(id)?.firstElementChild?.getBoundingClientRect().height;
      if (rect) {
        const threshold = rect.top + (headerHeight ?? rect.height) / 2;
        if (currentRect.bottom >= threshold) return [{ id }];
      }
    }
  } else {
    for (let index = 0; index < activeIndex; index += 1) {
      const id = siblingFolderIds[index];
      if (id === undefined) continue;
      const rect = args.droppableRects.get(id);
      const folderNode = folderNodes.get(id);
      const lastChild = folderNode?.lastElementChild;
      const bottomRow = lastChild?.lastElementChild || lastChild;
      const bottomRowHeight = bottomRow?.getBoundingClientRect().height;
      if (rect) {
        const threshold = rect.bottom - (bottomRowHeight ?? rect.height) / 2;
        if (currentRect.top <= threshold) return [{ id }];
      }
    }
  }

  return [];
}

export interface SiteDragControllerModel {
  activeDragIds: string[];
  activeEntry: ManagedSite | null | undefined;
  activeId: string | null;
  activeRect: ActiveRectSize | null;
  canCollapseSource: boolean;
  collisionDetection: CollisionDetection;
  containers: SiteContainers;
  dragContentHeight: number | null;
  dropIndicator: DropIndicator | null;
  dropTargetFolderId: string | null;
  dropTargetRoot: boolean;
  entriesById: Map<string, ManagedSite>;
  handleDragCancel: () => void;
  handleDragEnd: (event: DragEndEvent) => void;
  handleDragOver: (event: DragOverEvent) => void;
  handleDragStart: (event: DragStartEvent) => void;
  localEntries: ManagedSite[];
  modifiers: Modifier[];
  moveEntryBy: (id: string, kind: string | undefined, delta: number) => Promise<void>;
  reparentEntries: (ids: readonly string[], targetFolderId: string | null) => Promise<boolean>;
  reparentEntry: (
    id: string,
    kind: 'folder' | 'site',
    targetFolderId: string | null,
  ) => Promise<boolean>;
  registerRowNode: (id: UniqueIdentifier) => (node: HTMLElement | null) => void;
  sensors: SensorDescriptor<SensorOptions>[];
  setLocalEntries: Dispatch<SetStateAction<ManagedSite[]>>;
}

export function useSiteDragController({
  entries,
  manualEntries,
  managerScope,
  reorderEnabled = true,
  selectedIds,
  expandedFolderIds,
  onExpandFolder,
  onApplyLayout,
  onCommitStart,
  onCommitSuccess,
  onCommitError,
}: SiteDragControllerOptions): SiteDragControllerModel {
  const [localEntries, setLocalEntries] = useState<ManagedSite[]>(() => [...entries]);
  const draggingRef = useRef(false);
  const autoScrollRef = useRef<AutoScrollState>({
    container: null,
    frame: null,
    pointerX: null,
    pointerY: null,
    rootEnd: false,
  });
  const dropTargetFolderRef = useRef<string | null>(null);
  const dropTargetRootRef = useRef(false);
  const dropIndicatorRef = useRef<DropIndicator | null>(null);
  const activeDragIdsRef = useRef<string[]>([]);
  const hoverExpandTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const expandedFolderIdsRef = useRef(expandedFolderIds);
  expandedFolderIdsRef.current = expandedFolderIds;
  const onExpandFolderRef = useRef(onExpandFolder);
  onExpandFolderRef.current = onExpandFolder;

  const clearHoverExpandTimer = () => {
    if (hoverExpandTimerRef.current != null) {
      clearTimeout(hoverExpandTimerRef.current);
      hoverExpandTimerRef.current = null;
    }
  };

  useEffect(() => {
    const trackPointer = (event: PointerEvent) => {
      if (!draggingRef.current) return;
      const state = autoScrollRef.current;
      state.pointerX = event.clientX;
      state.pointerY = event.clientY;
      state.rootEnd = pointerAtRootEnd(state);
    };
    window.addEventListener('pointermove', trackPointer, true);
    return () => window.removeEventListener('pointermove', trackPointer, true);
  }, []);
  useEffect(
    () => () => {
      if (autoScrollRef.current.frame != null) {
        cancelAnimationFrame(autoScrollRef.current.frame);
      }
      clearHoverExpandTimer();
    },
    [],
  );

  const latestEntriesRef = useRef(entries);
  const persistedEntriesRef = useRef(entries);
  const latestManualEntriesRef = useRef(manualEntries ?? entries);
  const persistedManualEntriesRef = useRef(manualEntries ?? entries);
  const manualEntriesRef = useRef(manualEntries ?? entries);
  const activeScopeRef = useRef(managerScope ?? 'default');
  const entriesStaleRef = useRef(false);
  const pendingCommitsByScopeRef = useRef(new Map<string, number>());
  const commitSeqByScopeRef = useRef(new Map<string, number>());
  const commitQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const requestedContainersRef = useRef<SiteContainers | null>(null);

  const scopePendingCount = (scopeKey: string) =>
    pendingCommitsByScopeRef.current.get(scopeKey) ?? 0;

  useEffect(() => {
    const scopeKey = managerScope ?? 'default';
    const scopeChanged = activeScopeRef.current !== scopeKey;
    activeScopeRef.current = scopeKey;
    latestEntriesRef.current = entries;
    latestManualEntriesRef.current = manualEntries ?? entries;
    if (!scopeChanged && (draggingRef.current || scopePendingCount(scopeKey) > 0)) {
      entriesStaleRef.current = true;
      return;
    }
    entriesStaleRef.current = false;
    persistedEntriesRef.current = entries;
    persistedManualEntriesRef.current = manualEntries ?? entries;
    manualEntriesRef.current = manualEntries ?? entries;
    requestedContainersRef.current = null;
    setLocalEntries([...entries]);
  }, [entries, manualEntries, managerScope]);

  const syncStaleEntries = (scopeKey = activeScopeRef.current) => {
    if (
      scopeKey !== activeScopeRef.current ||
      draggingRef.current ||
      scopePendingCount(scopeKey) > 0 ||
      !entriesStaleRef.current
    ) {
      return;
    }
    entriesStaleRef.current = false;
    persistedEntriesRef.current = latestEntriesRef.current;
    persistedManualEntriesRef.current = latestManualEntriesRef.current;
    manualEntriesRef.current = latestManualEntriesRef.current;
    requestedContainersRef.current = null;
    setLocalEntries([...latestEntriesRef.current]);
  };

  const rowNodesRef = useRef(new Map<UniqueIdentifier, HTMLElement>());
  const rowNodeCallbacksRef = useRef(
    new Map<UniqueIdentifier, (node: HTMLElement | null) => void>(),
  );
  const registerRowNode = (id: UniqueIdentifier) => {
    if (!rowNodeCallbacksRef.current.has(id)) {
      rowNodeCallbacksRef.current.set(id, (node: HTMLElement | null) => {
        if (node) rowNodesRef.current.set(id, node);
        else rowNodesRef.current.delete(id);
      });
    }
    return rowNodeCallbacksRef.current.get(id)!;
  };

  const entriesById = useMemo(
    () => new Map<string, ManagedSite>(localEntries.map((entry) => [entry.id, entry])),
    [localEntries],
  );
  const entriesByIdRef = useRef(entriesById);
  entriesByIdRef.current = entriesById;
  const localEntriesRef = useRef(localEntries);
  localEntriesRef.current = localEntries;

  const [containers, setContainers] = useState(() => buildSiteContainers(entries));
  const containersRef = useRef(containers);
  const applyContainers = (
    next: SiteContainers | ((previous: SiteContainers) => SiteContainers),
  ) => {
    const resolved = typeof next === 'function' ? next(containersRef.current) : next;
    containersRef.current = resolved;
    setContainers(resolved);
  };
  useEffect(() => {
    if (!draggingRef.current) applyContainers(buildSiteContainers(localEntries));
  }, [localEntries]);

  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeDragIds, setActiveDragIds] = useState<string[]>([]);
  const [dropTargetFolderId, setDropTargetFolderId] = useState<string | null>(null);
  const [dropTargetRoot, setDropTargetRoot] = useState(false);
  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(null);
  const activeEntry = activeId ? entriesById.get(activeId) : null;
  const [activeRect, setActiveRect] = useState<ActiveRectSize | null>(null);
  const [dragContentHeight, setDragContentHeight] = useState<number | null>(null);

  // Auto-expand a collapsed non-empty folder after hovering over it mid-drag.
  useEffect(() => {
    clearHoverExpandTimer();
    if (!draggingRef.current || !dropTargetFolderId || !onExpandFolderRef.current) return;
    const expanded = expandedFolderIdsRef.current;
    if (!expanded || expanded.has(dropTargetFolderId)) return;
    if ((containersRef.current[dropTargetFolderId]?.length ?? 0) === 0) return;
    const targetId = dropTargetFolderId;
    hoverExpandTimerRef.current = setTimeout(() => {
      hoverExpandTimerRef.current = null;
      if (!draggingRef.current || dropTargetFolderRef.current !== targetId) return;
      onExpandFolderRef.current?.(targetId);
    }, HOVER_EXPAND_DELAY_MS);
    return clearHoverExpandTimer;
  }, [dropTargetFolderId]);

  const activeSourceContainer = activeId ? findSiteContainer(activeId, containers) : null;
  const canCollapseSource =
    reorderEnabled && activeDragIds.length <= 1 && activeSourceContainer === ROOT;

  const sensors = useSensors(
    useSensor(RowPointerSensor, { activationConstraint: { distance: 4 } }),
  );

  const isFolderId = (id: string, cs: SiteContainers) =>
    id !== FOLDERS && id !== ROOT && Object.prototype.hasOwnProperty.call(cs, id);

  const resolveSiteOverContainer = (overId: UniqueIdentifier, cs: SiteContainers) => {
    const id = String(overId);
    if (id === ROOT) return ROOT;
    return findSiteContainer(id, cs) ?? null;
  };

  const resolveFolderDropTarget = (
    activeDragId: string,
    activeKind: 'folder' | 'site',
    overId: UniqueIdentifier,
    cs: SiteContainers,
  ): string | null => {
    const id = String(overId);
    if (!isFolderId(id, cs)) return null;
    if (findEntryContainer(activeDragId, activeKind, cs) === id) return null;
    if (activeKind === 'site') return id;
    return canReparentFolder(activeDragId, id, localEntriesRef.current, entriesByIdRef.current)
      ? id
      : null;
  };

  const folderHeaderRect = (args: CollisionArgs, id: UniqueIdentifier): ClientRect | undefined =>
    rowNodesRef.current.get(id)?.firstElementChild?.getBoundingClientRect() ??
    args.droppableRects.get(id);

  /** Finds the valid target folder whose header band contains `hitY` (nearest center on ties). */
  const findFolderHeaderHit = (
    args: CollisionArgs,
    hitY: number,
    isAllowed: (folderId: string) => boolean,
    insetFor: (folderId: string, headerHeight: number) => number,
  ): UniqueIdentifier | null => {
    let bestId: UniqueIdentifier | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const container of args.droppableContainers) {
      const id = String(container.id);
      if (!isAllowed(id)) continue;
      const header = folderHeaderRect(args, container.id);
      if (!header) continue;
      const inset = insetFor(id, header.height);
      if (hitY < header.top + inset || hitY > header.bottom - inset) continue;
      const distance = Math.abs(hitY - (header.top + header.height / 2));
      if (distance < bestDistance) {
        bestDistance = distance;
        bestId = container.id;
      }
    }
    return bestId;
  };

  const resolveMultiFolderGroup = (multiIds: readonly string[], cs: SiteContainers) => {
    const allFolders = multiIds.every((id) => isFolderId(id, cs));
    const firstParent = allFolders ? findEntryContainer(multiIds[0]!, 'folder', cs) : undefined;
    const sharedContainer =
      allFolders &&
      firstParent &&
      multiIds.every((id) => findEntryContainer(id, 'folder', cs) === firstParent)
        ? firstParent
        : null;
    const dragSet = new Set(multiIds);
    const siblingFolders = sharedContainer
      ? (cs[sharedContainer] || []).filter((id) => isFolderId(id, cs) && !dragSet.has(id))
      : [];
    return { allFolders, sharedContainer, siblingFolders };
  };

  const collisionDetection: CollisionDetection = (args) => {
    const activeDragId = String(args.active.id);
    const draggingFolder = args.active.data.current?.kind === 'folder';
    const activeKind: 'folder' | 'site' = draggingFolder ? 'folder' : 'site';
    const cs = containersRef.current;
    const sourceContainer = findEntryContainer(activeDragId, activeKind, cs);
    const pointerY = autoScrollRef.current.pointerY ?? args.pointerCoordinates?.y;
    const hitY = pointerY ?? (args.collisionRect.top + args.collisionRect.bottom) / 2;
    const rootItems = cs[ROOT];
    const lastRootId = rootItems[rootItems.length - 1];
    const lastRootRect = lastRootId ? args.droppableRects.get(lastRootId) : null;
    const rootRect = args.droppableRects.get(ROOT);

    // Multi-item drag: test valid folder headers, sibling folder outer edges (when all folders),
    // root zone, or non-dragged site rows without live-mutating containers.
    const multiIds = activeDragIdsRef.current;
    if (multiIds.length > 1) {
      const dragSet = new Set(multiIds);
      const { allFolders, siblingFolders } = resolveMultiFolderGroup(multiIds, cs);
      const canTargetGroupFolder = (targetId: string) =>
        !dragSet.has(targetId) &&
        canMoveEntriesToFolder(
          multiIds,
          targetId,
          localEntriesRef.current,
          entriesByIdRef.current,
          cs,
        );
      const nestInset = (id: string, height: number) =>
        allFolders && reorderEnabled && siblingFolders.includes(id)
          ? Math.min(8, height * 0.25)
          : 0;
      const folderHit = findFolderHeaderHit(args, hitY, canTargetGroupFolder, nestInset);
      if (folderHit != null) return [{ id: folderHit }];

      const canDropGroupRoot = canMoveEntriesToFolder(
        multiIds,
        null,
        localEntriesRef.current,
        entriesByIdRef.current,
        cs,
      );
      if (!reorderEnabled) {
        if (
          canDropGroupRoot &&
          (autoScrollRef.current.rootEnd ||
            (rootRect && hitY >= rootRect.top && hitY <= rootRect.bottom))
        ) {
          return [{ id: ROOT }];
        }
        return [];
      }
      if (allFolders) {
        const siblingHit = findFolderHeaderHit(
          args,
          hitY,
          (id) => siblingFolders.includes(id),
          () => 0,
        );
        if (siblingHit != null) return [{ id: siblingHit }];
        if (canDropGroupRoot && rootRect && hitY >= rootRect.top && hitY <= rootRect.bottom) {
          return [{ id: ROOT }];
        }
        return [];
      }
      const lastNonDraggedRoot = [...rootItems].reverse().find((id) => !dragSet.has(id));
      const lastNonDraggedRect = lastNonDraggedRoot
        ? args.droppableRects.get(lastNonDraggedRoot)
        : null;
      if (
        lastNonDraggedRoot &&
        rootRect &&
        (autoScrollRef.current.rootEnd ||
          (lastNonDraggedRect && hitY >= lastNonDraggedRect.bottom && hitY <= rootRect.bottom))
      ) {
        return [{ id: lastNonDraggedRoot }];
      }
      const candidates = args.droppableContainers.filter((container) => {
        const id = String(container.id);
        if (isFolderId(id, cs) || dragSet.has(id)) return false;
        if (id === ROOT) return canDropGroupRoot && cs[ROOT].every((item) => dragSet.has(item));
        return true;
      });
      return collisionDetectionStrategy({ ...args, droppableContainers: candidates });
    }

    const canTargetFolder = (targetId: string) => {
      if (!isFolderId(targetId, cs) || targetId === activeDragId || targetId === sourceContainer) {
        return false;
      }
      if (!draggingFolder) return true;
      return canReparentFolder(
        activeDragId,
        targetId,
        localEntriesRef.current,
        entriesByIdRef.current,
      );
    };

    if (!reorderEnabled) {
      // In Name/Protocol sort mode, only folder headers and the root zone are drop targets.
      const folderHit = findFolderHeaderHit(args, hitY, canTargetFolder, () => 0);
      if (folderHit != null) return [{ id: folderHit }];
      if (autoScrollRef.current.rootEnd) return [{ id: ROOT }];
      if (rootRect && hitY >= rootRect.top && hitY <= rootRect.bottom) {
        return [{ id: ROOT }];
      }
      return [];
    }

    if (
      !draggingFolder &&
      lastRootId &&
      rootRect &&
      pointerY != null &&
      (autoScrollRef.current.rootEnd ||
        (lastRootRect && pointerY >= lastRootRect.bottom && pointerY <= rootRect.bottom))
    ) {
      return [{ id: lastRootId }];
    }

    if (draggingFolder) {
      // Center band of a sibling folder header targets nesting into it; outer edges reorder siblings.
      const siblingFolders = (sourceContainer ? cs[sourceContainer] || [] : []).filter((id) =>
        isFolderId(id, cs),
      );
      if (pointerY != null) {
        const nestHit = findFolderHeaderHit(args, pointerY, canTargetFolder, (id, height) =>
          siblingFolders.includes(id) ? Math.min(8, height * 0.25) : 0,
        );
        if (nestHit != null) return [{ id: nestHit }];
      }
      if (
        sourceContainer &&
        sourceContainer !== FOLDERS &&
        rootRect &&
        pointerY != null &&
        pointerY >= rootRect.top &&
        pointerY <= rootRect.bottom
      ) {
        return [{ id: ROOT }];
      }
      return folderBlockCollisions(args, siblingFolders, rowNodesRef.current);
    }

    // Site dragging: resolve folder headers strictly by pointer Y so 28px rows
    // and the dragged row's own hidden placeholder cannot block or flap folder hits.
    const folderHit = findFolderHeaderHit(args, hitY, canTargetFolder, () => 0);
    if (folderHit != null) return [{ id: folderHit }];

    const nonFolderContainers = args.droppableContainers.filter(
      (container) => !isFolderId(String(container.id), cs),
    );
    return collisionDetectionStrategy({ ...args, droppableContainers: nonFolderContainers });
  };

  const handleDragStart = (event: DragStartEvent) => {
    draggingRef.current = true;
    clearHoverExpandTimer();
    const dragId = String(event.active.id);
    const visibleOrder = computeVisibleSiteOrder(
      containersRef.current,
      expandedFolderIdsRef.current ?? new Set(),
    ).map((item) => item.id);
    const dragIds = resolveEffectiveDragIds(
      selectedIdsRef.current,
      dragId,
      entriesByIdRef.current,
      visibleOrder,
    );
    activeDragIdsRef.current = dragIds;
    setActiveDragIds(dragIds);
    setActiveId(dragId);
    const node = rowNodesRef.current.get(event.active.id);
    const rect = node?.getBoundingClientRect();
    if (autoScrollRef.current.frame != null) cancelAnimationFrame(autoScrollRef.current.frame);
    const scrollContainer = node?.closest<HTMLElement>('.site-manage-list') ?? null;
    const activatorY =
      event.activatorEvent instanceof MouseEvent ? event.activatorEvent.clientY : undefined;
    const activatorX =
      event.activatorEvent instanceof MouseEvent ? event.activatorEvent.clientX : undefined;
    autoScrollRef.current.container = scrollContainer;
    autoScrollRef.current.pointerX =
      typeof activatorX === 'number' && Number.isFinite(activatorX) ? activatorX : null;
    autoScrollRef.current.pointerY =
      typeof activatorY === 'number' && Number.isFinite(activatorY) ? activatorY : null;
    autoScrollRef.current.rootEnd = false;
    dropTargetFolderRef.current = null;
    dropTargetRootRef.current = false;
    dropIndicatorRef.current = null;
    setDropTargetFolderId(null);
    setDropTargetRoot(false);
    setDropIndicator(null);
    setDragContentHeight(scrollContainer?.scrollHeight ?? null);

    const tickAutoScroll = () => {
      const state = autoScrollRef.current;
      const container = state.container;
      if (!draggingRef.current || !container) {
        state.frame = null;
        return;
      }
      const bounds = container.getBoundingClientRect();
      const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const edgeSize = Math.min(AUTO_SCROLL_EDGE_PX, bounds.height / 4);
      let speed = 0;
      const pointerInsideX =
        state.pointerX != null && state.pointerX >= bounds.left && state.pointerX <= bounds.right;
      if (pointerInsideX && state.pointerY != null && state.pointerY < bounds.top + edgeSize) {
        speed = -12 * (1 - Math.max(0, state.pointerY - bounds.top) / edgeSize);
      } else if (
        pointerInsideX &&
        state.pointerY != null &&
        state.pointerY > bounds.bottom - edgeSize
      ) {
        speed = 12 * (1 - Math.max(0, bounds.bottom - state.pointerY) / edgeSize);
      }
      if (speed !== 0) {
        const next = Math.max(0, Math.min(maxScrollTop, container.scrollTop + speed));
        if (next !== container.scrollTop) container.scrollTop = next;
      }
      state.rootEnd = pointerAtRootEnd(state);
      state.frame = requestAnimationFrame(tickAutoScroll);
    };
    autoScrollRef.current.frame = requestAnimationFrame(tickAutoScroll);
    setActiveRect(rect ? { width: rect.width, height: rect.height } : null);
  };

  const stopAutoScroll = () => {
    clearHoverExpandTimer();
    const state = autoScrollRef.current;
    if (state.frame != null) cancelAnimationFrame(state.frame);
    state.container = null;
    state.frame = null;
    state.pointerX = null;
    state.pointerY = null;
    state.rootEnd = false;
    dropTargetFolderRef.current = null;
    dropTargetRootRef.current = false;
    dropIndicatorRef.current = null;
    activeDragIdsRef.current = [];
  };

  const handleDragOver = (event: DragOverEvent) => {
    const { active, over } = event;
    const clearTargets = () => {
      dropTargetFolderRef.current = null;
      dropTargetRootRef.current = false;
      dropIndicatorRef.current = null;
      setDropTargetFolderId(null);
      setDropTargetRoot(false);
      setDropIndicator(null);
    };
    if (!over) {
      clearTargets();
      return;
    }
    const dragId = String(active.id);
    const activeKind: 'folder' | 'site' =
      active.data.current?.kind === 'folder' ? 'folder' : 'site';
    const cs = containersRef.current;
    const multiIds = activeDragIdsRef.current;

    if (multiIds.length > 1) {
      const overId = String(over.id);
      const dragSet = new Set(multiIds);
      const translated = active.rect.current.translated;
      const hitY =
        autoScrollRef.current.pointerY ??
        (translated
          ? translated.top + translated.height / 2
          : over.rect.top + over.rect.height / 2);

      if (overId === ROOT) {
        const canDropRoot = canMoveEntriesToFolder(
          multiIds,
          null,
          localEntriesRef.current,
          entriesByIdRef.current,
          cs,
        );
        dropTargetFolderRef.current = null;
        dropTargetRootRef.current = canDropRoot;
        dropIndicatorRef.current = null;
        setDropTargetFolderId(null);
        setDropTargetRoot(canDropRoot);
        setDropIndicator(null);
        return;
      }

      if (isFolderId(overId, cs)) {
        const { allFolders, sharedContainer } = resolveMultiFolderGroup(multiIds, cs);
        const sameSiblingGroup = Boolean(sharedContainer && cs[sharedContainer]?.includes(overId));
        const headerBounds =
          rowNodesRef.current.get(over.id)?.firstElementChild?.getBoundingClientRect() ?? over.rect;
        const inset = Math.min(8, headerBounds.height * 0.25);
        const inCenterBand =
          hitY >= headerBounds.top + inset && hitY <= headerBounds.bottom - inset;
        const canNest =
          !dragSet.has(overId) &&
          canMoveEntriesToFolder(
            multiIds,
            overId,
            localEntriesRef.current,
            entriesByIdRef.current,
            cs,
          );
        if (canNest && (!allFolders || !reorderEnabled || !sameSiblingGroup || inCenterBand)) {
          dropTargetFolderRef.current = overId;
          dropTargetRootRef.current = false;
          dropIndicatorRef.current = null;
          setDropTargetFolderId(overId);
          setDropTargetRoot(false);
          setDropIndicator(null);
          return;
        }
        if (allFolders && reorderEnabled && sameSiblingGroup && !dragSet.has(overId)) {
          const nextIndicator: DropIndicator = {
            rowId: overId,
            position: hitY >= headerBounds.top + headerBounds.height / 2 ? 'after' : 'before',
          };
          dropTargetFolderRef.current = null;
          dropTargetRootRef.current = false;
          dropIndicatorRef.current = nextIndicator;
          setDropTargetFolderId(null);
          setDropTargetRoot(false);
          setDropIndicator(nextIndicator);
          return;
        }
        clearTargets();
        return;
      }

      if (!reorderEnabled || dragSet.has(overId)) {
        clearTargets();
        return;
      }

      const destContainer = findSiteContainer(overId, cs);
      if (!destContainer) {
        clearTargets();
        return;
      }
      const dragFolders = multiIds.filter((id) => isFolderId(id, cs));
      if (dragFolders.length > 0) {
        const destFolderId = destContainer === ROOT ? null : destContainer;
        const movingFolders = dragFolders.filter(
          (id) => findEntryContainer(id, 'folder', cs) !== (destFolderId ?? FOLDERS),
        );
        if (
          movingFolders.length > 0 &&
          !canMoveEntriesToFolder(
            movingFolders,
            destFolderId,
            localEntriesRef.current,
            entriesByIdRef.current,
            cs,
          )
        ) {
          clearTargets();
          return;
        }
      }
      const rowRect = rowNodesRef.current.get(over.id)?.getBoundingClientRect() ?? over.rect;
      const nextIndicator: DropIndicator = {
        rowId: overId,
        position: hitY >= rowRect.top + rowRect.height / 2 ? 'after' : 'before',
      };
      dropTargetFolderRef.current = null;
      dropTargetRootRef.current = false;
      dropIndicatorRef.current = nextIndicator;
      setDropTargetFolderId(null);
      setDropTargetRoot(false);
      setDropIndicator(nextIndicator);
      return;
    }

    dropIndicatorRef.current = null;
    setDropIndicator(null);

    if (String(over.id) === ROOT) {
      const source = findEntryContainer(dragId, activeKind, cs);
      const canDropRoot =
        activeKind === 'site'
          ? source !== ROOT
          : source !== FOLDERS &&
            canReparentFolder(dragId, null, localEntriesRef.current, entriesByIdRef.current);
      const showRootHighlight =
        canDropRoot && (activeKind === 'folder' || !reorderEnabled || cs[ROOT].length === 0);
      dropTargetFolderRef.current = null;
      dropTargetRootRef.current = canDropRoot;
      setDropTargetFolderId(null);
      setDropTargetRoot(showRootHighlight);
      return;
    }
    dropTargetRootRef.current = false;
    setDropTargetRoot(false);

    const targetFolderId = resolveFolderDropTarget(dragId, activeKind, over.id, cs);
    if (activeKind === 'folder') {
      // Only treat as folder-nesting drop when pointer is within header (or sort mode disables sibling reorder).
      const pointerY = autoScrollRef.current.pointerY;
      const headerBounds = targetFolderId
        ? rowNodesRef.current.get(targetFolderId)?.firstElementChild?.getBoundingClientRect()
        : null;
      const sourceContainer = findEntryContainer(dragId, 'folder', cs);
      const sameSiblingGroup = Boolean(
        targetFolderId && sourceContainer && cs[sourceContainer]?.includes(targetFolderId),
      );
      const nestHit =
        Boolean(targetFolderId) &&
        (!reorderEnabled ||
          !sameSiblingGroup ||
          (pointerY != null &&
            headerBounds != null &&
            pointerY >= headerBounds.top + Math.min(8, headerBounds.height * 0.25) &&
            pointerY <= headerBounds.bottom - Math.min(8, headerBounds.height * 0.25)));
      const nextTarget = nestHit ? targetFolderId : null;
      dropTargetFolderRef.current = nextTarget;
      setDropTargetFolderId(nextTarget);
      return;
    }

    dropTargetFolderRef.current = targetFolderId;
    setDropTargetFolderId(targetFolderId);
    if (targetFolderId || !reorderEnabled) {
      return;
    }

    applyContainers((current) => {
      const overId = String(over.id);
      const sourceContainer = findSiteContainer(dragId, current);
      const destinationContainer = resolveSiteOverContainer(over.id, current);
      if (!sourceContainer || !destinationContainer || sourceContainer === destinationContainer) {
        return current;
      }
      const overIndex = current[destinationContainer]?.indexOf(overId) ?? -1;
      const translated = active.rect.current.translated;
      const insertAfter = Boolean(
        overIndex !== -1 &&
        translated &&
        translated.top + translated.height / 2 > over.rect.top + over.rect.height / 2,
      );
      return moveSiteRelative(current, dragId, destinationContainer, overId, insertAfter);
    });
  };

  const enqueueCommit = async (
    finalEntries: ManagedSite[],
    layout: SiteLayout,
    nextRequestedContainers: SiteContainers,
    nextManualEntries?: ManagedSite[],
  ): Promise<boolean> => {
    const scopeKey = managerScope ?? 'default';
    const commitScope = managerScope;
    const seq = (commitSeqByScopeRef.current.get(scopeKey) ?? 0) + 1;
    commitSeqByScopeRef.current.set(scopeKey, seq);
    pendingCommitsByScopeRef.current.set(scopeKey, scopePendingCount(scopeKey) + 1);
    requestedContainersRef.current = nextRequestedContainers;
    if (nextManualEntries) manualEntriesRef.current = nextManualEntries;
    onCommitStart?.();
    setLocalEntries(finalEntries);

    const send = async (): Promise<string | null> => {
      if (seq !== commitSeqByScopeRef.current.get(scopeKey)) return null;
      try {
        const result =
          commitScope !== undefined
            ? await onApplyLayout(layout, commitScope)
            : await onApplyLayout(layout);
        if (result?.ok !== false) {
          if (activeScopeRef.current === scopeKey) {
            persistedEntriesRef.current = finalEntries;
            if (nextManualEntries) persistedManualEntriesRef.current = nextManualEntries;
          }
          return null;
        }
        return friendlyError(commandResultError(result)) || '';
      } catch (cause) {
        return cause instanceof Error ? cause.message : '';
      }
    };
    const outcome = commitQueueRef.current.then(send);
    commitQueueRef.current = outcome;
    const errorMessage = await outcome;
    const nextPending = Math.max(0, scopePendingCount(scopeKey) - 1);
    if (nextPending === 0) pendingCommitsByScopeRef.current.delete(scopeKey);
    else pendingCommitsByScopeRef.current.set(scopeKey, nextPending);

    const isLatestForScope = seq === commitSeqByScopeRef.current.get(scopeKey);
    const isActiveScope = activeScopeRef.current === scopeKey;
    if (errorMessage !== null && isLatestForScope) {
      if (isActiveScope) {
        const persisted = persistedEntriesRef.current;
        manualEntriesRef.current = persistedManualEntriesRef.current;
        requestedContainersRef.current = null;
        setLocalEntries([...persisted]);
        if (!draggingRef.current) applyContainers(buildSiteContainers(persisted));
      }
      onCommitError?.(errorMessage);
    } else if (errorMessage === null && isLatestForScope) {
      onCommitSuccess?.();
    }
    syncStaleEntries(scopeKey);
    return errorMessage === null;
  };

  const commitDrag = async (finalContainers: SiteContainers): Promise<boolean> => {
    const scopeKey = managerScope ?? 'default';
    const requested =
      requestedContainersRef.current ?? buildSiteContainers(persistedEntriesRef.current);
    if (siteContainersMatch(finalContainers, requested)) {
      syncStaleEntries(scopeKey);
      return true;
    }
    const { finalEntries, layout } = buildLayoutFromContainers(
      finalContainers,
      entriesByIdRef.current,
    );
    return enqueueCommit(finalEntries, layout, finalContainers, finalEntries);
  };

  /**
   * Moves one or more top-level entries into `targetFolderId` (or root when `null`) while
   * preserving manual ordering — used by context-menu/bulk "Move to folder…" and sort-mode drags.
   */
  const reparentEntries = async (
    ids: readonly string[],
    targetFolderId: string | null,
  ): Promise<boolean> => {
    const baseEntries = manualEntriesRef.current;
    const baseById = new Map(baseEntries.map((entry) => [entry.id, entry]));
    const baseContainers = buildSiteContainers(baseEntries);
    const uniqueIds = [...new Set(ids)].filter((id) => baseById.has(id));
    if (uniqueIds.length === 0) return false;
    if (!canMoveEntriesToFolder(uniqueIds, targetFolderId, baseEntries, baseById, baseContainers)) {
      return false;
    }
    const movingSet = new Set(uniqueIds);
    const nextManual = baseEntries.map((item) =>
      movingSet.has(item.id) ? { ...item, parentId: targetFolderId } : item,
    );
    const layout: SiteLayout = nextManual.map((item) => ({
      id: item.id,
      parentId: item.parentId || null,
    }));
    const nextVisible = localEntriesRef.current.map((item) =>
      movingSet.has(item.id) ? { ...item, parentId: targetFolderId } : item,
    );
    const nextContainers = buildSiteContainers(nextVisible);
    applyContainers(nextContainers);
    return enqueueCommit(nextVisible, layout, nextContainers, nextManual);
  };

  const reparentEntry = async (
    id: string,
    kind: 'folder' | 'site',
    targetFolderId: string | null,
  ): Promise<boolean> => {
    const baseEntries = manualEntriesRef.current;
    const baseById = new Map(baseEntries.map((entry) => [entry.id, entry]));
    const entry = baseById.get(id);
    if (!entry) return false;
    if ((entry.parentId || null) === targetFolderId) return true;
    if (kind === 'folder' && !canReparentFolder(id, targetFolderId, baseEntries, baseById)) {
      return false;
    }
    return reparentEntries([id], targetFolderId);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    const cs = containersRef.current;
    const targetFolderId = dropTargetFolderRef.current;
    const droppedOnRoot = dropTargetRootRef.current;
    const indicator = dropIndicatorRef.current;
    const multiIds = activeDragIdsRef.current;
    const dropAtRootEnd = autoScrollRef.current.rootEnd;
    draggingRef.current = false;
    stopAutoScroll();

    const dragId = String(active.id);
    const activeKind: 'folder' | 'site' =
      active.data.current?.kind === 'folder' ? 'folder' : 'site';

    const finishDrop = (next: SiteContainers, shouldCommit = true, expandFolderId?: string) => {
      flushSync(() => {
        if (expandFolderId) onExpandFolderRef.current?.(expandFolderId);
        applyContainers(next);
        setActiveId(null);
        setActiveDragIds([]);
        setDropTargetFolderId(null);
        setDropTargetRoot(false);
        setDropIndicator(null);
        setDragContentHeight(null);
      });
      if (shouldCommit) void commitDrag(next);
      else syncStaleEntries();
    };

    const finishReparent = (destinationFolderId: string | null) => {
      flushSync(() => {
        if (destinationFolderId) onExpandFolderRef.current?.(destinationFolderId);
        setActiveId(null);
        setActiveDragIds([]);
        setDropTargetFolderId(null);
        setDropTargetRoot(false);
        setDropIndicator(null);
        setDragContentHeight(null);
      });
      if (multiIds.length > 1) void reparentEntries(multiIds, destinationFolderId);
      else void reparentEntry(dragId, activeKind, destinationFolderId);
    };

    if (!reorderEnabled) {
      if (targetFolderId) {
        finishReparent(targetFolderId);
        return;
      }
      if (droppedOnRoot || dropAtRootEnd || (over && String(over.id) === ROOT)) {
        finishReparent(null);
        return;
      }
      finishDrop(buildSiteContainers(localEntriesRef.current), false);
      return;
    }

    if (multiIds.length > 1) {
      if (targetFolderId) {
        if (
          !canMoveEntriesToFolder(
            multiIds,
            targetFolderId,
            localEntriesRef.current,
            entriesByIdRef.current,
            cs,
          )
        ) {
          finishDrop(buildSiteContainers(localEntriesRef.current), false);
          return;
        }
        finishDrop(moveEntriesIntoFolder(cs, multiIds, targetFolderId), true, targetFolderId);
        return;
      }
      if (droppedOnRoot || (over && String(over.id) === ROOT)) {
        if (
          !canMoveEntriesToFolder(
            multiIds,
            null,
            localEntriesRef.current,
            entriesByIdRef.current,
            cs,
          )
        ) {
          finishDrop(buildSiteContainers(localEntriesRef.current), false);
          return;
        }
        finishDrop(moveEntriesIntoFolder(cs, multiIds, null));
        return;
      }
      if (indicator) {
        const dest = isFolderId(indicator.rowId, cs)
          ? findEntryContainer(indicator.rowId, 'folder', cs)
          : findSiteContainer(indicator.rowId, cs);
        if (dest) {
          finishDrop(
            moveEntriesBlockRelative(
              cs,
              multiIds,
              dest,
              indicator.rowId,
              indicator.position === 'after',
            ),
          );
          return;
        }
      }
      if (dropAtRootEnd) {
        if (
          !canMoveEntriesToFolder(
            multiIds,
            null,
            localEntriesRef.current,
            entriesByIdRef.current,
            cs,
          )
        ) {
          finishDrop(buildSiteContainers(localEntriesRef.current), false);
          return;
        }
        finishDrop(moveEntriesIntoFolder(cs, multiIds, null));
        return;
      }
      finishDrop(buildSiteContainers(localEntriesRef.current), false);
      return;
    }

    if (activeKind !== 'folder' && dropAtRootEnd) {
      finishDrop(moveSiteToContainerEnd(cs, dragId, ROOT));
      return;
    }

    if (!over) {
      finishDrop(buildSiteContainers(localEntriesRef.current), false);
      return;
    }

    if (droppedOnRoot || (activeKind === 'folder' && String(over.id) === ROOT)) {
      if (
        activeKind === 'folder' &&
        !canReparentFolder(dragId, null, localEntriesRef.current, entriesByIdRef.current)
      ) {
        finishDrop(buildSiteContainers(localEntriesRef.current), false);
        return;
      }
      finishDrop(moveEntryIntoFolder(cs, dragId, activeKind, null));
      return;
    }

    if (targetFolderId) {
      if (
        activeKind === 'folder' &&
        !canReparentFolder(dragId, targetFolderId, localEntriesRef.current, entriesByIdRef.current)
      ) {
        finishDrop(buildSiteContainers(localEntriesRef.current), false);
        return;
      }
      finishDrop(moveEntryIntoFolder(cs, dragId, activeKind, targetFolderId), true, targetFolderId);
      return;
    }

    const overId = String(over.id);
    if (activeKind !== 'folder') {
      const sourceContainer = findSiteContainer(dragId, cs);
      const destinationContainer = resolveSiteOverContainer(over.id, cs);
      if (sourceContainer && destinationContainer && sourceContainer !== destinationContainer) {
        const overIndex = cs[destinationContainer]?.indexOf(overId) ?? -1;
        const translated = active.rect.current.translated;
        const insertAfter = Boolean(
          overIndex !== -1 &&
          translated &&
          translated.top + translated.height / 2 > over.rect.top + over.rect.height / 2,
        );
        finishDrop(moveSiteRelative(cs, dragId, destinationContainer, overId, insertAfter));
        return;
      }
    }

    const containerKey = findEntryContainer(dragId, activeKind, cs);
    const list = containerKey ? cs[containerKey] : undefined;
    if (!containerKey || !list) {
      finishDrop(cs);
      return;
    }
    const sameKind = (activeKind === 'folder') === isFolderId(overId, cs);
    const oldIdx = list.indexOf(dragId);
    const newIdx = sameKind ? list.indexOf(overId) : -1;
    const next =
      oldIdx !== -1 && newIdx !== -1 && oldIdx !== newIdx
        ? { ...cs, [containerKey]: arrayMove(list, oldIdx, newIdx) }
        : cs;
    finishDrop(next);
  };

  const moveEntryBy = async (id: string, kind: string | undefined, delta: number) => {
    if (!reorderEnabled) return;
    const cs = containersRef.current;
    const entryKind: 'folder' | 'site' = kind === 'folder' ? 'folder' : 'site';
    const containerKey = findEntryContainer(id, entryKind, cs);
    if (!containerKey) return;
    const list = cs[containerKey];
    if (!list) return;
    // Only swap with siblings of the same kind inside a folder container so
    // child folders stay grouped ahead of child bookmarks.
    const sameKindIndices = list
      .map((itemId, idx) => ({ itemId, idx }))
      .filter(({ itemId }) =>
        entryKind === 'folder' ? isFolderId(itemId, cs) : !isFolderId(itemId, cs),
      );
    const pos = sameKindIndices.findIndex((item) => item.itemId === id);
    const targetPos = pos + delta;
    if (pos === -1 || targetPos < 0 || targetPos >= sameKindIndices.length) return;
    const oldIndex = sameKindIndices[pos]!.idx;
    const newIndex = sameKindIndices[targetPos]!.idx;
    const next = { ...cs, [containerKey]: arrayMove(list, oldIndex, newIndex) };
    applyContainers(next);
    await commitDrag(next);
  };

  const handleDragCancel = () => {
    draggingRef.current = false;
    stopAutoScroll();
    setActiveId(null);
    setActiveDragIds([]);
    setDropTargetFolderId(null);
    setDropTargetRoot(false);
    setDropIndicator(null);
    setDragContentHeight(null);
    applyContainers(buildSiteContainers(localEntriesRef.current));
    syncStaleEntries();
  };

  return {
    activeDragIds,
    activeEntry,
    activeId,
    activeRect,
    canCollapseSource,
    collisionDetection,
    containers,
    dragContentHeight,
    dropIndicator,
    dropTargetFolderId,
    dropTargetRoot,
    entriesById,
    handleDragCancel,
    handleDragEnd,
    handleDragOver,
    handleDragStart,
    localEntries,
    modifiers: [restrictToVerticalAxis],
    moveEntryBy,
    reparentEntries,
    reparentEntry,
    registerRowNode,
    sensors,
    setLocalEntries,
  };
}
