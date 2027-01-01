import ContextMenu from '../../components/ContextMenu.tsx';
import { updateSpeedSample } from './transferSpeed.ts';
import { measureTransferDataWidth } from './transferAutoWidth.ts';
import { reportRejection } from '../../shared/asyncFailure.ts';
import { transferRoutePlaces, transferDisplayName } from './transferPresentation.ts';
import { LiveTransferItemRow as TransferItemRow } from './components/TransferItemRow.tsx';
import TransferOverallProgress from './components/TransferOverallProgress.tsx';
import { STATUS_TAG_KEYS } from './transferPresentation.ts';
import {
  sanitizeColumnOrder,
  COLUMN_LABEL_KEY,
  COLUMN_CLASS,
  COLUMN_DEFAULT_WIDTHS,
  COLUMN_MIN_WIDTHS,
  LABEL_DRIVEN_MIN_WIDTH_KEYS,
} from './transferColumns.ts';
import type { TransferColumnKey, ResizableColumnKey, ColumnWidths } from './transferColumns.ts';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { CSSProperties, MouseEvent, ReactNode, UIEvent } from 'react';
import { useTranslation } from 'react-i18next';
import Icon from '../../components/Icon.tsx';
import { useTruncated } from '../../hooks/useTruncated.ts';
import { useColumnDragReorder } from '../../hooks/useColumnDragReorder.ts';
import { useColumnResize } from '../../hooks/useColumnResize.ts';
import { getInterfaceScale } from '../../platform/interfaceScale.ts';
import { animateRowCollapse, cancelElementAnimation } from '../../shared/motion.ts';
import { prefersReducedMotion } from '../../shared/reducedMotion.ts';
import {
  getTransferRow,
  transferForAttempt,
  getTransferIds,
  getTransferRevision,
  getTransferStructureRevision,
  getProgressTransferIds,
  getTransferSummarySnapshot,
  rememberedConnectionLabel,
  subscribeTransfers,
  subscribeTransferStructure,
} from './transferStore.ts';
import type { SpeedSamples } from './transferSpeed.ts';
import {
  TRANSFER_HEADER_HEIGHT,
  TRANSFER_HEADER_HEIGHT_NARROW,
} from '../../shared/layoutMetrics.ts';
import {
  TRANSFER_OVERALL_PROGRESS_DETAILS,
  toggleTransferOverallProgressDetail,
} from '../../shared/settingsDefaults.ts';
import type { TransferOverallProgressDetail } from '../../shared/settingsDefaults.ts';

const OVERALL_PROGRESS_DETAIL_LABEL_KEY: Record<TransferOverallProgressDetail, string> = {
  count: 'settings.transferOverallProgressDetailCount',
  bytes: 'settings.transferOverallProgressDetailBytes',
  speed: 'settings.transferOverallProgressDetailSpeed',
  remaining: 'settings.transferOverallProgressDetailRemaining',
};

interface TransferQueueProps {
  onRetry: (id: string) => void;
  onRetryAll?: (() => void) | undefined;
  onPause: (id: string) => void;
  onPauseAll?: (() => void) | undefined;
  onResumeAll?: (() => void) | undefined;
  onStop: (id: string) => void;
  onStopAll?: (() => void) | undefined;
  onRemove?: ((id: string) => void) | undefined;
  onClearCompleted: () => void;
  onClearFailed?: (() => void) | undefined;
  onClearAll?: (() => void) | undefined;
  /** Open connections' names. Closed ones come from `rememberConnectionLabels`. */
  connectionLabels?: ReadonlyMap<string, string> | undefined;
  height?: number | undefined;
  narrow?: boolean | undefined;
  widthRatio?: number | undefined;
  columnWidths?: ColumnWidths | undefined;
  onColumnWidthsChange?: ((widths: ColumnWidths) => void) | undefined;
  columnOrder?: string[] | undefined;
  hiddenColumns?: string[] | undefined;
  onHiddenColumnsChange?: ((columns: string[]) => void) | undefined;
  onColumnOrderChange?: ((order: string[]) => void) | undefined;
  showOverallProgress?: boolean | undefined;
  overallProgressDetails?: readonly TransferOverallProgressDetail[] | undefined;
  compactRows?: boolean | undefined;
  onShowOverallProgressChange?: ((show: boolean) => void) | undefined;
  onOverallProgressDetailsChange?: ((details: TransferOverallProgressDetail[]) => void) | undefined;
  onCompactRowsChange?: ((compact: boolean) => void) | undefined;
  /** Incrementing token requesting that the list scroll to and focus the first failed row. */
  revealFailedToken?: number | undefined;
  /** Called once a revealFailedToken request has been handled so remounts do not replay it. */
  onFailedRevealed?: (() => void) | undefined;
}

interface TransferSpeedTracker {
  getSpeed: (id: string) => number | null;
  subscribe: (id: string, listener: () => void) => () => void;
  subscribeAny: (listener: () => void) => () => void;
  sampleAll: () => boolean;
  snapshot: () => Map<string, number | null>;
}

function createSpeedTracker(): TransferSpeedTracker {
  const samples: SpeedSamples = {};
  const listeners = new Map<string, Set<() => void>>();
  const anyListeners = new Set<() => void>();

  const notify = (id: string) => {
    listeners.get(id)?.forEach((listener) => listener());
  };

  return {
    getSpeed: (id) => samples[id]?.speed ?? null,
    subscribe: (id, listener) => {
      let group = listeners.get(id);
      if (!group) listeners.set(id, (group = new Set()));
      group.add(listener);
      return () => {
        group.delete(listener);
        if (!group.size) listeners.delete(id);
      };
    },
    subscribeAny: (listener) => {
      anyListeners.add(listener);
      return () => {
        anyListeners.delete(listener);
      };
    },
    sampleAll: () => {
      let changed = false;
      for (const id of Object.keys(samples)) {
        if (getTransferRow(id)?.status !== 'progress') {
          delete samples[id];
          notify(id);
          changed = true;
        }
      }
      for (const id of getProgressTransferIds()) {
        const row = getTransferRow(id);
        if (!row) continue;
        const previousSpeed = samples[id]?.speed ?? null;
        const nextSpeed = updateSpeedSample(samples, row.id, row.bytes, row.status);
        if (nextSpeed !== previousSpeed) {
          notify(id);
          changed = true;
        }
      }
      if (changed) anyListeners.forEach((listener) => listener());
      return changed;
    },
    snapshot: () => new Map(Object.entries(samples).map(([id, sample]) => [id, sample.speed])),
  };
}

