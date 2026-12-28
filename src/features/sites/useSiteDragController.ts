import type { Dispatch, PointerEvent as ReactPointerEvent, SetStateAction } from 'react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { SiteLayout, SiteMutationResult } from '../../platform/api/sites.ts';
import { getInterfaceScale } from '../../platform/interfaceScale.ts';
import { commandResultError, errorMessage, friendlyError } from '../../shared/errorMessages.ts';
import { prefersReducedMotion } from '../../shared/reducedMotion.ts';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import type { DragSceneRects, SiteContainers, VerticalRect } from './siteDragModel.ts';
import {
  buildLayoutFromContainers,
  buildSiteContainers,
  canMoveEntriesToFolder,
  collapseCompanionDragEntries,
  computeRowShifts,
  computeVisibleSiteOrder,
  expandLeaderIntoMultiBlock,
  findEntryContainer,
  findSiteContainer,
  FOLDERS,
  moveEntriesIntoFolder,
  moveEntryIntoFolder,
  moveFolderRelative,
  moveListItem,
  moveSiteRelative,
  moveSiteToContainerEnd,
  resolveEffectiveDragIds,
  resolveFolderDragOutcome,
  resolveSiteDragOutcome,
  ROOT,
  siteContainersMatch,
} from './siteDragModel.ts';
import { canReparentFolder } from './siteManagerModel.ts';
import type { SiteManagerKind } from './siteManagerModel.ts';

export interface SiteDragControllerOptions {
  entries: readonly ManagedSite[];
  /** Preserved manual-order entries so folder drops in Name/Protocol sort modes don't overwrite manual ordering. */
  manualEntries?: readonly ManagedSite[];
  /** Optional comparator/sorter applied to optimistic visible entries after sort-mode reparenting. */
  sortVisibleEntries?: ((entries: readonly ManagedSite[]) => readonly ManagedSite[]) | undefined;
  managerScope?: SiteManagerKind;
  reorderEnabled?: boolean;
  selectedIds?: ReadonlySet<string>;
  expandedFolderIds?: ReadonlySet<string>;
  onDragActivate?: (id: string) => void;
  onExpandFolder?: (folderId: string) => void;
  onApplyLayout: (
    layout: SiteLayout,
    managerScope?: SiteManagerKind,
  ) => Promise<SiteMutationResult | undefined>;
  onCommitStart?: () => void;
  onCommitSuccess?: () => void;
  onCommitError?: (message: string) => void;
}

export interface DragOverlayRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface PendingPointerDrag {
  id: string;
  kind: 'folder' | 'site';
  pointerId: number;
  startX: number;
  startY: number;
}

interface ActiveDragSession {
  id: string;
  kind: 'folder' | 'site';
  pointerId: number;
  startY: number;
  startRectLeft: number;
  startRectTop: number;
  widthCss: number;
  heightCss: number;
  scrollContainer: HTMLElement | null;
  pointerX: number;
  pointerY: number;
  collapseOffsetY: number;
  postCollapseLeaderCenter: number;
  rootEnd: boolean;
  autoScrollFrame: number | null;
  detachScroll?: (() => void) | undefined;
  dragIds: string[];
  preDragContainers: SiteContainers;
  collapsedStart: SiteContainers | null;
  dropTargetFolderId: string | null;
  dropTargetRoot: boolean;
  overSiteId: string | null;
}

const DRAG_ACTIVATION_PX = 4;
const AUTO_SCROLL_EDGE_PX = 48;
const HOVER_EXPAND_DELAY_MS = 500;
const FLIP_DURATION_MS = 140;
const FLIP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const EMPTY_SHIFTS: ReadonlyMap<string, number> = new Map();

interface ActiveFlip {
  anim: Animation;
  targetShiftY: number;
}

/** Reads the current interpolated CSS translateY (in CSS px) from a live DOM node, or null if unavailable. */
function readLiveTransformY(node: HTMLElement): number | null {
  if (typeof window === 'undefined' || !(node instanceof Element)) return null;
  const raw = window.getComputedStyle(node).transform;
  if (!raw || raw === 'none') return 0;
  if (raw.startsWith('matrix3d(')) {
    const parts = raw.slice(9, -1).split(',');
    return Number.parseFloat(parts[13] ?? '0') || 0;
  }
  if (raw.startsWith('matrix(')) {
    const parts = raw.slice(7, -1).split(',');
    return Number.parseFloat(parts[5] ?? '0') || 0;
  }
  return null;
}

