import type { MutableRefObject, MouseEvent as ReactMouseEvent } from 'react';
import { useEffect, useReducer, useRef, useState } from 'react';
import type { AppSettings } from '../../platform/api/settings.ts';
import { getInterfaceScale } from '../../platform/interfaceScale.ts';
import { persistSetting } from '../../platform/persistSetting.ts';
import SETTINGS_DEFAULTS from '../../shared/settingsDefaults.ts';
import {
  TRANSFER_HEADER_HEIGHT,
  LOG_HEADER_HEIGHT,
  TRANSFER_HEADER_HEIGHT_NARROW,
  LOG_HEADER_HEIGHT_NARROW,
} from '../../shared/layoutMetrics.ts';
import type { ResizableSection } from './sectionResizeReducer.ts';
import { initialSectionResizeState, sectionResizeReducer } from './sectionResizeReducer.ts';
import { useDragSession } from '../../hooks/resize/useDragSession.ts';
import { useTransferLogSplit } from './useTransferLogSplit.ts';

interface SectionResizeOptions {
  showTransferQueue: boolean;
  logEnabled: boolean;
  paneOrientation: string;
  windowNarrow: boolean;
  compactTransferRows?: boolean;
}

// 51px header + column bar + 3 × 24px compact rows − 1px flush bottom seam.
const COMPACT_TRANSFER_QUEUE_DEFAULT_HEIGHT = 122;

// One pixel under .pane-titlebar (38px + 1px border) + .pane-path (28px): at
// fractional DPIs the border snaps below 1 CSS px (66.4px at 125%, 66.67px at
// 150%), so keeping collapsed panes at 66px clips the column header's top
// border cleanly instead of doubling the resizer directly below it.
const PANE_MIN_HEIGHT = 66;
const PANE_DIVIDER_HEIGHT = 1;
const SECTION_RESIZER_HEIGHT = 1;
const PANE_RESIZER_WIDTH = 1;
const PANE_MIN_WIDTH_FALLBACK = 120;

// The log starts as tall as the transfer list, narrow or not.
const NARROW_TRANSFER_QUEUE_MAX = 96;
const NARROW_LOG_PANEL_MAX = 96;
// Real windows have minHeight 520px; a much smaller shell (0px or GTK3's
// 200x200 pre-map default on Wayland) is hidden/unmapped and must not clamp
// saved section heights down to their collapsed headers.
const MIN_USABLE_SHELL_HEIGHT = 260;

export interface SectionResizeModel {
  hydrateFromSettings: (s: AppSettings) => void;
  transferLogRef: MutableRefObject<HTMLDivElement | null>;
  transferLogSplitRatio: number;
  resizingTransferLog: boolean;
  startTransferLogResize: (event: ReactMouseEvent) => void;
  resetTransferLogSplitRatio: () => void;
  hydrateTransferLogSplit: (settings: AppSettings) => void;
  panesRef: MutableRefObject<HTMLDivElement | null>;
  splitRatio: number;
  resizing: boolean;
  startResize: (e: ReactMouseEvent) => void;
  resetSplitRatio: () => void;
  terminalSplitRatio: number;
  setTerminalSplitRatio: (ratio: number) => void;
  commitTerminalSplitRatio: (ratio: number) => void;
  resetTerminalSplitRatio: () => void;
  transferQueueHeight: number;
  logPanelHeight: number;
  transferManuallyResized: boolean;
  logManuallyResized: boolean;
  resizingSection: ResizableSection | null;
  startSectionResize: (section: ResizableSection) => (e: ReactMouseEvent) => void;
  resetSectionHeight: (section: ResizableSection) => () => void;
}