// The canvas is kept, not its context: getContext returns the same 2D context
// on every call, and a context held here would outlive whatever produced it.
let transferMeasureCanvas: HTMLCanvasElement | null = null;
function measureLabelWidth(text: string, font: string, letterSpacing: string): number {
  transferMeasureCanvas ??= document.createElement('canvas');
  const context = transferMeasureCanvas.getContext('2d');
  if (!context) return 0;
  context.font = font;
  if ('letterSpacing' in context) context.letterSpacing = letterSpacing || '0px';
  // The header renders its label through `text-transform: uppercase`
  // (transfers.css); canvas measurement doesn't apply CSS, so match it by
  // hand or the measured width would undershoot an all-caps render.
  return context.measureText(text.toUpperCase()).width;
}

/** The "Status" column's minimum must fit whichever status pill is widest,
 * not just its own header label — the Russian "Paused"/"DOWNLOAD"-style pills
 * routinely outrun a short "Status" heading. Reads the pill's real font and
 * padding off a currently-rendered `.status-tag` when one exists (so narrow
 * mode's smaller font/padding is picked up automatically); falls back to
 * the base (non-narrow) CSS values from transfers.css when the queue is
 * empty and no sample element exists yet. */
function measureStatusColumnMinWidth(t: (key: string) => string, scale: number): number {
  const sample = document.querySelector<HTMLElement>('.transfer-item .status-tag');
  const sampleCs = sample && getComputedStyle(sample);
  const font = sampleCs?.font || '700 10px sans-serif';
  const letterSpacing = sampleCs?.letterSpacing || '0.05em';
  const paddingX = sampleCs
    ? parseFloat(sampleCs.paddingLeft) + parseFloat(sampleCs.paddingRight)
    : 0;

  let maxTextWidth = 0;
  for (const key of STATUS_TAG_KEYS) {
    const width = measureLabelWidth(t(key), font, letterSpacing);
    if (width > maxTextWidth) maxTextWidth = width;
  }
  return Math.ceil((maxTextWidth + paddingX) / scale);
}

interface HeaderCellProps {
  label: ReactNode;
  active: boolean;
  descending: boolean;
  onSort: () => void;
  className: string;
  columnKey: TransferColumnKey;
  reorderable: boolean;
  dragging: boolean;
  registerRef?: ((element: HTMLElement | null) => void) | undefined;
  onDragMouseDown?: ((event: MouseEvent<HTMLElement>) => void) | undefined;
  onResizeStart?: ((event: MouseEvent<HTMLSpanElement>) => void) | undefined;
  onResizeFit?: ((event: MouseEvent<HTMLSpanElement>) => void) | undefined;
}

function HeaderCell({
  label,
  active,
  descending,
  onSort,
  className,
  columnKey,
  reorderable,
  dragging,
  registerRef,
  onDragMouseDown,
  onResizeStart,
  onResizeFit,
}: HeaderCellProps) {
  const [truncatedRef, truncated] = useTruncated<HTMLDivElement>([label]);
  return (
    <div
      ref={(element) => {
        truncatedRef.current = element;
        registerRef?.(element);
      }}
      data-column-key={columnKey}
      data-reorderable={reorderable ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
      className={`${className} transfer-resizable-header${truncated ? ' truncated' : ''}`}
      role="button"
      tabIndex={0}
      aria-pressed={active}
      onClick={onSort}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSort();
        }
      }}
      onMouseDown={onDragMouseDown}
    >
      {label}
      {active && (
        <span className={`sort-indicator ${descending ? 'desc' : ''}`}>
          <Icon name="chevronUp" size={10} />
        </span>
      )}
      {onResizeStart && (
        <span
          className="col-resize-handle"
          onMouseDown={onResizeStart}
          onDoubleClick={onResizeFit}
          onClick={(event) => event.stopPropagation()}
        />
      )}
    </div>
  );
}