function shiftsEqual(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

function toVerticalRect(rect: DOMRect | undefined): VerticalRect | null {
  if (!rect || rect.height <= 0) return null;
  return { top: rect.top, bottom: rect.bottom, height: rect.height };
}

function isPointerAtRootEnd(
  container: HTMLElement | null,
  rootZoneEl: HTMLElement | null,
  lastRootBottom: number | undefined,
  pointerX: number,
  pointerY: number,
): boolean {
  if (!container) return false;
  const bounds = container.getBoundingClientRect();
  const rootBounds = (
    rootZoneEl ?? container.querySelector('.site-manage-root-zone')
  )?.getBoundingClientRect();
  if (!rootBounds || bounds.height <= 0) return false;
  const rootBottomVisible = rootBounds.bottom <= bounds.bottom + 1;
  if (!rootBottomVisible || pointerX < bounds.left || pointerX > bounds.right) return false;
  // Only force root-end once the pointer is past the untransformed last root row
  // itself (in the empty root tail or past the viewport bottom), never over upper rows.
  if (lastRootBottom != null && lastRootBottom > 0) {
    return pointerY >= lastRootBottom;
  }
  return pointerY >= rootBounds.top && pointerY >= bounds.bottom - AUTO_SCROLL_EDGE_PX;
}

export interface SiteDragControllerModel {
  activeDragIds: string[];
  activeEntry: ManagedSite | null | undefined;
  activeId: string | null;
  overlayRect: DragOverlayRect | null;
  canCollapseSource: boolean;
  containers: SiteContainers;
  dragContentHeight: number | null;
  dropTargetFolderId: string | null;
  dropTargetRoot: boolean;
  entriesById: Map<string, ManagedSite>;
  rowShifts: ReadonlyMap<string, number>;
  handleRowPointerDown: (
    event: ReactPointerEvent<HTMLElement>,
    id: string,
    kind: 'folder' | 'site',
  ) => void;
  handleDragCancel: () => void;
  localEntries: ManagedSite[];
  moveEntryBy: (id: string, kind: string | undefined, delta: number) => Promise<void>;
  reparentEntries: (ids: readonly string[], targetFolderId: string | null) => Promise<boolean>;
  reparentEntry: (
    id: string,
    kind: 'folder' | 'site',
    targetFolderId: string | null,
  ) => Promise<boolean>;
  registerRowNode: (id: string) => (node: HTMLElement | null) => void;
  registerRootZoneNode: (node: HTMLElement | null) => void;
  registerOverlayNode: (node: HTMLElement | null) => void;
  setLocalEntries: Dispatch<SetStateAction<ManagedSite[]>>;
}

export function useSiteDragController({
  entries,
  manualEntries,
  sortVisibleEntries,
  managerScope,
  reorderEnabled = true,
  selectedIds,
  expandedFolderIds,
  onDragActivate,
  onExpandFolder,
  onApplyLayout,
  onCommitStart,
  onCommitSuccess,
  onCommitError,
}: SiteDragControllerOptions): SiteDragControllerModel {
  const scopeKey = managerScope ?? 'default';
  const effectiveManualEntries = manualEntries ?? entries;

  const [renderedScope, setRenderedScope] = useState(scopeKey);
  const [localEntries, setLocalEntries] = useState<ManagedSite[]>(() => [...entries]);
  const [containers, setContainers] = useState<SiteContainers>(() => buildSiteContainers(entries));
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeDragIds, setActiveDragIds] = useState<string[]>([]);
  const [overlayRect, setOverlayRect] = useState<DragOverlayRect | null>(null);
  const [rowShifts, setRowShifts] = useState<ReadonlyMap<string, number>>(EMPTY_SHIFTS);
  const [dropTargetFolderId, setDropTargetFolderId] = useState<string | null>(null);
  const [dropTargetRoot, setDropTargetRoot] = useState(false);
  const [dragContentHeight, setDragContentHeight] = useState<number | null>(null);

  // Cohesive refs: latest props vs active-scope optimistic/persisted snapshot.
  const propsRef = useRef({
    entries,
    manualEntries: effectiveManualEntries,
    sortVisibleEntries,
    scopeKey,
    managerScope,
    reorderEnabled,
    selectedIds,
    expandedFolderIds,
    onDragActivate,
    onExpandFolder,
    onApplyLayout,
    onCommitStart,
    onCommitSuccess,
    onCommitError,
  });
  propsRef.current = {
    entries,
    manualEntries: effectiveManualEntries,
    sortVisibleEntries,
    scopeKey,
    managerScope,
    reorderEnabled,
    selectedIds,
    expandedFolderIds,
    onDragActivate,
    onExpandFolder,
    onApplyLayout,
    onCommitStart,
    onCommitSuccess,
    onCommitError,
  };

  const syncRef = useRef({
    persistedEntries: entries,
    persistedManual: effectiveManualEntries,
    workingManual: effectiveManualEntries,
    localEntries,
    stale: false,
    requestedContainers: null as SiteContainers | null,
  });

  const containersRef = useRef(containers);
  const rowShiftsRef = useRef<ReadonlyMap<string, number>>(rowShifts);
  const committedRowShiftsRef = useRef<ReadonlyMap<string, number>>(rowShifts);
  const pendingDragRef = useRef<PendingPointerDrag | null>(null);
  const sessionRef = useRef<ActiveDragSession | null>(null);
  const detachListenersRef = useRef<(() => void) | null>(null);
  const hoverExpandTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingCommitsByScopeRef = useRef(new Map<string, number>());
  const commitSeqByScopeRef = useRef(new Map<string, number>());
  const commitQueueRef = useRef<Promise<unknown>>(Promise.resolve());

  const rowNodesRef = useRef(new Map<string, HTMLElement>());
  const rowNodeCallbacksRef = useRef(new Map<string, (node: HTMLElement | null) => void>());
  const rootZoneNodeRef = useRef<HTMLElement | null>(null);
  const overlayNodeRef = useRef<HTMLElement | null>(null);
  const overlayOffsetYRef = useRef(0);
  const flipAnimsRef = useRef(new Map<HTMLElement, ActiveFlip>());

  const cancelFlipAnimations = () => {
    for (const flip of flipAnimsRef.current.values()) {
      flip.anim.cancel();
    }
    flipAnimsRef.current.clear();
  };

  const registerRowNode = useCallback((id: string) => {
    let cb = rowNodeCallbacksRef.current.get(id);
    if (!cb) {
      cb = (node: HTMLElement | null) => {
        if (node) rowNodesRef.current.set(id, node);
        else rowNodesRef.current.delete(id);
      };
      rowNodeCallbacksRef.current.set(id, cb);
    }
    return cb;
  }, []);

  const registerRootZoneNode = useCallback((node: HTMLElement | null) => {
    rootZoneNodeRef.current = node;
  }, []);

  const registerOverlayNode = useCallback((node: HTMLElement | null) => {
    overlayNodeRef.current = node;
    if (node) {
      node.style.transform = `translate3d(0, ${overlayOffsetYRef.current}px, 0)`;
    }
  }, []);

  const clearHoverExpandTimer = () => {
    if (hoverExpandTimerRef.current != null) {
      clearTimeout(hoverExpandTimerRef.current);
      hoverExpandTimerRef.current = null;
    }
  };

  const teardownSessionHandles = () => {
    clearHoverExpandTimer();
    cancelFlipAnimations();
    detachListenersRef.current?.();
    detachListenersRef.current = null;
    pendingDragRef.current = null;
    const session = sessionRef.current;
    if (session?.autoScrollFrame != null) cancelAnimationFrame(session.autoScrollFrame);
    session?.detachScroll?.();
    sessionRef.current = null;
    overlayOffsetYRef.current = 0;
    document.body.classList.remove('site-drag-active');
  };

  // Synchronous scope switch: derive fresh entries/containers immediately on this
  // render so entriesById and localEntries never expose the previous scope for a frame.
  const scopeChanged = renderedScope !== scopeKey;
  let activeLocalEntries = localEntries;
  let activeContainers = containers;
  if (scopeChanged) {
    teardownSessionHandles();
    activeLocalEntries = [...entries];
    activeContainers = buildSiteContainers(activeLocalEntries);
    syncRef.current = {
      persistedEntries: entries,
      persistedManual: effectiveManualEntries,
      workingManual: effectiveManualEntries,
      localEntries: activeLocalEntries,
      stale: false,
      requestedContainers: null,
    };
    containersRef.current = activeContainers;
    rowShiftsRef.current = EMPTY_SHIFTS;
    committedRowShiftsRef.current = EMPTY_SHIFTS;
    setRenderedScope(scopeKey);
    setLocalEntries(activeLocalEntries);
    setContainers(activeContainers);
    setActiveId(null);
    setActiveDragIds([]);
    setOverlayRect(null);
    setRowShifts(EMPTY_SHIFTS);
    setDropTargetFolderId(null);
    setDropTargetRoot(false);
    setDragContentHeight(null);
  }

  syncRef.current.localEntries = activeLocalEntries;

  const entriesById = useMemo(
    () => new Map<string, ManagedSite>(activeLocalEntries.map((entry) => [entry.id, entry])),
    [activeLocalEntries],
  );
  const entriesByIdRef = useRef(entriesById);
  entriesByIdRef.current = entriesById;

  const scopePendingCount = (key: string) => pendingCommitsByScopeRef.current.get(key) ?? 0;

  const applyContainers = (
    next: SiteContainers | ((previous: SiteContainers) => SiteContainers),
  ) => {
    const resolved = typeof next === 'function' ? next(containersRef.current) : next;
    containersRef.current = resolved;
    setContainers(resolved);
  };

  const applyRowShifts = (next: ReadonlyMap<string, number>) => {
    if (shiftsEqual(rowShiftsRef.current, next)) return;
    rowShiftsRef.current = next;
    setRowShifts(next);
  };

  const syncStaleEntries = (targetScope = propsRef.current.scopeKey) => {
    if (
      targetScope !== propsRef.current.scopeKey ||
      sessionRef.current != null ||
      scopePendingCount(targetScope) > 0 ||
      !syncRef.current.stale
    ) {
      return;
    }
    const { entries: latestEntries, manualEntries: latestManual } = propsRef.current;
    const fresh = [...latestEntries];
    syncRef.current = {
      persistedEntries: latestEntries,
      persistedManual: latestManual,
      workingManual: latestManual,
      localEntries: fresh,
      stale: false,
      requestedContainers: null,
    };
    setLocalEntries(fresh);
  };

  useEffect(() => {
    if (sessionRef.current != null || scopePendingCount(scopeKey) > 0) {
      syncRef.current.stale = true;
      return;
    }
    const fresh = [...entries];
    syncRef.current = {
      persistedEntries: entries,
      persistedManual: effectiveManualEntries,
      workingManual: effectiveManualEntries,
      localEntries: fresh,
      stale: false,
      requestedContainers: null,
    };
    setLocalEntries(fresh);
  }, [entries, effectiveManualEntries, scopeKey]);

  useLayoutEffect(() => {
    committedRowShiftsRef.current = rowShifts;
  }, [rowShifts]);

  useEffect(() => {
    if (sessionRef.current == null) applyContainers(buildSiteContainers(localEntries));
  }, [localEntries]);

  const teardownRef = useRef(teardownSessionHandles);
  teardownRef.current = teardownSessionHandles;
  useEffect(() => () => teardownRef.current(), []);

  // Auto-expand a collapsed non-empty folder after hovering over it mid-drag.
  useEffect(() => {
    clearHoverExpandTimer();
    const session = sessionRef.current;
    if (!session || !dropTargetFolderId || !propsRef.current.onExpandFolder) return;
    const expanded = propsRef.current.expandedFolderIds;
    if (!expanded || expanded.has(dropTargetFolderId)) return;
    if ((containersRef.current[dropTargetFolderId]?.length ?? 0) === 0) return;
    const targetId = dropTargetFolderId;
    hoverExpandTimerRef.current = setTimeout(() => {
      hoverExpandTimerRef.current = null;
      if (sessionRef.current?.dropTargetFolderId !== targetId) return;
      propsRef.current.onExpandFolder?.(targetId);
    }, HOVER_EXPAND_DELAY_MS);
    return clearHoverExpandTimer;
  }, [dropTargetFolderId]);

  const isFolderId = (id: string, cs: SiteContainers) =>
    id !== FOLDERS && id !== ROOT && Object.prototype.hasOwnProperty.call(cs, id);

  const canPlaceMultiInContainer = (
    multiIds: readonly string[],
    targetFolderId: string | null,
    baseCs: SiteContainers,
  ): boolean => {
    const movingFolders = multiIds.filter(
      (id) =>
        isFolderId(id, baseCs) &&
        findEntryContainer(id, 'folder', baseCs) !== (targetFolderId ?? FOLDERS),
    );
    if (movingFolders.length === 0) return true;
    return canMoveEntriesToFolder(
      movingFolders,
      targetFolderId,
      syncRef.current.localEntries,
      entriesByIdRef.current,
      baseCs,
    );
  };

  const canMoveActiveToFolder = (
    session: ActiveDragSession,
    targetFolderId: string | null,
    cs: SiteContainers,
  ): boolean => {
    if (session.dragIds.length > 1) {
      if (propsRef.current.reorderEnabled) {
        const destContainer = targetFolderId ?? (session.kind === 'folder' ? FOLDERS : ROOT);
        if (findEntryContainer(session.id, session.kind, cs) === destContainer) return false;
        return canPlaceMultiInContainer(session.dragIds, targetFolderId, session.preDragContainers);
      }
      return canMoveEntriesToFolder(
        session.dragIds,
        targetFolderId,
        syncRef.current.localEntries,
        entriesByIdRef.current,
        session.preDragContainers,
      );
    }
    if (targetFolderId == null) {
      if (session.kind === 'site') return findEntryContainer(session.id, 'site', cs) !== ROOT;
      return (
        findEntryContainer(session.id, 'folder', cs) !== FOLDERS &&
        canReparentFolder(session.id, null, syncRef.current.localEntries, entriesByIdRef.current)
      );
    }
    if (findEntryContainer(session.id, session.kind, cs) === targetFolderId) return false;
    if (session.kind === 'site') return true;
    return canReparentFolder(
      session.id,
      targetFolderId,
      syncRef.current.localEntries,
      entriesByIdRef.current,
    );
  };

  /** Reads live untransformed viewport rects directly from mounted DOM nodes. */
  const measureSceneRects = (
    cs: SiteContainers,
    shifts: ReadonlyMap<string, number>,
    scale: number,
    scrollContainer: HTMLElement | null,
    collapsedRootSourceId: string | null = null,
    collapsedHeightPx = 0,
  ): DragSceneRects => {
    const folders = new Map<string, { group: VerticalRect; header: VerticalRect }>();
    const sites = new Map<string, VerticalRect>();
    const ownTransformCache = new Map<string, number>();

    const ownTransformY = (id: string, isFolder: boolean): number => {
      const cached = ownTransformCache.get(id);
      if (cached !== undefined) return cached;
      const node = rowNodesRef.current.get(id);
      const live = node ? readLiveTransformY(node) : null;
      const value = live ?? (isFolder ? 0 : (shifts.get(id) ?? 0));
      ownTransformCache.set(id, value);
      return value;
    };

    const measureSite = (siteId: string, ancestorTransformY: number, extraOffsetPx = 0) => {
      const node = rowNodesRef.current.get(siteId);
      if (!node) return;
      const raw = node.getBoundingClientRect();
      if (raw.height <= 0) return;
      const totalPx = (ancestorTransformY + ownTransformY(siteId, false)) * scale;
      sites.set(siteId, {
        top: raw.top - totalPx + extraOffsetPx,
        bottom: raw.bottom - totalPx + extraOffsetPx,
        height: raw.height,
      });
    };

    const walkFolder = (folderId: string, ancestorTransformY: number) => {
      const node = rowNodesRef.current.get(folderId);
      const totalY = ancestorTransformY + ownTransformY(folderId, true);
      const offsetPx = totalY * scale;
      if (node) {
        const rawGroup = toVerticalRect(node.getBoundingClientRect());
        if (rawGroup) {
          const group: VerticalRect = {
            top: rawGroup.top - offsetPx,
            bottom: rawGroup.bottom - offsetPx,
            height: rawGroup.height,
          };
          const rawHeader = toVerticalRect(node.firstElementChild?.getBoundingClientRect());
          const header: VerticalRect = rawHeader
            ? {
                top: rawHeader.top - offsetPx,
                bottom: rawHeader.bottom - offsetPx,
                height: rawHeader.height,
              }
            : group;
          folders.set(folderId, { group, header });
        }
      }
      for (const childId of cs[folderId] || []) {
        if (isFolderId(childId, cs)) walkFolder(childId, totalY);
        else measureSite(childId, totalY);
      }
    };

    for (const folderId of cs[FOLDERS]) walkFolder(folderId, 0);
    // When a root source slot is collapsed (.collapse-source) while hovering a
    // folder above it, restore its height to subsequent root sites so leaving
    // the folder never overshoots their midpoints by one row on the transition frame.
    let pastCollapsedRoot = false;
    for (const siteId of cs[ROOT]) {
      if (collapsedRootSourceId && siteId === collapsedRootSourceId) {
        measureSite(siteId, 0, 0);
        pastCollapsedRoot = true;
      } else {
        measureSite(siteId, 0, pastCollapsedRoot ? collapsedHeightPx : 0);
      }
    }

    const rootNode =
      rootZoneNodeRef.current ??
      scrollContainer?.querySelector<HTMLElement>('.site-manage-root-zone') ??
      null;
    const rawRootZone = toVerticalRect(rootNode?.getBoundingClientRect());
    const rootZone =
      rawRootZone && pastCollapsedRoot
        ? {
            top: rawRootZone.top,
            bottom: rawRootZone.bottom + collapsedHeightPx,
            height: rawRootZone.height + collapsedHeightPx,
          }
        : rawRootZone;
    return { folders, sites, rootZone };
  };

  /**
   * Commits a synchronous drag layout change and animates only the rows/folders
   * whose settled target actually moved. Already-running FLIP animations on
   * untouched siblings keep playing uninterrupted so rapid sweeping feels like
   * a smooth wave instead of stuttering from repeated restarts.
   */
  const commitWithFlip = (activeDragId: string, update: () => void) => {
    if (prefersReducedMotion()) {
      cancelFlipAnimations();
      flushSync(update);
      return;
    }

    const scale = getInterfaceScale();
    const scrollEl = sessionRef.current?.scrollContainer ?? null;
    const beforeScrollTop = scrollEl?.scrollTop ?? 0;
    const prevCs = containersRef.current;
    const prevShifts = rowShiftsRef.current;

    const beforeSnapshots = new Map<string, { visualTop: number; settledTop: number }>();

    const captureNode = (
      id: string,
      isFolder: boolean,
      ancestorLiveY: number,
      ancestorTargetY: number,
    ): { liveY: number; targetY: number } => {
      const targetY = isFolder ? 0 : (prevShifts.get(id) ?? 0);
      const node = rowNodesRef.current.get(id);
      const liveY = (node ? readLiveTransformY(node) : null) ?? targetY;
      if (id !== activeDragId && node) {
        const rect = node.getBoundingClientRect();
        if (rect.height > 0) {
          const settledTop = rect.top - (ancestorLiveY + liveY - ancestorTargetY - targetY) * scale;
          beforeSnapshots.set(id, { visualTop: rect.top, settledTop });
        }
      }
      return { liveY: ancestorLiveY + liveY, targetY: ancestorTargetY + targetY };
    };

    const captureFolder = (folderId: string, ancestorLiveY: number, ancestorTargetY: number) => {
      const { liveY, targetY } = captureNode(folderId, true, ancestorLiveY, ancestorTargetY);
      for (const childId of prevCs[folderId] || []) {
        if (isFolderId(childId, prevCs)) captureFolder(childId, liveY, targetY);
        else captureNode(childId, false, liveY, targetY);
      }
    };

    for (const folderId of prevCs[FOLDERS]) captureFolder(folderId, 0, 0);
    for (const siteId of prevCs[ROOT]) captureNode(siteId, false, 0, 0);

    flushSync(update);

    const scrollDeltaPx = ((scrollEl?.scrollTop ?? 0) - beforeScrollTop) * scale;
    const cs = containersRef.current;
    const shifts = rowShiftsRef.current;

    const animateNode = (
      id: string,
      isFolder: boolean,
      ancestorLiveY: number,
      ancestorTargetY: number,
      inheritedDeltaPx: number,
    ): { liveY: number; targetY: number; inheritedDeltaPx: number } => {
      const targetShiftY = isFolder ? 0 : (shifts.get(id) ?? 0);
      const node = rowNodesRef.current.get(id);
      const before = id !== activeDragId ? beforeSnapshots.get(id) : undefined;
      if (!before || !node || typeof node.animate !== 'function') {
        const currentLiveY = (node ? readLiveTransformY(node) : null) ?? targetShiftY;
        return {
          liveY: ancestorLiveY + currentLiveY,
          targetY: ancestorTargetY + targetShiftY,
          inheritedDeltaPx,
        };
      }

      const prevFlip = flipAnimsRef.current.get(node);
      const afterRect = node.getBoundingClientRect();
      if (afterRect.height <= 0) {
        return {
          liveY: ancestorLiveY + targetShiftY,
          targetY: ancestorTargetY + targetShiftY,
          inheritedDeltaPx,
        };
      }

      const currentLiveY =
        readLiveTransformY(node) ?? (prevFlip ? prevFlip.targetShiftY : targetShiftY);
      const afterSettledTop =
        afterRect.top - (ancestorLiveY + currentLiveY - ancestorTargetY - targetShiftY) * scale;
      const beforeSettledTop = before.settledTop - scrollDeltaPx;
      const beforeVisualTop = before.visualTop - scrollDeltaPx;

      if (prevFlip) {
        const targetMoved = Math.abs(afterSettledTop - beforeSettledTop) >= 1;
        const shiftChanged = prevFlip.targetShiftY !== targetShiftY;
        if (!targetMoved && !shiftChanged) {
          // Keep the running animation uninterrupted; propagate its remaining offset to children.
          return {
            liveY: ancestorLiveY + currentLiveY,
            targetY: ancestorTargetY + targetShiftY,
            inheritedDeltaPx: beforeVisualTop - afterSettledTop,
          };
        }
        prevFlip.anim.cancel();
        flipAnimsRef.current.delete(node);
      }

      const rawDeltaPx = beforeVisualTop - afterSettledTop;
      const ownDeltaPx = rawDeltaPx - inheritedDeltaPx;
      if (Math.abs(ownDeltaPx) < 1) {
        return {
          liveY: ancestorLiveY + targetShiftY,
          targetY: ancestorTargetY + targetShiftY,
          inheritedDeltaPx,
        };
      }

      const fromY = targetShiftY + ownDeltaPx / scale;
      const anim = node.animate(
        [
          { transform: `translate3d(0, ${fromY}px, 0)` },
          { transform: `translate3d(0, ${targetShiftY}px, 0)` },
        ],
        {
          duration: FLIP_DURATION_MS,
          easing: FLIP_EASING,
        },
      );
      const activeFlip: ActiveFlip = { anim, targetShiftY };
      flipAnimsRef.current.set(node, activeFlip);
      const cleanup = () => {
        if (flipAnimsRef.current.get(node) === activeFlip) {
          flipAnimsRef.current.delete(node);
        }
      };
      anim.onfinish = cleanup;
      anim.oncancel = cleanup;
      const appliedLiveY = readLiveTransformY(node) ?? targetShiftY;
      return {
        liveY: ancestorLiveY + appliedLiveY,
        targetY: ancestorTargetY + targetShiftY,
        inheritedDeltaPx: inheritedDeltaPx + ownDeltaPx,
      };
    };

    const walkFolder = (
      folderId: string,
      ancestorLiveY: number,
      ancestorTargetY: number,
      inheritedDeltaPx: number,
    ) => {
      const next = animateNode(folderId, true, ancestorLiveY, ancestorTargetY, inheritedDeltaPx);
      for (const childId of cs[folderId] || []) {
        if (isFolderId(childId, cs)) {
          walkFolder(childId, next.liveY, next.targetY, next.inheritedDeltaPx);
        } else {
          animateNode(childId, false, next.liveY, next.targetY, next.inheritedDeltaPx);
        }
      }
    };

    for (const folderId of cs[FOLDERS]) walkFolder(folderId, 0, 0, 0);
    for (const siteId of cs[ROOT]) animateNode(siteId, false, 0, 0, 0);
  };

  const syncDropTarget = (
    session: ActiveDragSession,
    nextFolderId: string | null,
    nextRoot: boolean,
    highlightRoot = nextRoot,
  ) => {
    if (session.dropTargetFolderId !== nextFolderId) {
      session.dropTargetFolderId = nextFolderId;
      setDropTargetFolderId(nextFolderId);
    }
    session.dropTargetRoot = nextRoot;
    setDropTargetRoot(highlightRoot);
  };

  const enqueueCommit = async (
    finalEntries: ManagedSite[],
    layout: SiteLayout,
    nextRequestedContainers: SiteContainers,
    nextManualEntries?: ManagedSite[],
  ): Promise<boolean> => {
    const { scopeKey: commitScopeKey, managerScope: commitScope } = propsRef.current;
    const seq = (commitSeqByScopeRef.current.get(commitScopeKey) ?? 0) + 1;
    commitSeqByScopeRef.current.set(commitScopeKey, seq);
    pendingCommitsByScopeRef.current.set(commitScopeKey, scopePendingCount(commitScopeKey) + 1);
    syncRef.current.requestedContainers = nextRequestedContainers;
    if (nextManualEntries) syncRef.current.workingManual = nextManualEntries;
    propsRef.current.onCommitStart?.();
    setLocalEntries(finalEntries);

    const send = async (): Promise<string | null> => {
      if (seq !== commitSeqByScopeRef.current.get(commitScopeKey)) return null;
      try {
        const result =
          commitScope !== undefined
            ? await propsRef.current.onApplyLayout(layout, commitScope)
            : await propsRef.current.onApplyLayout(layout);
        if (result?.ok !== false) {
          if (propsRef.current.scopeKey === commitScopeKey) {
            syncRef.current.persistedEntries = finalEntries;
            if (nextManualEntries) syncRef.current.persistedManual = nextManualEntries;
          }
          return null;
        }
        return friendlyError(commandResultError(result)) || '';
      } catch (cause) {
        return errorMessage(cause);
      }
    };
    const outcome = commitQueueRef.current.then(send);
    commitQueueRef.current = outcome;
    const err = await outcome;
    const nextPending = Math.max(0, scopePendingCount(commitScopeKey) - 1);
    if (nextPending === 0) pendingCommitsByScopeRef.current.delete(commitScopeKey);
    else pendingCommitsByScopeRef.current.set(commitScopeKey, nextPending);

    const isLatestForScope = seq === commitSeqByScopeRef.current.get(commitScopeKey);
    const isActiveScope = propsRef.current.scopeKey === commitScopeKey;
    if (err !== null && isLatestForScope) {
      if (isActiveScope) {
        const persisted = [...syncRef.current.persistedEntries];
        syncRef.current.workingManual = syncRef.current.persistedManual;
        syncRef.current.requestedContainers = null;
        setLocalEntries(persisted);
        if (sessionRef.current != null) {
          // Keep an in-flight second drag's rollback snapshot aligned with the
          // reverted persisted state so cancelling it never resurrects the failed order.
          sessionRef.current.preDragContainers = buildSiteContainers(persisted);
          syncRef.current.stale = true;
        } else {
          applyContainers(buildSiteContainers(persisted));
        }
      }
      propsRef.current.onCommitError?.(err);
    } else if (err === null && isLatestForScope) {
      propsRef.current.onCommitSuccess?.();
    }
    syncStaleEntries(commitScopeKey);
    return err === null;
  };

  const commitDrag = async (finalContainers: SiteContainers): Promise<boolean> => {
    const requested =
      syncRef.current.requestedContainers ?? buildSiteContainers(syncRef.current.persistedEntries);
    if (siteContainersMatch(finalContainers, requested)) {
      syncStaleEntries();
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
    const baseEntries = syncRef.current.workingManual;
    const baseById = new Map(baseEntries.map((entry) => [entry.id, entry]));
    const baseContainers = buildSiteContainers(baseEntries);
    const uniqueIds = [...new Set(ids)].filter((id) => baseById.has(id));
    if (uniqueIds.length === 0) {
      syncStaleEntries();
      return false;
    }
    if (!canMoveEntriesToFolder(uniqueIds, targetFolderId, baseEntries, baseById, baseContainers)) {
      syncStaleEntries();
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
    const mappedVisible = syncRef.current.localEntries.map((item) =>
      movingSet.has(item.id) ? { ...item, parentId: targetFolderId } : item,
    );
    const nextVisible = propsRef.current.sortVisibleEntries
      ? [...propsRef.current.sortVisibleEntries(mappedVisible)]
      : mappedVisible;
    const nextContainers = buildSiteContainers(nextVisible);
    applyContainers(nextContainers);
    return enqueueCommit(nextVisible, layout, nextContainers, nextManual);
  };

  const reparentEntry = async (
    id: string,
    kind: 'folder' | 'site',
    targetFolderId: string | null,
  ): Promise<boolean> => {
    const baseEntries = syncRef.current.workingManual;
    const baseById = new Map(baseEntries.map((entry) => [entry.id, entry]));
    const entry = baseById.get(id);
    if (!entry) {
      syncStaleEntries();
      return false;
    }
    if ((entry.parentId || null) === targetFolderId) {
      syncStaleEntries();
      return true;
    }
    if (kind === 'folder' && !canReparentFolder(id, targetFolderId, baseEntries, baseById)) {
      syncStaleEntries();
      return false;
    }
    return reparentEntries([id], targetFolderId);
  };

  const evaluatePointer = (session: ActiveDragSession) => {
    const scale = getInterfaceScale();
    const cs = containersRef.current;
    const allowReorder = propsRef.current.reorderEnabled;
    if (session.collapseOffsetY > 0) {
      session.collapseOffsetY = Math.min(
        session.collapseOffsetY,
        Math.max(0, session.pointerY - session.postCollapseLeaderCenter),
      );
    }
    const hitY = session.pointerY - session.collapseOffsetY;

    const rawOverlayTop = session.startRectTop + (session.pointerY - session.startY);
    const listBounds = session.scrollContainer?.getBoundingClientRect();
    let padTopPx = 0;
    let padBottomPx = 0;
    if (
      session.scrollContainer &&
      typeof window !== 'undefined' &&
      session.scrollContainer instanceof Element
    ) {
      const listStyle = window.getComputedStyle(session.scrollContainer);
      padTopPx = (Number.parseFloat(listStyle.paddingTop) || 0) * scale;
      padBottomPx = (Number.parseFloat(listStyle.paddingBottom) || 0) * scale;
    }
    const overlayHeightPx = session.heightCss * scale;
    const minOverlayTop =
      listBounds && listBounds.height > 0 ? listBounds.top + padTopPx : rawOverlayTop;
    const maxOverlayTop =
      listBounds && listBounds.height > 0
        ? Math.max(minOverlayTop, listBounds.bottom - padBottomPx - overlayHeightPx)
        : rawOverlayTop;
    const clampedOverlayTop =
      listBounds && listBounds.height > 0
        ? Math.max(minOverlayTop, Math.min(maxOverlayTop, rawOverlayTop))
        : rawOverlayTop;
    const offsetY = (clampedOverlayTop - session.startRectTop) / scale;
    overlayOffsetYRef.current = offsetY;
    if (overlayNodeRef.current) {
      overlayNodeRef.current.style.transform = `translate3d(0, ${offsetY}px, 0)`;
    }

    // When a dragged site's overlay hits the top ceiling of the list, anchor
    // hit-testing to the clamped overlay's center (the top-most visible row) so
    // pushing the pointer past the top edge never drops the top folder target
    // and shifts the root list below.
    const effectiveHitY =
      session.kind === 'site' &&
      listBounds &&
      listBounds.height > 0 &&
      rawOverlayTop < minOverlayTop
        ? Math.max(hitY, minOverlayTop + overlayHeightPx / 2)
        : hitY;

    const sourceSiteContainer =
      session.kind === 'site' ? findSiteContainer(session.id, cs) : undefined;
    const collapsedRootSourceId =
      session.kind === 'site' &&
      allowReorder &&
      session.dropTargetFolderId != null &&
      sourceSiteContainer === ROOT
        ? session.id
        : null;

    // Subtract only the shifts currently committed in the DOM so rapid consecutive
    // pointermove events never double-subtract an uncommitted translate3d.
    const rects = measureSceneRects(
      cs,
      committedRowShiftsRef.current,
      scale,
      session.scrollContainer,
      collapsedRootSourceId,
      session.heightCss * scale,
    );
    const lastRootId = cs[ROOT].at(-1);
    const lastRootBottom = lastRootId ? rects.sites.get(lastRootId)?.bottom : undefined;
    session.rootEnd = isPointerAtRootEnd(
      session.scrollContainer,
      rootZoneNodeRef.current,
      lastRootBottom,
      session.pointerX,
      effectiveHitY,
    );
    const canTargetFolder = (targetId: string) =>
      isFolderId(targetId, cs) &&
      targetId !== session.id &&
      !session.dragIds.includes(targetId) &&
      canMoveActiveToFolder(session, targetId, cs);
    const canTargetRoot = canMoveActiveToFolder(session, null, cs);

    if (session.kind === 'folder') {
      session.overSiteId = null;
      applyRowShifts(EMPTY_SHIFTS);
      const outcome = resolveFolderDragOutcome({
        dragId: session.id,
        pointerY: hitY,
        containers: cs,
        rects,
        reorderEnabled: allowReorder,
        canTargetFolder,
        canTargetRoot,
        pointerAtRootEnd: session.rootEnd,
      });
      if (outcome.kind === 'swap') {
        const sourceContainer = findEntryContainer(session.id, 'folder', cs);
        const list = sourceContainer ? cs[sourceContainer] : undefined;
        const destFolderId = sourceContainer === FOLDERS ? null : (sourceContainer ?? null);
        if (
          sourceContainer &&
          list &&
          (session.dragIds.length <= 1 ||
            canPlaceMultiInContainer(session.dragIds, destFolderId, session.preDragContainers))
        ) {
          const oldIdx = list.indexOf(session.id);
          const newIdx = list.indexOf(outcome.siblingId);
          if (oldIdx !== -1 && newIdx !== -1 && oldIdx !== newIdx) {
            commitWithFlip(session.id, () => {
              applyContainers({ ...cs, [sourceContainer]: moveListItem(list, oldIdx, newIdx) });
              syncDropTarget(session, null, false);
            });
            return;
          }
        }
        syncDropTarget(session, null, false);
      } else if (outcome.kind === 'move') {
        const next = moveFolderRelative(
          cs,
          session.id,
          outcome.container,
          outcome.siblingId,
          outcome.insertAfter,
        );
        if (!siteContainersMatch(next, cs)) {
          commitWithFlip(session.id, () => {
            applyContainers(next);
            syncDropTarget(session, null, false);
          });
          return;
        }
        syncDropTarget(session, null, false);
      } else if (outcome.kind === 'nest') {
        syncDropTarget(session, outcome.folderId, false);
      } else if (outcome.kind === 'root') {
        syncDropTarget(session, null, true);
      } else {
        syncDropTarget(session, null, false);
      }
      return;
    }

    const outcome = resolveSiteDragOutcome({
      dragId: session.id,
      pointerY: effectiveHitY,
      containers: cs,
      rects,
      reorderEnabled: allowReorder,
      canTargetFolder,
      canTargetRoot,
      pointerAtRootEnd: session.rootEnd,
    });

    const sourceContainer = sourceSiteContainer;
    const collapseChangesFor = (nextFolderId: string | null) =>
      allowReorder &&
      sourceContainer === ROOT &&
      Boolean(session.dropTargetFolderId) !== Boolean(nextFolderId);

    const commitSiteShifts = (
      nextShifts: ReadonlyMap<string, number>,
      nextFolderId: string | null = null,
      nextRoot = false,
      highlightRoot = nextRoot,
    ) => {
      const shiftsChanged = !shiftsEqual(rowShiftsRef.current, nextShifts);
      if (shiftsChanged || collapseChangesFor(nextFolderId)) {
        commitWithFlip(session.id, () => {
          applyRowShifts(nextShifts);
          syncDropTarget(session, nextFolderId, nextRoot, highlightRoot);
        });
      } else {
        syncDropTarget(session, nextFolderId, nextRoot, highlightRoot);
      }
    };

    // When hovering an external drop target (another folder or empty root) while
    // dragging a folder child in manual mode, keep trailing siblings shifted up so
    // no empty gap opens at the top of the source folder and rows don't slide back.
    const parkedFolderShifts = (): ReadonlyMap<string, number> => {
      if (!allowReorder || !sourceContainer || sourceContainer === ROOT) return EMPTY_SHIFTS;
      const siteList = (cs[sourceContainer] || []).filter((id) => !isFolderId(id, cs));
      const lastId = siteList.at(-1) ?? null;
      return computeRowShifts(siteList, session.id, lastId, session.heightCss);
    };

    if (outcome.kind === 'folder') {
      session.overSiteId = null;
      commitSiteShifts(parkedFolderShifts(), outcome.folderId, false);
      return;
    }

    if (outcome.kind === 'root') {
      session.overSiteId = null;
      const highlightRoot = canTargetRoot && (!allowReorder || cs[ROOT].length === 0);
      commitSiteShifts(parkedFolderShifts(), null, canTargetRoot, highlightRoot);
      return;
    }

    if (outcome.kind === 'root-end') {
      if (sourceContainer && sourceContainer !== ROOT) {
        if (
          session.dragIds.length > 1 &&
          !canPlaceMultiInContainer(session.dragIds, null, session.preDragContainers)
        ) {
          session.overSiteId = null;
          commitSiteShifts(EMPTY_SHIFTS);
          return;
        }
        session.overSiteId = null;
        commitWithFlip(session.id, () => {
          syncDropTarget(session, null, false);
          applyRowShifts(EMPTY_SHIFTS);
          applyContainers(moveSiteToContainerEnd(cs, session.id, ROOT));
        });
        return;
      }
      if (
        session.dragIds.length > 1 &&
        !canPlaceMultiInContainer(session.dragIds, null, session.preDragContainers)
      ) {
        session.overSiteId = null;
        commitSiteShifts(EMPTY_SHIFTS);
        return;
      }
      const nextLastRootId = cs[ROOT].at(-1) ?? null;
      session.overSiteId = nextLastRootId;
      commitSiteShifts(computeRowShifts(cs[ROOT], session.id, nextLastRootId, session.heightCss));
      return;
    }

    if (outcome.kind === 'site') {
      if (!sourceContainer) {
        syncDropTarget(session, null, false);
        return;
      }
      const destFolderId = outcome.container === ROOT ? null : outcome.container;
      if (
        session.dragIds.length > 1 &&
        !canPlaceMultiInContainer(session.dragIds, destFolderId, session.preDragContainers)
      ) {
        session.overSiteId = null;
        commitSiteShifts(EMPTY_SHIFTS);
        return;
      }
      if (sourceContainer !== outcome.container) {
        session.overSiteId = null;
        commitWithFlip(session.id, () => {
          syncDropTarget(session, null, false);
          applyRowShifts(EMPTY_SHIFTS);
          applyContainers(
            moveSiteRelative(
              cs,
              session.id,
              outcome.container,
              outcome.siteId,
              outcome.insertAfter,
            ),
          );
        });
        return;
      }
      session.overSiteId = outcome.siteId;
      const siteList = (cs[sourceContainer] || []).filter((id) => !isFolderId(id, cs));
      commitSiteShifts(computeRowShifts(siteList, session.id, outcome.siteId, session.heightCss));
      return;
    }

    session.overSiteId = null;
    commitSiteShifts(EMPTY_SHIFTS);
  };

  const suppressTrailingClick = () => {
    const block = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('click', block, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', block, true), 0);
  };

  const cancelDrag = () => {
    const session = sessionRef.current;
    teardownSessionHandles();
    if (!session) return;
    suppressTrailingClick();
    rowShiftsRef.current = EMPTY_SHIFTS;
    setActiveId(null);
    setActiveDragIds([]);
    setOverlayRect(null);
    setRowShifts(EMPTY_SHIFTS);
    setDropTargetFolderId(null);
    setDropTargetRoot(false);
    setDragContentHeight(null);
    applyContainers(session.preDragContainers);
    syncStaleEntries();
  };

  const finishActiveDrag = () => {
    const session = sessionRef.current;
    teardownSessionHandles();
    if (!session) return;
    suppressTrailingClick();

    const cs = containersRef.current;
    const allowReorder = propsRef.current.reorderEnabled;
    const {
      id: dragId,
      kind: activeKind,
      dragIds: multiIds,
      preDragContainers,
      collapsedStart,
      dropTargetFolderId: targetFolderId,
      dropTargetRoot: droppedOnRoot,
      rootEnd: dropAtRootEnd,
      overSiteId,
    } = session;

    const finishDrop = (next: SiteContainers, shouldCommit = true, expandFolderId?: string) => {
      flushSync(() => {
        if (expandFolderId) propsRef.current.onExpandFolder?.(expandFolderId);
        rowShiftsRef.current = EMPTY_SHIFTS;
        applyContainers(next);
        setActiveId(null);
        setActiveDragIds([]);
        setOverlayRect(null);
        setRowShifts(EMPTY_SHIFTS);
        setDropTargetFolderId(null);
        setDropTargetRoot(false);
        setDragContentHeight(null);
      });
      if (shouldCommit) void commitDrag(next);
      else syncStaleEntries();
    };

    const finishLeaderDrop = (leaderNext: SiteContainers) => {
      if (multiIds.length <= 1) {
        finishDrop(leaderNext);
        return;
      }
      if (collapsedStart && siteContainersMatch(leaderNext, collapsedStart)) {
        finishDrop(preDragContainers, false);
        return;
      }
      const destContainer = findEntryContainer(dragId, activeKind, leaderNext);
      const destFolderId =
        !destContainer || destContainer === ROOT || destContainer === FOLDERS
          ? null
          : destContainer;
      if (!canPlaceMultiInContainer(multiIds, destFolderId, preDragContainers)) {
        finishDrop(preDragContainers, false);
        return;
      }
      finishDrop(expandLeaderIntoMultiBlock(leaderNext, dragId, activeKind, multiIds));
    };

    const finishReparent = (destinationFolderId: string | null) => {
      flushSync(() => {
        if (destinationFolderId) propsRef.current.onExpandFolder?.(destinationFolderId);
        rowShiftsRef.current = EMPTY_SHIFTS;
        setActiveId(null);
        setActiveDragIds([]);
        setOverlayRect(null);
        setRowShifts(EMPTY_SHIFTS);
        setDropTargetFolderId(null);
        setDropTargetRoot(false);
        setDragContentHeight(null);
      });
      if (multiIds.length > 1) void reparentEntries(multiIds, destinationFolderId);
      else void reparentEntry(dragId, activeKind, destinationFolderId);
    };

    if (!allowReorder) {
      if (targetFolderId) {
        finishReparent(targetFolderId);
        return;
      }
      if (droppedOnRoot || dropAtRootEnd) {
        finishReparent(null);
        return;
      }
      finishDrop(preDragContainers, false);
      return;
    }

    if (targetFolderId) {
      if (multiIds.length > 1) {
        if (
          !canMoveEntriesToFolder(
            multiIds,
            targetFolderId,
            syncRef.current.localEntries,
            entriesByIdRef.current,
            preDragContainers,
          )
        ) {
          finishDrop(preDragContainers, false);
          return;
        }
        finishDrop(
          moveEntriesIntoFolder(preDragContainers, multiIds, targetFolderId),
          true,
          targetFolderId,
        );
        return;
      }
      if (
        activeKind === 'folder' &&
        !canReparentFolder(
          dragId,
          targetFolderId,
          syncRef.current.localEntries,
          entriesByIdRef.current,
        )
      ) {
        finishDrop(preDragContainers, false);
        return;
      }
      finishDrop(moveEntryIntoFolder(cs, dragId, activeKind, targetFolderId), true, targetFolderId);
      return;
    }

    if (activeKind !== 'folder' && dropAtRootEnd) {
      if (multiIds.length > 1 && !canPlaceMultiInContainer(multiIds, null, preDragContainers)) {
        finishDrop(preDragContainers, false);
        return;
      }
      finishLeaderDrop(moveSiteToContainerEnd(cs, dragId, ROOT));
      return;
    }

    if (droppedOnRoot) {
      if (multiIds.length > 1) {
        if (
          !canMoveEntriesToFolder(
            multiIds,
            null,
            syncRef.current.localEntries,
            entriesByIdRef.current,
            preDragContainers,
          )
        ) {
          finishDrop(preDragContainers, false);
          return;
        }
        finishDrop(moveEntriesIntoFolder(preDragContainers, multiIds, null));
        return;
      }
      if (
        activeKind === 'folder' &&
        !canReparentFolder(dragId, null, syncRef.current.localEntries, entriesByIdRef.current)
      ) {
        finishDrop(preDragContainers, false);
        return;
      }
      finishDrop(moveEntryIntoFolder(cs, dragId, activeKind, null));
      return;
    }

    if (activeKind === 'folder') {
      finishLeaderDrop(cs);
      return;
    }

    const containerKey = findEntryContainer(dragId, 'site', cs);
    const list = containerKey ? cs[containerKey] : undefined;
    if (!containerKey || !list) {
      finishLeaderDrop(cs);
      return;
    }
    const oldIdx = list.indexOf(dragId);
    const newIdx = overSiteId && !isFolderId(overSiteId, cs) ? list.indexOf(overSiteId) : -1;
    const next =
      oldIdx !== -1 && newIdx !== -1 && oldIdx !== newIdx
        ? { ...cs, [containerKey]: moveListItem(list, oldIdx, newIdx) }
        : cs;
    finishLeaderDrop(next);
  };

  const activatePendingDrag = (pending: PendingPointerDrag, clientX: number, clientY: number) => {
    pendingDragRef.current = null;
    propsRef.current.onDragActivate?.(pending.id);
    document.body.classList.add('site-drag-active');
    clearHoverExpandTimer();

    const initialContainers = containersRef.current;
    const visibleOrder = computeVisibleSiteOrder(
      initialContainers,
      propsRef.current.expandedFolderIds ?? new Set(),
    ).map((item) => item.id);
    const dragIds = resolveEffectiveDragIds(
      propsRef.current.selectedIds,
      pending.id,
      entriesByIdRef.current,
      visibleOrder,
    );
    // Capture the leader row's initial geometry BEFORE collapsing companions above it
    // so the floating overlay stays anchored under the cursor.
    const node = rowNodesRef.current.get(pending.id) ?? null;
    const measureNode = pending.kind === 'folder' ? (node?.firstElementChild ?? node) : node;
    const rect = measureNode?.getBoundingClientRect();
    const scale = getInterfaceScale();
    const widthCss = rect ? rect.width / scale : 0;
    const heightCss = rect ? rect.height / scale : 28;
    const startRectLeft = rect ? rect.left : 0;
    const startRectTop = rect ? rect.top : pending.startY - heightCss / 2;
    const scrollContainer = node?.closest<HTMLElement>('.site-manage-list') ?? null;
    const contentEl = scrollContainer?.querySelector<HTMLElement>('.site-manage-content') ?? null;

    let collapsedStart: SiteContainers | null = null;
    if (dragIds.length > 1 && propsRef.current.reorderEnabled) {
      collapsedStart = collapseCompanionDragEntries(initialContainers, pending.id, dragIds);
    }

    const session: ActiveDragSession = {
      id: pending.id,
      kind: pending.kind,
      pointerId: pending.pointerId,
      startY: pending.startY,
      startRectLeft,
      startRectTop,
      widthCss,
      heightCss,
      scrollContainer,
      pointerX: clientX,
      pointerY: clientY,
      collapseOffsetY: 0,
      postCollapseLeaderCenter: startRectTop + (heightCss * scale) / 2,
      rootEnd: false,
      autoScrollFrame: null,
      dragIds,
      preDragContainers: initialContainers,
      collapsedStart,
      dropTargetFolderId: null,
      dropTargetRoot: false,
      overSiteId: null,
    };
    sessionRef.current = session;
    overlayOffsetYRef.current = 0;
    // Commit activeId (hiding dragged folder's children), initial overlay geometry,
    // and any multi-drag companion collapse synchronously before evaluatePointer measures live rects.
    flushSync(() => {
      if (collapsedStart) applyContainers(collapsedStart);
      setActiveDragIds(dragIds);
      setActiveId(pending.id);
      setOverlayRect({
        left: startRectLeft / scale,
        top: startRectTop / scale,
        width: widthCss,
        height: heightCss,
      });
      setDropTargetFolderId(null);
      setDropTargetRoot(false);
      setDragContentHeight(contentEl?.offsetHeight ?? scrollContainer?.scrollHeight ?? null);
    });

    // When multi-drag companions above the leader collapse out of the list,
    // scroll up if headroom exists and anchor hit-testing by any remaining
    // upward shift so rows below never jump past the leader on frame 1.
    if (collapsedStart) {
      const postNode = rowNodesRef.current.get(pending.id) ?? null;
      const postMeasure =
        pending.kind === 'folder' ? (postNode?.firstElementChild ?? postNode) : postNode;
      const postRect = postMeasure?.getBoundingClientRect();
      if (postRect && postRect.height > 0) {
        let collapsedAbovePx = startRectTop - postRect.top;
        if (collapsedAbovePx > 0.5 && scrollContainer && scrollContainer.scrollTop > 0) {
          const scrollDelta = Math.min(scrollContainer.scrollTop, collapsedAbovePx / scale);
          scrollContainer.scrollTop -= scrollDelta;
          const afterScrollRect = postMeasure?.getBoundingClientRect();
          if (afterScrollRect && afterScrollRect.height > 0) {
            collapsedAbovePx = startRectTop - afterScrollRect.top;
            session.postCollapseLeaderCenter = afterScrollRect.top + afterScrollRect.height / 2;
          }
        } else {
          session.postCollapseLeaderCenter = postRect.top + postRect.height / 2;
        }
        if (collapsedAbovePx > 0.5) {
          session.collapseOffsetY = collapsedAbovePx;
        }
      }
    }

    let autoScrolling = false;
    if (scrollContainer && typeof scrollContainer.addEventListener === 'function') {
      const onListScroll = () => {
        if (autoScrolling || sessionRef.current !== session) return;
        evaluatePointer(session);
      };
      scrollContainer.addEventListener('scroll', onListScroll, { passive: true });
      session.detachScroll = () => scrollContainer.removeEventListener('scroll', onListScroll);
    }

    const tickAutoScroll = () => {
      const current = sessionRef.current;
      if (current !== session || !current.scrollContainer) {
        session.autoScrollFrame = null;
        return;
      }
      const container = current.scrollContainer;
      const bounds = container.getBoundingClientRect();
      const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const edgeSize = Math.min(AUTO_SCROLL_EDGE_PX, bounds.height / 4);
      const insideX = current.pointerX >= bounds.left && current.pointerX <= bounds.right;
      let speed = 0;
      if (edgeSize > 0 && maxScrollTop > 0 && insideX) {
        if (current.pointerY < bounds.top + edgeSize) {
          speed = -12 * (1 - Math.max(0, current.pointerY - bounds.top) / edgeSize);
        } else if (current.pointerY > bounds.bottom - edgeSize) {
          speed = 12 * (1 - Math.max(0, bounds.bottom - current.pointerY) / edgeSize);
        }
      }
      if (speed !== 0) {
        const nextScroll = Math.max(0, Math.min(maxScrollTop, container.scrollTop + speed));
        if (nextScroll !== container.scrollTop) {
          autoScrolling = true;
          container.scrollTop = nextScroll;
          autoScrolling = false;
          evaluatePointer(current);
        }
      }
      current.autoScrollFrame = requestAnimationFrame(tickAutoScroll);
    };
    session.autoScrollFrame = requestAnimationFrame(tickAutoScroll);

    evaluatePointer(session);
  };

  const handleRowPointerDown = (
    event: ReactPointerEvent<HTMLElement>,
    id: string,
    kind: 'folder' | 'site',
  ) => {
    if (event.button !== 0 || sessionRef.current != null) return;
    if (event.target instanceof Element && event.target.closest('button, input')) return;

    teardownSessionHandles();
    pendingDragRef.current = {
      id,
      kind,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      // Recover if a real mouse button was released outside the window without firing pointerup.
      if (moveEvent.pointerType === 'mouse' && (moveEvent.buttons & 1) === 0) {
        if (sessionRef.current) finishActiveDrag();
        else if (pendingDragRef.current) teardownSessionHandles();
        return;
      }
      const pending = pendingDragRef.current;
      if (pending) {
        if (moveEvent.pointerId !== pending.pointerId) return;
        const dist = Math.hypot(
          moveEvent.clientX - pending.startX,
          moveEvent.clientY - pending.startY,
        );
        if (dist < DRAG_ACTIVATION_PX) return;
        activatePendingDrag(pending, moveEvent.clientX, moveEvent.clientY);
        return;
      }
      const session = sessionRef.current;
      if (!session || moveEvent.pointerId !== session.pointerId) return;
      session.pointerX = moveEvent.clientX;
      session.pointerY = moveEvent.clientY;
      evaluatePointer(session);
    };

    const onPointerUp = (upEvent: PointerEvent) => {
      const pending = pendingDragRef.current;
      if (pending) {
        if (upEvent.pointerId === pending.pointerId) teardownSessionHandles();
        return;
      }
      const session = sessionRef.current;
      if (!session || upEvent.pointerId !== session.pointerId) return;
      session.pointerX = upEvent.clientX;
      session.pointerY = upEvent.clientY;
      finishActiveDrag();
    };

    const onPointerCancel = (cancelEvent: PointerEvent) => {
      const pending = pendingDragRef.current;
      if (pending) {
        if (cancelEvent.pointerId === pending.pointerId) teardownSessionHandles();
        return;
      }
      const session = sessionRef.current;
      if (!session || cancelEvent.pointerId !== session.pointerId) return;
      cancelDrag();
    };

    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== 'Escape') return;
      if (sessionRef.current) {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        cancelDrag();
      } else if (pendingDragRef.current) {
        teardownSessionHandles();
      }
    };

    const onWindowBlur = () => {
      if (sessionRef.current) cancelDrag();
      else if (pendingDragRef.current) teardownSessionHandles();
    };

    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerCancel, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onWindowBlur);
    detachListenersRef.current = () => {
      window.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerCancel, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onWindowBlur);
    };
  };

  const moveEntryBy = async (id: string, kind: string | undefined, delta: number) => {
    if (!propsRef.current.reorderEnabled) return;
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
    const next = { ...cs, [containerKey]: moveListItem(list, oldIndex, newIndex) };
    applyContainers(next);
    await commitDrag(next);
  };

  const activeEntry = activeId ? entriesById.get(activeId) : null;
  const activeSourceContainer = activeId ? findSiteContainer(activeId, activeContainers) : null;
  // Only collapse a root source slot when hovering a folder above it; collapsing
  // a folder child while hovering RootDropZone below shifts the drop zone upward
  // under the stationary pointer and triggers oscillation.
  const canCollapseSource = reorderEnabled && activeSourceContainer === ROOT;

  return {
    activeDragIds,
    activeEntry,
    activeId,
    overlayRect,
    canCollapseSource,
    containers: activeContainers,
    dragContentHeight,
    dropTargetFolderId,
    dropTargetRoot,
    entriesById,
    rowShifts,
    handleRowPointerDown,
    handleDragCancel: cancelDrag,
    localEntries: activeLocalEntries,
    moveEntryBy,
    reparentEntries,
    reparentEntry,
    registerRowNode,
    registerRootZoneNode,
    registerOverlayNode,
    setLocalEntries,
  };
}