export function useSectionResize({
  showTransferQueue,
  logEnabled,
  paneOrientation,
  windowNarrow,
  compactTransferRows = false,
}: SectionResizeOptions): SectionResizeModel {
  const transferLogSplit = useTransferLogSplit();
  const startup = typeof window !== 'undefined' ? window.__FTPEACH_INITIAL_APPEARANCE__ : undefined;
  const initialTerminalSplitRatio =
    typeof startup?.terminalSplitRatio === 'number'
      ? Math.min(0.99, Math.max(0.01, startup.terminalSplitRatio))
      : SETTINGS_DEFAULTS.terminalSplitRatio;
  const initialSplitRatio =
    typeof startup?.splitRatio === 'number' ? startup.splitRatio : SETTINGS_DEFAULTS.splitRatio;
  const initialTransferQueueHeight =
    typeof startup?.transferQueueHeight === 'number'
      ? startup.transferQueueHeight
      : SETTINGS_DEFAULTS.transferQueueHeight;
  const initialLogPanelHeight =
    typeof startup?.logPanelHeight === 'number'
      ? startup.logPanelHeight
      : SETTINGS_DEFAULTS.logPanelHeight;

  // Terminal dock split inside Server pane
  const [terminalSplitRatio, setTerminalSplitRatio] = useState(initialTerminalSplitRatio);
  const commitTerminalSplitRatio = (ratio: number) => {
    setTerminalSplitRatio(ratio);
    persistSetting({ terminalSplitRatio: ratio });
  };
  const resetTerminalSplitRatio = () => {
    setTerminalSplitRatio(SETTINGS_DEFAULTS.terminalSplitRatio);
    persistSetting({ terminalSplitRatio: SETTINGS_DEFAULTS.terminalSplitRatio });
  };

  // Pane split
  const [splitRatio, setSplitRatio] = useState(initialSplitRatio);
  const panesRef = useRef<HTMLDivElement | null>(null);
  const [resizing, setResizing] = useState(false);
  const latestSplitRatio = useRef(initialSplitRatio);
  const dragTransferHeightRef = useRef(0);
  const dragLogHeightRef = useRef(0);

  const startResize = (e: ReactMouseEvent) => {
    e.preventDefault();
    dragTransferHeightRef.current = transferQueueHeight;
    dragLogHeightRef.current = logPanelHeight;
    setResizing(true);
  };

  const resetSplitRatio = () => {
    latestSplitRatio.current = 0.5;
    setSplitRatio(0.5);
    persistSetting({ splitRatio: 0.5 });
  };

  useDragSession({
    active: resizing,
    cursor: paneOrientation === 'vertical' ? 'row-resize' : 'col-resize',
    createHandlers: () => {
      const vertical = paneOrientation === 'vertical';
      return {
        onMove: ({ clientX, clientY, scale }) => {
          if (!panesRef.current) return;
          const domRect = panesRef.current.getBoundingClientRect();
          const rect = {
            top: domRect.top / scale,
            left: domRect.left / scale,
            width: domRect.width / scale,
            height: domRect.height / scale,
          };
          let ratio: number;
          if (vertical) {
            const metrics = getLayoutMetrics();
            const rawDivider =
              panesRef.current
                .querySelector<HTMLElement>('.pane-resizer.vertical')
                ?.getBoundingClientRect().height ?? 0;
            const dividerHeight = rawDivider > 0 ? rawDivider / scale : PANE_DIVIDER_HEIGHT;
            const totalPanesHeight = rect.height;
            // Desired local (top) pane height, straight from the cursor.
            let localHeight = Math.max(
              PANE_MIN_HEIGHT,
              Math.round(clientY - (metrics?.panesTop ?? rect.top)),
            );
            let remoteHeight = totalPanesHeight - dividerHeight - localHeight;
            if (remoteHeight < PANE_MIN_HEIGHT && metrics) {
              remoteHeight = PANE_MIN_HEIGHT;
              let deficit = Math.ceil(
                localHeight + dividerHeight + remoteHeight - totalPanesHeight,
              );
              if (windowNarrow && showTransferQueue && logEnabled) {
                const sharedFloor = Math.max(
                  TRANSFER_HEADER_HEIGHT_NARROW,
                  LOG_HEADER_HEIGHT_NARROW,
                );
                const currentRow = Math.max(
                  dragTransferHeightRef.current,
                  dragLogHeightRef.current,
                );
                const take = Math.min(deficit, Math.max(0, currentRow - sharedFloor));
                if (take > 0) {
                  const nextRow = currentRow - take;
                  dragTransferHeightRef.current = nextRow;
                  dragLogHeightRef.current = nextRow;
                  setTransferQueueHeight(nextRow);
                  setLogPanelHeight(nextRow);
                  deficit -= take;
                }
              } else {
                const transferFloor = windowNarrow
                  ? TRANSFER_HEADER_HEIGHT_NARROW
                  : TRANSFER_HEADER_HEIGHT;
                const logFloor = windowNarrow ? LOG_HEADER_HEIGHT_NARROW : LOG_HEADER_HEIGHT;
                if (deficit > 0 && showTransferQueue) {
                  const take = Math.min(
                    deficit,
                    Math.max(0, dragTransferHeightRef.current - transferFloor),
                  );
                  if (take > 0) {
                    dragTransferHeightRef.current -= take;
                    setTransferQueueHeight(dragTransferHeightRef.current);
                    deficit -= take;
                  }
                }
                if (deficit > 0 && logEnabled) {
                  const take = Math.min(deficit, Math.max(0, dragLogHeightRef.current - logFloor));
                  if (take > 0) {
                    dragLogHeightRef.current -= take;
                    setLogPanelHeight(dragLogHeightRef.current);
                    deficit -= take;
                  }
                }
              }
              if (deficit > 0) {
                localHeight = Math.max(PANE_MIN_HEIGHT, localHeight - deficit);
              }
            }
            ratio =
              localHeight + remoteHeight > 0 ? localHeight / (localHeight + remoteHeight) : 0.5;
          } else {
            if (rect.width > 0) {
              const physicalRatio = (clientX - rect.left) / rect.width;
              const rawRatio =
                getComputedStyle(panesRef.current).direction === 'rtl'
                  ? 1 - physicalRatio
                  : physicalRatio;
              const paneEls = Array.from(panesRef.current.children).filter(
                (el): el is HTMLElement =>
                  el instanceof HTMLElement && el.classList.contains('pane'),
              );
              const minA = parseFloat(paneEls[0]?.style.minWidth ?? '') || PANE_MIN_WIDTH_FALLBACK;
              const minB = parseFloat(paneEls[1]?.style.minWidth ?? '') || PANE_MIN_WIDTH_FALLBACK;
              const usableWidth = Math.max(0, rect.width - PANE_RESIZER_WIDTH);
              const minRatio = usableWidth > 0 ? minA / usableWidth : 0.2;
              const maxRatio = usableWidth > 0 ? 1 - minB / usableWidth : 0.8;
              ratio = Math.min(maxRatio, Math.max(minRatio, rawRatio));
            } else {
              ratio = latestSplitRatio.current;
            }
          }
          latestSplitRatio.current = ratio;
          setSplitRatio(ratio);
        },
        onEnd: () => {
          setResizing(false);
          persistSetting({ splitRatio: latestSplitRatio.current });
          if (paneOrientation === 'vertical') {
            bannerClampedRef.current = null;
            extendOnBannerShrinkRef.current = false;
            persistSetting({
              transferQueueHeight: dragTransferHeightRef.current,
              logPanelHeight: dragLogHeightRef.current,
            });
          }
        },
      };
    },
    dependencies: [paneOrientation, showTransferQueue, logEnabled, windowNarrow],
  });

  // Responsive section heights
  const [transferQueueHeight, setTransferQueueHeight] = useState(initialTransferQueueHeight);
  const [logPanelHeight, setLogPanelHeight] = useState(initialLogPanelHeight);
  const transferHeightRef = useRef(transferQueueHeight);
  transferHeightRef.current = transferQueueHeight;
  const logHeightRef = useRef(logPanelHeight);
  logHeightRef.current = logPanelHeight;
  // Keeps LOG / TRANSFERS top edges steady across .app-banners height changes:
  // `bannerClampedRef` restores heights temporarily compressed by an appearing
  // banner; `extendOnBannerShrinkRef` lets a section resized while a banner was
  // open extend down to the status bar when that banner closes.
  const prevBannersHeightRef = useRef<number | null>(null);
  const bannerClampedRef = useRef<{ transfer: number; log: number } | null>(null);
  const extendOnBannerShrinkRef = useRef(false);
  const wasNarrowRef = useRef(false);
  const preNarrowTransferHeightRef = useRef<number | null>(null);
  const preNarrowLogHeightRef = useRef<number | null>(null);
  const narrowRowManuallyResizedRef = useRef(false);
  const preWideTransferHeightRef = useRef<number | null>(null);
  const preWideLogHeightRef = useRef<number | null>(null);
  const wideManuallyResizedRef = useRef(false);
  const windowNarrowRef = useRef(windowNarrow);
  windowNarrowRef.current = windowNarrow;
  useEffect(() => {
    if (windowNarrow && !wasNarrowRef.current) {
      bannerClampedRef.current = null;
      extendOnBannerShrinkRef.current = false;
      preNarrowTransferHeightRef.current = transferQueueHeight;
      preNarrowLogHeightRef.current = logPanelHeight;
      narrowRowManuallyResizedRef.current = false;
      let nextTransfer: number;
      let nextLog: number;
      if (
        !wideManuallyResizedRef.current &&
        preWideTransferHeightRef.current != null &&
        preWideLogHeightRef.current != null
      ) {
        nextTransfer = preWideTransferHeightRef.current;
        nextLog = preWideLogHeightRef.current;
      } else {
        nextTransfer =
          transferQueueHeight <= TRANSFER_HEADER_HEIGHT
            ? TRANSFER_HEADER_HEIGHT_NARROW
            : Math.min(transferQueueHeight, NARROW_TRANSFER_QUEUE_MAX);
        nextLog =
          logPanelHeight <= LOG_HEADER_HEIGHT
            ? LOG_HEADER_HEIGHT_NARROW
            : Math.min(logPanelHeight, NARROW_LOG_PANEL_MAX);
      }
      if (showTransferQueue && logEnabled) {
        nextTransfer = nextLog = Math.max(nextTransfer, nextLog);
      }
      setTransferQueueHeight(nextTransfer);
      setLogPanelHeight(nextLog);
    } else if (!windowNarrow && wasNarrowRef.current) {
      bannerClampedRef.current = null;
      extendOnBannerShrinkRef.current = false;
      preWideTransferHeightRef.current = transferQueueHeight;
      preWideLogHeightRef.current = logPanelHeight;
      wideManuallyResizedRef.current = false;
      if (!narrowRowManuallyResizedRef.current) {
        if (preNarrowTransferHeightRef.current != null) {
          setTransferQueueHeight(preNarrowTransferHeightRef.current);
        }
        if (preNarrowLogHeightRef.current != null) {
          setLogPanelHeight(preNarrowLogHeightRef.current);
        }
      } else {
        setTransferQueueHeight((h) => Math.max(h, TRANSFER_HEADER_HEIGHT));
        setLogPanelHeight((h) => Math.max(h, LOG_HEADER_HEIGHT));
      }
    }
    wasNarrowRef.current = windowNarrow;
    // transferQueueHeight/logPanelHeight are read only inside the narrow-entry
    // branch above (to snapshot the pre-narrow value at the exact moment it's
    // about to be clamped) — depending on them here would re-run this effect,
    // and re-snapshot, on every drag while already narrow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [windowNarrow]);
  const [sectionResizeState, dispatchSectionResize] = useReducer(
    sectionResizeReducer,
    initialSectionResizeState,
  );
  const {
    transferManuallyResized,
    logManuallyResized,
    activeSection: resizingSection,
  } = sectionResizeState;
  // Section resizing
  const latestSectionHeight = useRef(0);
  const dragStartPoolRef = useRef(0);
  const tradesWithTransfers = useRef(false); // true while dragging 'log' with the transfer queue visible
  // The transfer drag is measured against the log height at drag start.
  const dragStartLogHeightRef = useRef(0);
  const latestCascadedLogHeight = useRef(0);
  const latestCascadedTransferHeight = useRef(0);
  const pinnedLocalHeightRef = useRef(0);
  const dragStartPanesHeightRef = useRef(0);
  const dragStartSplitRatioRef = useRef(SETTINGS_DEFAULTS.splitRatio);
  // The same with the log shown or not: dragging a section up collapses the
  // panes down to their title and path rows either way.
  const getPanesFloor = (dividerHeight: number) =>
    paneOrientation === 'vertical' ? PANE_MIN_HEIGHT * 2 + dividerHeight : PANE_MIN_HEIGHT;
  // Ceiling the integer section budget keeps .panes at or under PANE_MIN_HEIGHT
  // across fractional DPIs and window heights (CSS min-height holds it at 66px),
  // so .row-header's top border stays clipped instead of doubling the resizer.
  const maxSectionsHeight = (
    metrics: { totalAvailable: number; resizerHeight: number },
    resizerCount: number,
  ) =>
    Math.ceil(
      metrics.totalAvailable -
        metrics.resizerHeight * resizerCount -
        getPanesFloor(metrics.resizerHeight),
    );

  const startSectionResize = (section: ResizableSection) => (e: ReactMouseEvent) => {
    e.preventDefault();
    bannerClampedRef.current = null;
    latestSectionHeight.current = section === 'transfers' ? transferQueueHeight : logPanelHeight;
    tradesWithTransfers.current = section === 'log' && showTransferQueue;
    if (tradesWithTransfers.current) {
      dragStartPoolRef.current = transferQueueHeight + logPanelHeight;
      latestCascadedTransferHeight.current = transferQueueHeight;
    }
    if (section === 'transfers') {
      dragStartLogHeightRef.current = logPanelHeight;
      latestCascadedLogHeight.current = logPanelHeight;
    }
    if (paneOrientation === 'vertical' && panesRef.current) {
      const rect = panesRef.current.getBoundingClientRect();
      dragStartPanesHeightRef.current = Math.round(rect.height / getInterfaceScale());
      dragStartSplitRatioRef.current = latestSplitRatio.current;
      pinnedLocalHeightRef.current = Math.round(
        Math.max(0, dragStartPanesHeightRef.current - PANE_DIVIDER_HEIGHT) *
          latestSplitRatio.current,
      );
    }
    dispatchSectionResize({ type: 'start', section });
  };

  const applyPanesHeight = (panesHeight: number) => {
    if (paneOrientation !== 'vertical') return;
    if (panesHeight >= dragStartPanesHeightRef.current) {
      latestSplitRatio.current = dragStartSplitRatioRef.current;
      setSplitRatio(dragStartSplitRatioRef.current);
      return;
    }
    const availableForPanes = Math.max(0, panesHeight - PANE_DIVIDER_HEIGHT);
    const remoteHeightIfLocalPinned = availableForPanes - pinnedLocalHeightRef.current;
    const remoteHeight =
      remoteHeightIfLocalPinned >= PANE_MIN_HEIGHT ? remoteHeightIfLocalPinned : PANE_MIN_HEIGHT;
    const localHeight = availableForPanes - remoteHeight;
    const ratio = availableForPanes > 0 ? localHeight / availableForPanes : 0.5;
    latestSplitRatio.current = ratio;
    setSplitRatio(ratio);
  };

  const resetSectionHeight = (section: ResizableSection) => () => {
    bannerClampedRef.current = null;
    extendOnBannerShrinkRef.current = false;
    const height =
      section === 'transfers'
        ? compactTransferRows
          ? COMPACT_TRANSFER_QUEUE_DEFAULT_HEIGHT
          : SETTINGS_DEFAULTS.transferQueueHeight
        : SETTINGS_DEFAULTS.logPanelHeight;
    const key = section === 'transfers' ? 'transferQueueHeight' : 'logPanelHeight';
    (section === 'transfers' ? setTransferQueueHeight : setLogPanelHeight)(height);
    dispatchSectionResize({ type: 'touch', section });
    if (windowNarrow) narrowRowManuallyResizedRef.current = true;
    else wideManuallyResizedRef.current = true;
    persistSetting({ [key]: height });
  };

  const getLayoutMetrics = () => {
    if (!panesRef.current) return null;
    const scale = getInterfaceScale();
    // Keep exact DOM heights unrounded so subpixel borders (0.8px at 125% DPI,
    // 0.67px at 150% DPI) and fractional window heights cannot accumulate into
    // extra pixels on .panes; integer rounding happens once on section heights.
    const panesTop = panesRef.current.getBoundingClientRect().top / scale;
    const statusBarHeight =
      (document.querySelector<HTMLElement>('.status-bar')?.getBoundingClientRect().height ??
        26 * scale) / scale;
    const bannersHeight =
      (document.querySelector<HTMLElement>('.app-banners')?.getBoundingClientRect().height ?? 0) /
      scale;
    const bottomChrome = statusBarHeight + bannersHeight;
    const shellRect = document.querySelector<HTMLElement>('.app-shell')?.getBoundingClientRect();
    const rawShellHeight = shellRect ? shellRect.height : window.innerHeight;
    if (rawShellHeight < MIN_USABLE_SHELL_HEIGHT) return null;
    const shellBottom = (shellRect?.bottom ?? window.innerHeight) / scale;
    const rawResizerHeight =
      document.querySelector<HTMLElement>('.section-resizer')?.getBoundingClientRect().height ?? 0;
    const resizerHeight = rawResizerHeight > 0 ? rawResizerHeight / scale : SECTION_RESIZER_HEIGHT;
    return {
      panesTop,
      bannersHeight,
      resizerHeight,
      logBottom: shellBottom - bottomChrome,
      totalAvailable: shellBottom - panesTop - bottomChrome,
    };
  };

  useEffect(() => {
    bannerClampedRef.current = null;
    extendOnBannerShrinkRef.current = false;

    const commitHeights = (nextTransfer: number, nextLog: number) => {
      if (nextTransfer !== transferHeightRef.current) {
        transferHeightRef.current = nextTransfer;
        setTransferQueueHeight(nextTransfer);
      }
      if (nextLog !== logHeightRef.current) {
        logHeightRef.current = nextLog;
        setLogPanelHeight(nextLog);
      }
    };

    const reconcile = (source: 'layout' | 'window' | 'banner') => {
      const metrics = getLayoutMetrics();
      if (!metrics) return;
      const prevBanners = prevBannersHeightRef.current;
      prevBannersHeightRef.current = metrics.bannersHeight;
      const bannerDelta =
        source === 'banner' && prevBanners !== null ? metrics.bannersHeight - prevBanners : 0;

      const minTransfer = windowNarrow ? TRANSFER_HEADER_HEIGHT_NARROW : TRANSFER_HEADER_HEIGHT;
      const minLog = windowNarrow ? LOG_HEADER_HEIGHT_NARROW : LOG_HEADER_HEIGHT;
      const curTransfer = transferHeightRef.current;
      const curLog = logHeightRef.current;

      if (source === 'banner' && bannerDelta !== 0) {
        if (extendOnBannerShrinkRef.current) {
          const adjust = Math.round(-bannerDelta);
          if (windowNarrow && showTransferQueue && logEnabled) {
            const minRow = Math.max(TRANSFER_HEADER_HEIGHT_NARROW, LOG_HEADER_HEIGHT_NARROW);
            const maxRow = Math.max(minRow, maxSectionsHeight(metrics, 1));
            const nextRow = Math.min(
              maxRow,
              Math.max(minRow, Math.max(curTransfer, curLog) + adjust),
            );
            commitHeights(nextRow, nextRow);
          } else if (
            logEnabled &&
            (curLog > minLog || !showTransferQueue || curTransfer <= minTransfer)
          ) {
            const maxLog = showTransferQueue
              ? Math.max(minLog, maxSectionsHeight(metrics, 2) - curTransfer)
              : Math.max(minLog, maxSectionsHeight(metrics, 1));
            commitHeights(curTransfer, Math.min(maxLog, Math.max(minLog, curLog + adjust)));
          } else if (showTransferQueue) {
            const maxTransfer = logEnabled
              ? Math.max(minTransfer, maxSectionsHeight(metrics, 2) - curLog)
              : Math.max(minTransfer, maxSectionsHeight(metrics, 1));
            commitHeights(
              Math.min(maxTransfer, Math.max(minTransfer, curTransfer + adjust)),
              curLog,
            );
          }
          if (metrics.bannersHeight === 0) extendOnBannerShrinkRef.current = false;
        } else if (bannerDelta < 0 && bannerClampedRef.current !== null) {
          const desired = bannerClampedRef.current;
          if (windowNarrow && showTransferQueue && logEnabled) {
            const maxRow = Math.max(TRANSFER_HEADER_HEIGHT_NARROW, maxSectionsHeight(metrics, 1));
            commitHeights(Math.min(desired.transfer, maxRow), Math.min(desired.log, maxRow));
          } else if (showTransferQueue && logEnabled) {
            const desiredPool = desired.transfer + desired.log;
            const maxPool = Math.max(
              TRANSFER_HEADER_HEIGHT + LOG_HEADER_HEIGHT,
              maxSectionsHeight(metrics, 2),
            );
            if (desiredPool <= maxPool) {
              commitHeights(desired.transfer, desired.log);
            } else {
              const nextTransfer = Math.max(
                TRANSFER_HEADER_HEIGHT,
                Math.round((desired.transfer * maxPool) / desiredPool),
              );
              const nextLog = Math.max(LOG_HEADER_HEIGHT, maxPool - nextTransfer);
              commitHeights(nextTransfer, nextLog);
            }
          } else {
            const availableForSingle = maxSectionsHeight(metrics, 1);
            const maxTransfer = Math.max(minTransfer, availableForSingle);
            const maxLog = Math.max(minLog, availableForSingle);
            commitHeights(
              showTransferQueue ? Math.min(desired.transfer, maxTransfer) : curTransfer,
              logEnabled ? Math.min(desired.log, maxLog) : curLog,
            );
          }
          if (
            metrics.bannersHeight === 0 ||
            (transferHeightRef.current >= desired.transfer && logHeightRef.current >= desired.log)
          ) {
            bannerClampedRef.current = null;
          }
          return;
        }
      }

      const activeTransfer = transferHeightRef.current;
      const activeLog = logHeightRef.current;
      const recordClamp = () => {
        if (source === 'banner' && bannerDelta > 0) {
          if (bannerClampedRef.current === null) {
            bannerClampedRef.current = { transfer: activeTransfer, log: activeLog };
          }
        } else if (source === 'window') {
          bannerClampedRef.current = null;
        }
      };

      if (windowNarrow && showTransferQueue && logEnabled) {
        const maxRow = Math.max(TRANSFER_HEADER_HEIGHT_NARROW, maxSectionsHeight(metrics, 1));
        if (activeTransfer > maxRow || activeLog > maxRow) {
          recordClamp();
          commitHeights(Math.min(activeTransfer, maxRow), Math.min(activeLog, maxRow));
        }
        return;
      }
      if (showTransferQueue && logEnabled) {
        const pool = activeTransfer + activeLog;
        const maxPool = Math.max(
          TRANSFER_HEADER_HEIGHT + LOG_HEADER_HEIGHT,
          maxSectionsHeight(metrics, 2),
        );
        if (pool > maxPool) {
          recordClamp();
          // Shrink both proportionally so neither is singled out, each
          // floored at its own header-row minimum.
          const nextTransfer = Math.max(
            TRANSFER_HEADER_HEIGHT,
            Math.round((activeTransfer * maxPool) / pool),
          );
          const nextLog = Math.max(LOG_HEADER_HEIGHT, maxPool - nextTransfer);
          commitHeights(nextTransfer, nextLog);
        }
        return;
      }
      const availableForSingle = maxSectionsHeight(metrics, 1);
      const maxTransfer = Math.max(minTransfer, availableForSingle);
      const maxLog = Math.max(minLog, availableForSingle);
      if (showTransferQueue && activeTransfer > maxTransfer) {
        recordClamp();
        commitHeights(maxTransfer, activeLog);
      }
      if (logEnabled && activeLog > maxLog) {
        recordClamp();
        commitHeights(transferHeightRef.current, maxLog);
      }
    };

    reconcile('layout');
    const onWindowResize = () => reconcile('window');
    const onBannersResize = () => reconcile('banner');
    window.addEventListener('resize', onWindowResize);
    const bannersEl = document.querySelector<HTMLElement>('.app-banners');
    const bannersObserver =
      bannersEl && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(onBannersResize)
        : null;
    if (bannersEl && bannersObserver) bannersObserver.observe(bannersEl);
    return () => {
      window.removeEventListener('resize', onWindowResize);
      bannersObserver?.disconnect();
    };
    // getPanesFloor/maxSectionsHeight only depend on paneOrientation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneOrientation, showTransferQueue, logEnabled, windowNarrow]);

  useDragSession({
    active: resizingSection !== null,
    cursor: 'row-resize',
    createHandlers: () => {
      if (!resizingSection) {
        return { onMove: () => undefined, onEnd: () => undefined };
      }
      return {
        onMove: ({ clientY }) => {
          dispatchSectionResize({ type: 'touch', section: resizingSection });
          if (!windowNarrow) wideManuallyResizedRef.current = true;
          const metrics = getLayoutMetrics() ?? {
            panesTop: 0,
            bannersHeight: 0,
            resizerHeight: SECTION_RESIZER_HEIGHT,
            logBottom: 480,
            totalAvailable: 480,
          };
          if (resizingSection === 'log' && tradesWithTransfers.current) {
            const maxLog = Math.max(
              LOG_HEADER_HEIGHT,
              maxSectionsHeight(metrics, 2) - TRANSFER_HEADER_HEIGHT,
            );
            let nextLog = Math.max(LOG_HEADER_HEIGHT, Math.round(metrics.logBottom - clientY));
            nextLog = Math.min(nextLog, maxLog);
            const pool = Math.max(dragStartPoolRef.current, nextLog + TRANSFER_HEADER_HEIGHT);
            const nextTransfer = pool - nextLog;
            const panesHeight = metrics.totalAvailable - metrics.resizerHeight * 2 - pool;
            latestSectionHeight.current = nextLog;
            latestCascadedTransferHeight.current = nextTransfer;
            setLogPanelHeight(nextLog);
            setTransferQueueHeight(nextTransfer);
            applyPanesHeight(panesHeight);
          } else if (
            resizingSection === 'transfers' &&
            logEnabled &&
            windowNarrow &&
            showTransferQueue
          ) {
            const maxRow = Math.max(TRANSFER_HEADER_HEIGHT_NARROW, maxSectionsHeight(metrics, 1));
            const rowHeight = Math.min(
              maxRow,
              Math.max(
                TRANSFER_HEADER_HEIGHT_NARROW,
                Math.round(
                  metrics.totalAvailable - metrics.resizerHeight - (clientY - metrics.panesTop),
                ),
              ),
            );
            latestSectionHeight.current = rowHeight;
            latestCascadedLogHeight.current = rowHeight;
            setTransferQueueHeight(rowHeight);
            setLogPanelHeight(rowHeight);
            applyPanesHeight(metrics.totalAvailable - metrics.resizerHeight - rowHeight);
          } else if (resizingSection === 'transfers' && logEnabled) {
            const minPool = TRANSFER_HEADER_HEIGHT + LOG_HEADER_HEIGHT;
            const maxPool = Math.max(minPool, maxSectionsHeight(metrics, 2));
            const remainingForTransferAndLog = Math.min(
              maxPool,
              Math.max(
                minPool,
                Math.round(
                  metrics.totalAvailable - metrics.resizerHeight * 2 - (clientY - metrics.panesTop),
                ),
              ),
            );
            const nextLog = Math.max(
              LOG_HEADER_HEIGHT,
              Math.min(
                dragStartLogHeightRef.current,
                remainingForTransferAndLog - TRANSFER_HEADER_HEIGHT,
              ),
            );
            const nextTransfer = Math.max(
              TRANSFER_HEADER_HEIGHT,
              remainingForTransferAndLog - nextLog,
            );
            latestSectionHeight.current = nextTransfer;
            latestCascadedLogHeight.current = nextLog;
            setTransferQueueHeight(nextTransfer);
            setLogPanelHeight(nextLog);
            applyPanesHeight(
              metrics.totalAvailable - metrics.resizerHeight * 2 - (nextTransfer + nextLog),
            );
          } else {
            const sectionMin =
              resizingSection === 'transfers'
                ? windowNarrow
                  ? TRANSFER_HEADER_HEIGHT_NARROW
                  : TRANSFER_HEADER_HEIGHT
                : windowNarrow
                  ? LOG_HEADER_HEIGHT_NARROW
                  : LOG_HEADER_HEIGHT;
            const maxSection = Math.max(sectionMin, maxSectionsHeight(metrics, 1));
            const next = Math.min(
              maxSection,
              Math.max(
                sectionMin,
                Math.round(
                  metrics.totalAvailable - metrics.resizerHeight - (clientY - metrics.panesTop),
                ),
              ),
            );
            latestSectionHeight.current = next;
            (resizingSection === 'transfers' ? setTransferQueueHeight : setLogPanelHeight)(next);
            applyPanesHeight(metrics.totalAvailable - metrics.resizerHeight - next);
          }
        },
        onEnd: () => {
          dispatchSectionResize({ type: 'stop' });
          bannerClampedRef.current = null;
          const bannersHeight = getLayoutMetrics()?.bannersHeight ?? 0;
          const minTransfer = windowNarrow ? TRANSFER_HEADER_HEIGHT_NARROW : TRANSFER_HEADER_HEIGHT;
          const minLog = windowNarrow ? LOG_HEADER_HEIGHT_NARROW : LOG_HEADER_HEIGHT;
          const finalTransfer =
            resizingSection === 'transfers'
              ? latestSectionHeight.current
              : tradesWithTransfers.current
                ? latestCascadedTransferHeight.current
                : transferHeightRef.current;
          const finalLog =
            resizingSection === 'log'
              ? latestSectionHeight.current
              : logEnabled
                ? latestCascadedLogHeight.current
                : logHeightRef.current;
          extendOnBannerShrinkRef.current =
            bannersHeight > 0 &&
            ((logEnabled && finalLog > minLog) ||
              (showTransferQueue && finalTransfer > minTransfer));
          if (resizingSection === 'transfers' && windowNarrow && showTransferQueue && logEnabled) {
            narrowRowManuallyResizedRef.current = true;
          }
          if (resizingSection === 'log' && tradesWithTransfers.current) {
            persistSetting({
              logPanelHeight: latestSectionHeight.current,
              transferQueueHeight: latestCascadedTransferHeight.current,
            });
          } else if (resizingSection === 'transfers' && logEnabled) {
            persistSetting({
              transferQueueHeight: latestSectionHeight.current,
              logPanelHeight: latestCascadedLogHeight.current,
            });
          } else {
            const key = resizingSection === 'transfers' ? 'transferQueueHeight' : 'logPanelHeight';
            persistSetting({ [key]: latestSectionHeight.current });
          }
          if (paneOrientation === 'vertical') {
            persistSetting({ splitRatio: latestSplitRatio.current });
          }
        },
      };
    },
    // logEnabled/paneOrientation/windowNarrow/showTransferQueue are read
    // directly in onMove/onUp above — same stale-closure reasoning as the
    // pane-split effect further up. applyPanesHeight is omitted on purpose
    // too: it's a plain function (new reference every render) whose only
    // real dependency is paneOrientation, already listed here — adding it
    // would just make this effect re-subscribe its mousemove/mouseup
    // listeners on every unrelated render of this hook instead of only when
    // something that actually changes its behavior does.
    dependencies: [paneOrientation, logEnabled, windowNarrow, showTransferQueue],
  });

  // Persistence
  const hydrateFromSettings = (s: AppSettings) => {
    bannerClampedRef.current = null;
    extendOnBannerShrinkRef.current = false;
    const savedRatio =
      typeof s.splitRatio === 'number' ? s.splitRatio : SETTINGS_DEFAULTS.splitRatio;
    latestSplitRatio.current = savedRatio;
    setSplitRatio(savedRatio);
    const savedTransferHeight =
      typeof s.transferQueueHeight === 'number'
        ? s.transferQueueHeight
        : SETTINGS_DEFAULTS.transferQueueHeight;
    const savedLogHeight =
      typeof s.logPanelHeight === 'number' ? s.logPanelHeight : SETTINGS_DEFAULTS.logPanelHeight;
    setTransferQueueHeight(
      windowNarrowRef.current
        ? Math.min(savedTransferHeight, NARROW_TRANSFER_QUEUE_MAX)
        : savedTransferHeight,
    );
    setLogPanelHeight(
      windowNarrowRef.current ? Math.min(savedLogHeight, NARROW_LOG_PANEL_MAX) : savedLogHeight,
    );
    const savedTerminalRatio =
      typeof s.terminalSplitRatio === 'number'
        ? Math.min(0.99, Math.max(0.01, s.terminalSplitRatio))
        : SETTINGS_DEFAULTS.terminalSplitRatio;
    setTerminalSplitRatio(savedTerminalRatio);
    transferLogSplit.hydrateTransferLogSplit(s);
  };

  return {
    panesRef,
    splitRatio,
    resizing,
    startResize,
    resetSplitRatio,
    terminalSplitRatio,
    setTerminalSplitRatio,
    commitTerminalSplitRatio,
    resetTerminalSplitRatio,
    transferQueueHeight,
    logPanelHeight,
    transferManuallyResized,
    logManuallyResized,
    resizingSection,
    startSectionResize,
    resetSectionHeight,
    ...transferLogSplit,
    hydrateFromSettings,
  };
}