function TransferQueue({
  onRetry,
  onRetryAll,
  onPause,
  onPauseAll,
  onResumeAll,
  onStop,
  onStopAll,
  onRemove,
  onClearCompleted,
  onClearFailed,
  onClearAll,
  connectionLabels,
  height,
  narrow,
  widthRatio,
  columnWidths = {},
  onColumnWidthsChange,
  columnOrder,
  onColumnOrderChange,
  hiddenColumns,
  onHiddenColumnsChange,
  showOverallProgress: controlledShowOverall,
  overallProgressDetails: controlledOverallDetails,
  compactRows: controlledCompactRows,
  onShowOverallProgressChange,
  onOverallProgressDetailsChange,
  onCompactRowsChange,
  revealFailedToken,
  onFailedRevealed,
}: TransferQueueProps) {
  const { t } = useTranslation();
  const [speedTick, tickStalledSpeeds] = useReducer((n: number) => n + 1, 0);
  const [sort, setSort] = useState<{ key: ResizableColumnKey | 'queue'; dir: 'asc' | 'desc' }>({
    key: 'queue',
    dir: 'asc',
  });
  const dynamicSort = ['size', 'transferred', 'progress', 'speed', 'remaining'].includes(sort.key);
  // Static sorts (queue, file, route, status) only change order on structural updates;
  // individual visible rows still update at 60fps via LiveTransferItemRow.
  const sortRevision = useSyncExternalStore(
    dynamicSort ? subscribeTransfers : subscribeTransferStructure,
    dynamicSort ? getTransferRevision : getTransferStructureRevision,
  );
  const [localHidden, setLocalHidden] = useState<string[]>([]);
  const hidden = hiddenColumns ?? localHidden;
  const [localShowOverall, setLocalShowOverall] = useState(true);
  const showOverall = controlledShowOverall ?? localShowOverall;
  const [localOverallDetails, setLocalOverallDetails] = useState<TransferOverallProgressDetail[]>(
    [],
  );
  const overallDetails = controlledOverallDetails ?? localOverallDetails;
  const [localCompactRows, setLocalCompactRows] = useState(false);
  const compactRows = controlledCompactRows ?? localCompactRows;
  const [columnMenu, setColumnMenu] = useState<{ x: number; y: number } | null>(null);
  const [headerMenu, setHeaderMenu] = useState<{ x: number; y: number; aboveY: number } | null>(
    null,
  );
  const [clearMenu, setClearMenu] = useState<{ x: number; y: number; aboveY: number } | null>(null);
  const hasProgress = getProgressTransferIds().size > 0;
  const summary = getTransferSummarySnapshot();
  const hasCompleted = summary.hasCompletedTransfers;
  const hasFailed = summary.hasFailedTransfers;
  const retryableCount = summary.retryableTransfersCount;
  if (clearMenu !== null && (!hasFailed || !onClearFailed)) {
    setClearMenu(null);
  }
  const clearMenuOpen = clearMenu !== null && hasFailed && !!onClearFailed;
  const [speedTracker] = useState(createSpeedTracker);
  const sortKeyRef = useRef(sort.key);
  useLayoutEffect(() => {
    sortKeyRef.current = sort.key;
  }, [sort.key]);
  useLayoutEffect(() => {
    speedTracker.sampleAll();
    return subscribeTransfers(() => {
      speedTracker.sampleAll();
    });
  }, [speedTracker]);
  useEffect(() => {
    if (!hasProgress) return;
    const timer = window.setInterval(() => {
      if (speedTracker.sampleAll() && ['speed', 'remaining'].includes(sortKeyRef.current)) {
        tickStalledSpeeds();
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasProgress, speedTracker]);
  const connectionLabel = useCallback(
    (connectionId: string): string =>
      connectionLabels?.get(connectionId) ?? rememberedConnectionLabel(connectionId) ?? '?',
    [connectionLabels],
  );
  const collator = useMemo(
    () => new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }),
    [],
  );
  const sortSpeedTick = ['speed', 'remaining'].includes(sort.key) ? speedTick : 0;
  const items = useMemo(() => {
    const rows = getTransferIds().map((id) => getTransferRow(id)!);
    const statusPriority = {
      progress: 0,
      cancelling: 1,
      queued: 2,
      paused: 3,
      error: 4,
      stopped: 5,
      done: 6,
    };
    const value = (item: (typeof rows)[number]): string | number | null => {
      const speed = speedTracker.getSpeed(item.id);
      switch (sort.key) {
        case 'file':
          return transferDisplayName(item);
        case 'route':
          return transferRoutePlaces(item, connectionLabel, t).join(' → ');
        case 'size':
          return item.total && item.total > 0 ? item.total : item.bytes;
        case 'transferred':
          return item.bytes;
        case 'progress':
          return item.total && item.total > 0 ? Math.min(1, item.bytes / item.total) : null;
        case 'speed':
          return speed;
        case 'remaining':
          return item.total && speed && speed > 0
            ? Math.max(0, item.total - item.bytes) / speed
            : null;
        case 'status':
          return statusPriority[item.status];
        case 'queue':
          // Pausing, resuming or stopping a running row must not move it.
          return item.status === 'paused' || item.status === 'cancelling'
            ? statusPriority.progress
            : statusPriority[item.status];
      }
    };
    const sortValues = new Map(rows.map((item) => [item.id, value(item)]));
    rows.sort((a, b) => {
      const av = sortValues.get(a.id) ?? null,
        bv = sortValues.get(b.id) ?? null;
      if (av === null && bv !== null) return 1;
      if (bv === null && av !== null) return -1;
      const comparison =
        typeof av === 'string' && typeof bv === 'string'
          ? collator.compare(av, bv)
          : ((av as number | null) ?? 0) - ((bv as number | null) ?? 0);
      return (
        comparison * (sort.dir === 'asc' ? 1 : -1) ||
        (sort.key === 'queue' ? b.startedAt - a.startedAt : a.startedAt - b.startedAt) ||
        a.id.localeCompare(b.id)
      );
    });
    return rows;
    // Speeds change on published progress or the stall timer; static ordering ignores both.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sortRevision, sortSpeedTick, sort, connectionLabel, t, collator, speedTracker]);
  const colHeaderRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const removingIdsRef = useRef<Set<string>>(new Set());
  const [removingRows, setRemovingRows] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [scrollTop, setScrollTop] = useState(0);

  useLayoutEffect(() => {
    if (items.some((item) => !removingIdsRef.current.has(item.id))) {
      cancelElementAnimation(colHeaderRef.current);
    }
  }, [items]);

  useEffect(
    () => () => {
      cancelElementAnimation(colHeaderRef.current);
    },
    [],
  );
  const [viewportHeight, setViewportHeight] = useState(height ?? 300);
  const rowHeight = compactRows ? (narrow ? 22 : 24) : narrow ? 32 : 38;
  const [focusRequest, setFocusRequest] = useState<{
    index: number;
    token: number;
    highlight?: boolean;
  } | null>(null);
  const lastFocusedTokenRef = useRef(0);
  const revealCleanupRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const measure = () => {
      if (list.clientHeight) setViewportHeight(list.clientHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, [height, narrow]);
  const virtual = items.length > 200;
  const start = virtual
    ? Math.max(0, Math.min(Math.floor(scrollTop / rowHeight) - 5, items.length - 1))
    : 0;
  const end = virtual
    ? Math.min(items.length, start + Math.ceil(viewportHeight / rowHeight) + 10)
    : items.length;
  useLayoutEffect(() => {
    if (focusRequest === null || lastFocusedTokenRef.current === focusRequest.token) return;
    const row = listRef.current?.querySelector<HTMLElement>(
      `[data-transfer-index="${focusRequest.index}"]`,
    );
    if (!row) return;
    lastFocusedTokenRef.current = focusRequest.token;
    row.focus({ preventScroll: true });
    if (!virtual && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' });
    }
    if (focusRequest.highlight) {
      revealCleanupRef.current?.();
      row.classList.remove('is-reveal-highlight');
      void row.offsetWidth;
      row.classList.add('is-reveal-highlight');
      const onEnd = (event: AnimationEvent) => {
        if (event.target !== row) return;
        row.classList.remove('is-reveal-highlight');
        row.removeEventListener('animationend', onEnd);
        revealCleanupRef.current = null;
      };
      row.addEventListener('animationend', onEnd);
      revealCleanupRef.current = () => {
        row.classList.remove('is-reveal-highlight');
        row.removeEventListener('animationend', onEnd);
      };
    }
  }, [focusRequest, virtual]);
  useEffect(() => () => revealCleanupRef.current?.(), []);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || !virtual) return;
    const maxScroll = Math.max(0, items.length * rowHeight - viewportHeight);
    if (list.scrollTop > maxScroll) {
      list.scrollTop = maxScroll;
    }
    setScrollTop((previous) => (previous === list.scrollTop ? previous : list.scrollTop));
  }, [items.length, rowHeight, viewportHeight, virtual]);
  const columnOrderFull = useMemo(() => sanitizeColumnOrder(columnOrder), [columnOrder]);
  const visibleReorderableKeys = useMemo(
    () =>
      columnOrderFull.filter(
        (key) => !hidden.includes(key) && (!narrow || (key !== 'speed' && key !== 'remaining')),
      ),
    [columnOrderFull, narrow, hidden],
  );
  const visibleColumnKeys: TransferColumnKey[] = [
    'direction',
    ...visibleReorderableKeys,
    'actions',
  ];
  const [defaultWidths, setDefaultWidths] = useState<ColumnWidths>({});
  const [draftWidths, setDraftWidths] = useState<ColumnWidths | null>(null);
  const effectiveColumnWidths = draftWidths ?? columnWidths;
  const widthOf = (key: TransferColumnKey): number =>
    (key === 'direction'
      ? COLUMN_DEFAULT_WIDTHS.direction
      : effectiveColumnWidths[key] || defaultWidths[key]) || COLUMN_DEFAULT_WIDTHS[key];
  const labelsKey = visibleReorderableKeys.map((key) => t(COLUMN_LABEL_KEY[key])).join('|');
  const statusLabelsKey = STATUS_TAG_KEYS.map((key) => t(key)).join('|');
  const hasRows = items.length > 0;
  const scale = getInterfaceScale();
  useLayoutEffect(() => {
    const next: ColumnWidths = {};
    for (const key of visibleReorderableKeys) {
      const header = colHeaderRef.current?.querySelector<HTMLElement>(`[data-column-key="${key}"]`);
      if (!header) continue;
      const cs = getComputedStyle(header);
      // Reserve the sort arrow and both paddings, even before a sort is selected.
      const padding =
        (parseFloat(cs.paddingInlineStart) || 0) + (parseFloat(cs.paddingInlineEnd) || 0);
      const labelWidth = measureLabelWidth(t(COLUMN_LABEL_KEY[key]), cs.font, cs.letterSpacing);
      next[key] = Math.max(
        COLUMN_DEFAULT_WIDTHS[key],
        Math.ceil((labelWidth + padding) / scale) + 13,
      );
      if (key === 'status') next[key] = Math.max(next[key], measureStatusColumnMinWidth(t, scale));
    }
    setDefaultWidths((previous) =>
      JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
    );
    // These keys encode the visible labels and status pills; progress ticks must not measure layout.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [labelsKey, statusLabelsKey, narrow, hasRows, scale, height]);
  const flexibleFile = visibleReorderableKeys.includes('file') && !effectiveColumnWidths.file;
  const lastReorderableKey = visibleReorderableKeys[visibleReorderableKeys.length - 1];
  const flexibleKey = flexibleFile ? 'file' : lastReorderableKey;
  // Matches the trailing Pause/Stop header group (1px seam + 56px cells + 12px inset = 69px)
  // so the vertical actions divider and row icons align directly under the header controls.
  const actionsTrackWidth = widthOf('actions') + 13;
  const columnGap = narrow ? 6 : 10;
  const leadingTracks = [
    `${widthOf('direction')}px`,
    ...visibleReorderableKeys.map((key) =>
      key === flexibleKey ? `minmax(${widthOf(key)}px, 1fr)` : `${widthOf(key)}px`,
    ),
  ];
  const gridTemplateColumns = [...leadingTracks, `${actionsTrackWidth}px`].join(' ');
  const trackCount = leadingTracks.length + 1;
  // Uniform minimum width across every row so long filenames cannot stretch
  // `minmax(w, 1fr)` differently per row and misalign columns.
  const minRowWidth =
    12 +
    widthOf('direction') +
    visibleReorderableKeys.reduce((sum, key) => sum + widthOf(key), 0) +
    actionsTrackWidth +
    (trackCount - 1) * columnGap;

  const { draggedColumn, registerHeaderRef, getDragHandleProps, suppressClickRef, refreshRects } =
    useColumnDragReorder({
      order: columnOrderFull,
      onReorder: onColumnOrderChange,
    });
  const { startColumnResize: startResize } = useColumnResize();
  const fitGeneration = useRef(0);
  useEffect(() => {
    const generation = fitGeneration;
    generation.current++;
    return () => {
      generation.current++;
    };
  }, [narrow, compactRows, t]);

  const columnWidthsKey = visibleColumnKeys.map((key) => widthOf(key)).join(',');
  useLayoutEffect(() => {
    refreshRects();
    // As in useFileColumns: `refreshRects` is rebuilt every render, so it cannot
    // be a dependency without re-measuring every render. `columnWidthsKey` is
    // the serialized width set, which is what actually invalidates the rects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columnWidthsKey, minRowWidth]);

  const autoWidenRef = useRef<{
    key: ResizableColumnKey;
    originalWidth: number | undefined;
    widenedWidth: number;
  } | null>(null);
  useLayoutEffect(() => {
    if (!onColumnWidthsChange) return;
    const indicatorKey = sort.key === 'queue' ? null : sort.key;
    const nextWidths = { ...columnWidths };
    let changed = false;
    const record = autoWidenRef.current;
    if (record && record.key !== indicatorKey) {
      // Restore only our own adjustment, never a subsequent manual resize.
      if (columnWidths[record.key] === record.widenedWidth) {
        if (record.originalWidth === undefined) delete nextWidths[record.key];
        else nextWidths[record.key] = record.originalWidth;
        changed = true;
      }
      autoWidenRef.current = null;
    }
    if (indicatorKey) {
      const header = colHeaderRef.current?.querySelector<HTMLElement>(
        `[data-column-key="${indicatorKey}"]`,
      );
      if (header) {
        const cs = getComputedStyle(header);
        const padding =
          (parseFloat(cs.paddingInlineStart) || 0) + (parseFloat(cs.paddingInlineEnd) || 0);
        const labelWidth = measureLabelWidth(
          t(COLUMN_LABEL_KEY[indicatorKey]),
          cs.font,
          cs.letterSpacing,
        );
        const needed = Math.ceil((labelWidth + padding) / scale) + 13;
        const current = widthOf(indicatorKey);
        if (needed > current) {
          autoWidenRef.current = {
            key: indicatorKey,
            originalWidth:
              record?.key === indicatorKey && columnWidths[indicatorKey] === record.widenedWidth
                ? record.originalWidth
                : columnWidths[indicatorKey],
            widenedWidth: needed,
          };
          nextWidths[indicatorKey] = needed;
          changed = true;
        }
      }
    }
    if (changed) onColumnWidthsChange(nextWidths);
    // Match file panels: react to the indicator, not to the widths this effect writes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sort.key, sort.dir, labelsKey, scale]);

  const renderedHeaderWidth = (key: ResizableColumnKey): number => {
    const header = colHeaderRef.current?.querySelector<HTMLElement>(`[data-column-key="${key}"]`);
    return (header?.getBoundingClientRect().width ?? 0) / getInterfaceScale();
  };

  const widthsForManualResize = (): ColumnWidths => {
    if (!flexibleFile) return columnWidths;
    const renderedWidth = renderedHeaderWidth('file');
    // Freeze the flexible track before changing another column, otherwise
    // File absorbs its width delta and the divider appears to stand still.
    return { ...columnWidths, file: renderedWidth || widthOf('file') };
  };

  const startColumnResize = (key: ResizableColumnKey) => (event: MouseEvent<HTMLSpanElement>) => {
    fitGeneration.current++;
    if (!onColumnWidthsChange) return;
    const resizeWidths = widthsForManualResize();
    let minWidth = COLUMN_MIN_WIDTHS[key];
    if (LABEL_DRIVEN_MIN_WIDTH_KEYS.has(key)) {
      const headerEl = event.currentTarget.parentElement;
      if (headerEl) {
        const scale = getInterfaceScale();
        const cs = getComputedStyle(headerEl);
        const label = t(COLUMN_LABEL_KEY[key]);
        const textWidth = measureLabelWidth(label, cs.font, cs.letterSpacing);
        // Reserve 13px for the sort arrow plus 8px end padding —
        // the same reserved-gap accounting the file browser's column headers use.
        // The floor only guards a canvas-measurement failure (e.g. a headless
        // test environment without 2d context support), not real labels.
        minWidth = Math.max(24, Math.ceil(textWidth / scale) + 21);
        if (key === 'status') minWidth = Math.max(minWidth, measureStatusColumnMinWidth(t, scale));
      }
    }
    // The trailing column bridges the column gap into the actions divider via
    // negative margin-inline-end; subtract that gap when seeding a drag on it.
    const stretchedLastWidth =
      key === lastReorderableKey && !flexibleFile
        ? Math.max(widthOf(key), renderedHeaderWidth(key) - columnGap)
        : 0;
    let latestWidths: ColumnWidths | null = null;
    startResize({
      startWidth: stretchedLastWidth || resizeWidths[key] || widthOf(key),
      minWidth,
      onResize: (nextWidth) => {
        latestWidths = { ...resizeWidths, [key]: nextWidth };
        setDraftWidths(latestWidths);
      },
      onResizeEnd: () => {
        setDraftWidths(null);
        if (latestWidths) onColumnWidthsChange(latestWidths);
        refreshRects();
      },
    })(event);
  };

  const fitColumnWidth = (key: ResizableColumnKey) => (event: MouseEvent<HTMLSpanElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const header = event.currentTarget.parentElement;
    const list = listRef.current;
    if (!header || !list || !onColumnWidthsChange) return;
    const scale = getInterfaceScale();
    let width = COLUMN_MIN_WIDTHS[key];
    if (key === 'status') width = Math.max(width, measureStatusColumnMinWidth(t, scale));
    // A flexible bar has no intrinsic width. Keep a useful track length,
    // while still fitting localized headings and text-only progress states.
    if (key === 'progress') width = COLUMN_DEFAULT_WIDTHS.progress;

    // Measure max-content copies in the same CSS context: this includes the
    // actual fonts, icons, gaps, padding and secondary lines in the viewport.
    // Offscreen rows are measured from data below, in short asynchronous slices.
    const sources = [
      header,
      ...list.querySelectorAll<HTMLElement>(
        key === 'file' ? '.t-file' : `[data-column-cell="${key}"]`,
      ),
    ];
    const probes = sources.map((source) => {
      const wrapper = source.parentElement!.cloneNode(false) as HTMLElement;
      wrapper.removeAttribute('id');
      wrapper.removeAttribute('role');
      wrapper.removeAttribute('aria-label');
      wrapper.setAttribute('aria-hidden', 'true');
      wrapper.inert = true;
      Object.assign(wrapper.style, {
        position: 'fixed',
        visibility: 'hidden',
        pointerEvents: 'none',
        display: 'block',
        width: 'max-content',
        top: '0',
        left: '0',
      });
      const copy = source.cloneNode(true) as HTMLElement;
      copy.style.width = 'max-content';
      copy.style.maxWidth = 'none';
      copy.querySelector('.col-resize-handle')?.remove();
      wrapper.append(copy);
      source.parentElement!.parentElement!.append(wrapper);
      return { wrapper, copy };
    });
    try {
      for (const { copy } of probes) {
        width = Math.max(width, Math.ceil(copy.getBoundingClientRect().width / scale));
      }
    } finally {
      for (const { wrapper } of probes) wrapper.remove();
    }
    const resizeWidths = widthsForManualResize();
    onColumnWidthsChange({ ...resizeWidths, [key]: width });
    if (virtual) {
      const generation = ++fitGeneration.current;
      const cancelled = () => generation !== fitGeneration.current;
      reportRejection(
        measureTransferDataWidth(
          items.map((item) => transferForAttempt(item.attemptId || item.id) ?? item),
          key,
          list,
          connectionLabel,
          t,
          speedTracker.snapshot(),
          cancelled,
          compactRows,
        ).then((dataWidth) => {
          if (!cancelled() && dataWidth > width)
            onColumnWidthsChange({ ...resizeWidths, [key]: dataWidth });
        }),
      );
    }
  };

  const headerCell = (key: ResizableColumnKey, label: ReactNode, className: string) => {
    const dragHandleProps = getDragHandleProps(key);
    return (
      <HeaderCell
        key={key}
        columnKey={key}
        label={label}
        active={sort.key === key}
        descending={sort.dir === 'desc'}
        onSort={() => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false;
            return;
          }
          setSort((previous) => ({
            key: previous.key === key && previous.dir === 'desc' ? 'queue' : key,
            dir: previous.key === key && previous.dir === 'asc' ? 'desc' : 'asc',
          }));
          if (listRef.current) listRef.current.scrollTop = 0;
          setScrollTop(0);
        }}
        className={className}
        reorderable={!!onColumnOrderChange}
        dragging={draggedColumn === key}
        registerRef={registerHeaderRef(key)}
        onDragMouseDown={dragHandleProps.onMouseDown}
        onResizeStart={onColumnWidthsChange ? startColumnResize(key) : undefined}
        onResizeFit={onColumnWidthsChange ? fitColumnWidth(key) : undefined}
      />
    );
  };
  const handleListScroll = (e: UIEvent<HTMLDivElement>) => {
    if (colHeaderRef.current) colHeaderRef.current.scrollLeft = e.currentTarget.scrollLeft;
    setScrollTop(e.currentTarget.scrollTop);
  };
  const headerFloor = narrow ? TRANSFER_HEADER_HEIGHT_NARROW : TRANSFER_HEADER_HEIGHT;
  const rootStyle: CSSProperties =
    widthRatio != null
      ? { flex: `${widthRatio} 1 0%`, minWidth: 0 }
      : { flex: `0 1 ${height}px`, minHeight: headerFloor };

  const isCollapsed =
    height != null && height <= (narrow ? TRANSFER_HEADER_HEIGHT_NARROW : TRANSFER_HEADER_HEIGHT);
  const lastRevealFailedTokenRef = useRef(0);
  useLayoutEffect(() => {
    if (!revealFailedToken || revealFailedToken === lastRevealFailedTokenRef.current || isCollapsed)
      return;
    lastRevealFailedTokenRef.current = revealFailedToken;
    onFailedRevealed?.();
    const failedIndex = items.findIndex((item) => item.status === 'error');
    if (failedIndex < 0) return;
    const list = listRef.current;
    if (virtual && list) {
      const nextScrollTop = Math.max(0, failedIndex * rowHeight);
      list.scrollTop = nextScrollTop;
      setScrollTop(nextScrollTop);
    }
    setFocusRequest((previous) => ({
      index: failedIndex,
      token: (previous?.token ?? 0) + 1,
      highlight: true,
    }));
  }, [isCollapsed, items, onFailedRevealed, revealFailedToken, rowHeight, virtual]);

  const handleRemoveRow = useCallback(
    (id: string) => {
      if (!onRemove || removingIdsRef.current.has(id)) return;
      if (items.length > 30 || prefersReducedMotion()) {
        onRemove(id);
        return;
      }
      const row = listRef.current?.querySelector<HTMLElement>(
        `[data-transfer-id="${CSS.escape(id)}"]`,
      );
      if (!row || typeof row.animate !== 'function') {
        onRemove(id);
        return;
      }
      removingIdsRef.current.add(id);
      const isCurrentlyAlt = row.classList.contains('is-alt');
      setRemovingRows((prev) => {
        const next = new Map(prev);
        next.set(id, isCurrentlyAlt);
        return next;
      });
      if (items.every((item) => removingIdsRef.current.has(item.id)) && colHeaderRef.current) {
        animateRowCollapse(colHeaderRef.current, 130, undefined, { fade: false });
      }
      animateRowCollapse(row, 130, () => {
        removingIdsRef.current.delete(id);
        setRemovingRows((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Map(prev);
          next.delete(id);
          return next;
        });
        onRemove(id);
      });
    },
    [items, onRemove],
  );

  return (
    <div
      className={`transfer-queue${narrow ? ' narrow' : ''}${compactRows ? ' compact' : ''}`}
      style={rootStyle}
      data-column-reorder-scope
    >
      <div
        className="section-panel-header transfer-queue-header"
        onContextMenu={(event) => {
          if ((event.target as HTMLElement).closest('button')) return;
          event.preventDefault();
          event.stopPropagation();
          setColumnMenu(null);
          setClearMenu(null);
          const rect = event.currentTarget.getBoundingClientRect();
          setHeaderMenu({ x: event.clientX, y: rect.bottom, aboveY: rect.top });
        }}
      >
        <span className="transfer-queue-title">{t('transferQueue.title')}</span>
        {showOverall && (
          <TransferOverallProgress
            details={overallDetails}
            getSpeed={speedTracker.getSpeed}
            subscribeSpeedChanges={speedTracker.subscribeAny}
          />
        )}
        <div className="strip-actions is-trailing transfer-queue-header-right">
          {retryableCount > 0 && onRetryAll && (
            <div className="strip-group">
              <button
                type="button"
                className="btn strip-btn strip-btn-accent transfer-retry-all-btn"
                data-action="retry-all"
                data-tooltip={t('viewToolbar.retryAllStopped')}
                aria-label={t('transferQueue.retryAll', { count: retryableCount })}
                onClick={onRetryAll}
              >
                <Icon name="retry" size={12} />
                <span className="strip-btn-label transfer-retry-all-label">
                  {t('transferQueue.retryAll', { count: retryableCount })}
                </span>
              </button>
            </div>
          )}
          <div className="strip-group">
            <button
              type="button"
              className={`btn strip-btn strip-btn-icon header-icon-btn ${clearMenuOpen ? 'active' : ''}`}
              data-action="transfer-clear-completed"
              data-tooltip={
                hasFailed && onClearFailed
                  ? t('transferQueue.clearTransfers')
                  : t('menu.transfer.clearCompleted')
              }
              aria-label={
                hasFailed && onClearFailed
                  ? t('transferQueue.clearTransfers')
                  : t('menu.transfer.clearCompleted')
              }
              aria-haspopup={hasFailed && onClearFailed ? 'menu' : undefined}
              aria-expanded={hasFailed && onClearFailed ? clearMenuOpen : undefined}
              onMouseDown={(event) => {
                if (clearMenuOpen) event.stopPropagation();
              }}
              onClick={(event) => {
                if (hasFailed && onClearFailed) {
                  const rect = event.currentTarget.getBoundingClientRect();
                  setHeaderMenu(null);
                  setColumnMenu(null);
                  const x = document.documentElement.dir === 'rtl' ? rect.right : rect.left;
                  setClearMenu((open) =>
                    open ? null : { x, y: rect.bottom + 2, aboveY: rect.top - 2 },
                  );
                  return;
                }
                onClearCompleted();
              }}
              disabled={!hasCompleted && !(hasFailed && onClearFailed)}
            >
              <Icon name="broom" size={12} />
            </button>
          </div>
          <div className="strip-group">
            {summary.canResumeAllTransfers ? (
              <button
                type="button"
                className="btn strip-btn strip-btn-icon header-icon-btn armed"
                data-action="transfer-resume-all"
                data-tooltip={t('viewToolbar.resumeAllPaused')}
                aria-label={t('viewToolbar.resumeAllPaused')}
                onClick={onResumeAll}
              >
                <Icon name="play" size={11} />
              </button>
            ) : (
              <button
                type="button"
                className={`btn strip-btn strip-btn-icon header-icon-btn ${
                  summary.hasActiveTransfers && summary.hasPausableTransfers ? 'armed' : ''
                }`}
                data-action="transfer-pause-all"
                data-tooltip={
                  summary.hasActiveTransfers && !summary.hasPausableTransfers
                    ? t(
                        summary.pauseUnsupportedByWebdav
                          ? 'viewToolbar.pauseUnsupportedWebdav'
                          : 'viewToolbar.pauseUnsupported',
                      )
                    : t('viewToolbar.pauseActive')
                }
                aria-label={
                  summary.hasActiveTransfers && !summary.hasPausableTransfers
                    ? t(
                        summary.pauseUnsupportedByWebdav
                          ? 'viewToolbar.pauseUnsupportedWebdav'
                          : 'viewToolbar.pauseUnsupported',
                      )
                    : t('viewToolbar.pauseActive')
                }
                onClick={onPauseAll}
                disabled={!summary.hasActiveTransfers || !summary.hasPausableTransfers}
              >
                <Icon name="pause" size={11} />
              </button>
            )}
            <button
              type="button"
              className={`btn strip-btn strip-btn-icon header-icon-btn ${
                summary.hasActiveTransfers || summary.hasPausedTransfers ? 'armed' : ''
              }`}
              data-action="transfer-stop-all"
              data-tooltip={t('viewToolbar.stopActive')}
              aria-label={t('viewToolbar.stopActive')}
              onClick={onStopAll}
              disabled={!summary.hasActiveTransfers && !summary.hasPausedTransfers}
            >
              <Icon name="stop" size={11} />
            </button>
          </div>
        </div>
      </div>
      {!isCollapsed && items.length > 0 && (
        <div
          className="transfer-cols transfer-col-header"
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setHeaderMenu(null);
            setClearMenu(null);
            setColumnMenu({ x: event.clientX, y: event.clientY });
          }}
          ref={colHeaderRef}
          style={{ gridTemplateColumns }}
        >
          <div className="col-direction" aria-hidden="true" />
          {visibleReorderableKeys.map((key) =>
            headerCell(key, t(COLUMN_LABEL_KEY[key]), COLUMN_CLASS[key]),
          )}
          <div className="col-actions" />
        </div>
      )}
      <div
        className={`transfer-list${removingRows.size > 0 ? ' is-removing-row' : ''}`}
        ref={listRef}
        onScroll={handleListScroll}
        tabIndex={isCollapsed ? -1 : 0}
        aria-label={t('transferQueue.title')}
        onKeyDown={(event) => {
          if (
            isCollapsed ||
            items.length === 0 ||
            !['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'PageUp'].includes(event.key)
          )
            return;
          const list = listRef.current;
          const target = event.target as HTMLElement;
          if (target !== list && !target.hasAttribute('data-transfer-index')) return;
          event.preventDefault();
          const viewTop = list?.scrollTop ?? 0;
          const focusedAttr = target.dataset.transferIndex;
          const hasFocusedRow = focusedAttr !== undefined;
          const current = hasFocusedRow ? Number(focusedAttr) : 0;
          const page = Math.max(1, Math.floor(viewportHeight / rowHeight));
          let rawNext: number;
          if (event.key === 'Home') {
            rawNext = 0;
          } else if (event.key === 'End') {
            rawNext = items.length - 1;
          } else if (!hasFocusedRow && event.key === 'ArrowDown') {
            rawNext = virtual ? Math.floor(viewTop / rowHeight) : 0;
          } else if (!hasFocusedRow && event.key === 'ArrowUp') {
            rawNext = virtual
              ? Math.floor((viewTop + viewportHeight) / rowHeight) - 1
              : items.length - 1;
          } else {
            rawNext =
              current +
              (event.key === 'ArrowDown'
                ? 1
                : event.key === 'ArrowUp'
                  ? -1
                  : event.key === 'PageDown'
                    ? page
                    : -page);
          }
          const next = Math.max(0, Math.min(items.length - 1, rawNext));
          if (virtual && list) {
            const rowTop = next * rowHeight;
            const rowBottom = rowTop + rowHeight;
            const viewBottom = viewTop + viewportHeight;
            let nextScrollTop = viewTop;
            if (rowTop < viewTop) {
              nextScrollTop = rowTop;
            } else if (rowBottom > viewBottom) {
              nextScrollTop = Math.max(0, rowBottom - viewportHeight);
            }
            if (nextScrollTop !== viewTop) {
              list.scrollTop = nextScrollTop;
              setScrollTop(nextScrollTop);
            }
          }
          setFocusRequest((previous) => ({ index: next, token: (previous?.token ?? 0) + 1 }));
        }}
      >
        {!isCollapsed && items.length === 0 && (
          <div className="transfer-empty">{t('transferQueue.empty')}</div>
        )}
        {!isCollapsed && virtual && (
          <div aria-hidden="true" style={{ height: start * rowHeight }} />
        )}
        {!isCollapsed &&
          (() => {
            let liveIndex = start;
            return items.slice(start, end).map((item, index) => {
              const collapsingAlt = removingRows.get(item.id);
              const alt = collapsingAlt !== undefined ? collapsingAlt : liveIndex++ % 2 === 1;
              return (
                <TransferItemRow
                  key={item.id}
                  item={item}
                  compact={compactRows}
                  rowHeight={virtual ? rowHeight : undefined}
                  rowIndex={start + index}
                  alt={alt}
                  connectionLabel={connectionLabel}
                  columnOrder={visibleReorderableKeys}
                  gridTemplateColumns={gridTemplateColumns}
                  minWidth={minRowWidth}
                  subscribeSpeed={speedTracker.subscribe}
                  getSpeed={speedTracker.getSpeed}
                  onRetry={onRetry}
                  onPause={onPause}
                  onStop={onStop}
                  onRemove={onRemove ? handleRemoveRow : undefined}
                />
              );
            });
          })()}
        {!isCollapsed && virtual && (
          <div aria-hidden="true" style={{ height: (items.length - end) * rowHeight }} />
        )}
      </div>
      {clearMenu && hasFailed && onClearFailed && (
        <ContextMenu
          {...clearMenu}
          minWidth={172}
          onClose={() => setClearMenu(null)}
          items={[
            {
              id: 'clear-completed',
              label: t('menu.transfer.clearCompleted'),
              disabled: !hasCompleted,
              onClick: onClearCompleted,
            },
            {
              id: 'clear-failed',
              label: t('menu.transfer.clearFailed'),
              danger: true,
              disabled: !hasFailed,
              onClick: onClearFailed,
            },
            ...(onClearAll
              ? [
                  { separator: true as const },
                  {
                    id: 'clear-all',
                    label: t('menu.transfer.clearAll'),
                    danger: true,
                    disabled: !hasCompleted && !hasFailed,
                    onClick: onClearAll,
                  },
                ]
              : []),
          ]}
        />
      )}
      {headerMenu && (
        <ContextMenu
          {...headerMenu}
          minWidth={172}
          onClose={() => setHeaderMenu(null)}
          items={[
            {
              label: t('settings.transferOverallProgressLabel'),
              checked: showOverall,
              keepOpen: true,
              onClick: () => {
                const next = !showOverall;
                setLocalShowOverall(next);
                onShowOverallProgressChange?.(next);
              },
            },
            { separator: true },
            ...TRANSFER_OVERALL_PROGRESS_DETAILS.map((detail) => ({
              label: t(OVERALL_PROGRESS_DETAIL_LABEL_KEY[detail]),
              checked: overallDetails.includes(detail),
              disabled: !showOverall,
              keepOpen: true,
              onClick: () => {
                const next = toggleTransferOverallProgressDetail(overallDetails, detail);
                setLocalOverallDetails(next);
                onOverallProgressDetailsChange?.(next);
              },
            })),
            { separator: true },
            {
              label: t('settings.compactTransferRowsLabel'),
              checked: compactRows,
              keepOpen: true,
              onClick: () => {
                const next = !compactRows;
                setLocalCompactRows(next);
                onCompactRowsChange?.(next);
              },
            },
          ]}
        />
      )}
      {columnMenu && (
        <ContextMenu
          {...columnMenu}
          onClose={() => setColumnMenu(null)}
          items={[
            ...columnOrderFull.map((key) => ({
              label: t(COLUMN_LABEL_KEY[key]),
              checked: !hidden.includes(key),
              keepOpen: true,
              disabled: visibleReorderableKeys.length === 1 && visibleReorderableKeys.includes(key),
              onClick: () => {
                const next = hidden.includes(key)
                  ? hidden.filter((column) => column !== key)
                  : [...hidden, key];
                setLocalHidden(next);
                onHiddenColumnsChange?.(next);
              },
            })),
            { separator: true },
            { label: t('filePane.resetColumnWidths'), onClick: () => onColumnWidthsChange?.({}) },
          ]}
        />
      )}
    </div>
  );
}

export default memo(TransferQueue);
