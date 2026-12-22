import type { MouseEvent as ReactMouseEvent } from 'react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Icon from './Icon.tsx';
import { flashTooltip } from '../hooks/useTooltip.ts';
import { clipboard } from '../platform/clipboard.ts';
import { getInterfaceScale } from '../platform/interfaceScale.ts';
import type { ErrorStackItem } from '../shared/errorStack.ts';
import { prefersReducedMotion } from '../shared/reducedMotion.ts';

export interface StatusStripMessageProps {
  message?: string | undefined;
  items?: readonly ErrorStackItem[] | undefined;
  tone?: 'error' | 'notice';
  className?: string;
  formatTime?: ((timestamp: number) => string) | undefined;
  onDismiss?: (() => unknown) | undefined;
  onDismissItem?: ((id: number) => unknown) | undefined;
}

const DEFAULT_CLOCK_FORMATTER = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const defaultClockTime = (timestamp: number) => DEFAULT_CLOCK_FORMATTER.format(timestamp);

const DEFAULT_VISIBLE_LINES = 4;
const SINGLE_LINE_STRIP_HEIGHT_PX = 28;
const FALLBACK_LINE_HEIGHT_PX = 16;
const INLINE_GAP_PX = 8;
const MIN_INLINE_TEXT_WIDTH_PX = 180;
const STACK_HYSTERESIS_PX = 4;
/** Height of the docked 28px stacked action bar plus its 1px top border. */
const STACKED_ACTIONS_HEIGHT_PX = SINGLE_LINE_STRIP_HEIGHT_PX + 1;
/** Cap expanded strip height so the workspace/list above stays usable. */
const MAX_CONTAINER_HEIGHT_RATIO = 0.55;
const HEIGHT_ANIM_MS = 160;
const EASE_OUT_EXPO = 'cubic-bezier(0.16, 1, 0.3, 1)';
const HOST_CONTAINER_SELECTOR =
  '.site-manage-list-area, .site-manage-editor-area, .settings-panel-area, .pane-body, .app-shell';

function getLineHeight(scrollEl: HTMLElement): number {
  const parsed = parseFloat(getComputedStyle(scrollEl).lineHeight);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : FALLBACK_LINE_HEIGHT_PX;
}

/** Combined top+bottom sticky mask padding inside `.status-strip-error-scroll`. */
function getVerticalPadding(scrollEl: HTMLElement): number {
  const parsed = parseFloat(getComputedStyle(scrollEl).getPropertyValue('--strip-pad-y'));
  return Number.isFinite(parsed) && parsed > 0 ? parsed * 2 : 0;
}

function getMaxAllowedScrollHeight(
  stripEl: HTMLElement,
  defaultMax: number,
  stacked: boolean,
): number {
  const host = stripEl.closest(HOST_CONTAINER_SELECTOR);
  let containerHeight = host instanceof HTMLElement ? host.clientHeight : 0;
  // In the main window, cap against the workspace between panes and status bar
  // rather than the entire window (which includes titlebar, menu, tabs, toolbar).
  if (host instanceof HTMLElement && host.classList.contains('app-shell')) {
    const panesEl = host.querySelector<HTMLElement>('.panes');
    const statusEl = host.querySelector<HTMLElement>('.status-bar');
    if (panesEl && statusEl) {
      const workspaceHeight =
        statusEl.getBoundingClientRect().top - panesEl.getBoundingClientRect().top;
      if (workspaceHeight > 0) containerHeight = workspaceHeight;
    }
  }
  if (containerHeight <= 0) {
    let parent = stripEl.parentElement;
    while (parent && parent.clientHeight <= stripEl.offsetHeight + 40) {
      parent = parent.parentElement;
    }
    containerHeight = parent?.clientHeight || window.innerHeight || 0;
  }
  const reservedFooter = stacked ? STACKED_ACTIONS_HEIGHT_PX : 0;
  return Math.max(
    defaultMax,
    Math.floor(containerHeight * MAX_CONTAINER_HEIGHT_RATIO) - reservedFooter,
  );
}

function getMaxExpandedLines(
  stripEl: HTMLElement,
  scrollEl: HTMLElement,
  stacked: boolean,
): number {
  const lineHeight = getLineHeight(scrollEl);
  const padY = getVerticalPadding(scrollEl);
  const defaultMax = lineHeight * DEFAULT_VISIBLE_LINES + padY;
  const maxAllowed = getMaxAllowedScrollHeight(stripEl, defaultMax, stacked);
  const contentLines = Math.ceil((scrollEl.scrollHeight - padY - 0.5) / lineHeight);
  const allowedLines = Math.max(
    DEFAULT_VISIBLE_LINES,
    Math.floor((maxAllowed - padY) / lineHeight),
  );
  return Math.max(DEFAULT_VISIBLE_LINES, Math.min(contentLines, allowedLines));
}

function measureActionsNaturalWidth(actionsEl: HTMLElement, scale: number): number {
  let width = 0;
  for (const child of actionsEl.children) {
    if (child instanceof HTMLElement) width += child.getBoundingClientRect().width / scale;
  }
  for (const label of actionsEl.querySelectorAll<HTMLElement>('.strip-btn-label')) {
    const clipped = label.scrollWidth - label.clientWidth;
    if (clipped > 0) width += clipped;
  }
  return width;
}

function shouldStackActions(
  scrollEl: HTMLElement,
  innerEl: HTMLElement | null,
  textEl: HTMLElement | null,
  actionsEl: HTMLElement | null,
  activeText: string,
  hasActionButtons: boolean,
  currentlyStacked: boolean,
): boolean {
  if (!innerEl || !textEl || !actionsEl) return false;
  const innerStyle = getComputedStyle(innerEl);
  const padInline =
    (parseFloat(innerStyle.paddingLeft) || 0) + (parseFloat(innerStyle.paddingRight) || 0);
  const availWidth = innerEl.clientWidth - padInline;
  if (availWidth <= 0) return false;

  const scale = getInterfaceScale();
  const actionsWidth = measureActionsNaturalWidth(actionsEl, scale);
  if (actionsWidth <= 0) return false;

  let fitsOnOneLine = false;
  if (!activeText.includes('\n') && typeof document.createRange === 'function') {
    const range = document.createRange();
    range.selectNodeContents(textEl);
    const rects = range.getClientRects();
    const lineHeight = getLineHeight(scrollEl);
    let distinctLines = 0;
    let firstLineTop: number | null = null;
    for (let i = 0; i < rects.length; i++) {
      const rect = rects[i]!;
      if (rect.width === 0 && rect.height === 0) continue;
      if (firstLineTop === null) {
        firstLineTop = rect.top / scale;
        distinctLines = 1;
      } else if (Math.abs(rect.top / scale - firstLineTop) > lineHeight * 0.5) {
        distinctLines += 1;
      }
    }
    if (distinctLines <= 1) {
      const textWidth = range.getBoundingClientRect().width / scale;
      const threshold = currentlyStacked ? availWidth - STACK_HYSTERESIS_PX : availWidth;
      fitsOnOneLine = textWidth + INLINE_GAP_PX + actionsWidth <= threshold;
    }
  }

  if (fitsOnOneLine) return false;
  if (hasActionButtons) return true;
  const inlineTextBudget = availWidth - actionsWidth - INLINE_GAP_PX;
  const budgetThreshold = currentlyStacked
    ? MIN_INLINE_TEXT_WIDTH_PX + STACK_HYSTERESIS_PX
    : MIN_INLINE_TEXT_WIDTH_PX;
  return inlineTextBudget < budgetThreshold;
}

function getExpandedOverlap(scrollEl: HTMLElement, expandedHeight: number | null): number {
  if (expandedHeight === null) return 0;
  const defaultMax = getLineHeight(scrollEl) * DEFAULT_VISIBLE_LINES + getVerticalPadding(scrollEl);
  const visibleHeight = Math.min(expandedHeight, scrollEl.scrollHeight);
  return Math.max(0, Math.round(visibleHeight - defaultMax));
}

export default function StatusStripMessage({
  message,
  items,
  tone = 'error',
  className,
  formatTime,
  onDismiss,
  onDismissItem,
}: StatusStripMessageProps) {
  const { t } = useTranslation();
  const isError = tone === 'error';
  const resolvedItems = useMemo<readonly ErrorStackItem[]>(() => {
    if (items && items.length > 0) return items;
    if (message) return [{ id: 0, text: message }];
    return [];
  }, [items, message]);

  const stripRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const actionsRef = useRef<HTMLSpanElement>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const onDismissItemRef = useRef(onDismissItem);
  onDismissItemRef.current = onDismissItem;

  const [opening, setOpening] = useState(false);
  const [closing, setClosing] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [overflowsDefault, setOverflowsDefault] = useState(false);
  const [multiline, setMultiline] = useState(false);
  const [stacked, setStacked] = useState(false);
  // Remember expanded height per error item so paging away and back restores it.
  const [expandedHeightsById, setExpandedHeightsById] = useState<Record<number, number>>({});
  const [resizing, setResizing] = useState(false);

  const headItem = resolvedItems[0];
  const [lastHead, setLastHead] = useState<{ id: number; text: string } | null>(() =>
    headItem ? { id: headItem.id, text: headItem.text } : null,
  );

  // When a new error arrives on top of the stack (or single-message text changes),
  // jump cleanly to index 0 without flashing the strip.
  if (headItem && (headItem.id !== lastHead?.id || headItem.text !== lastHead.text)) {
    const replacedInPlace = headItem.id === lastHead?.id && headItem.text !== lastHead.text;
    setLastHead({ id: headItem.id, text: headItem.text });
    setActiveIndex(0);
    if (closing) setClosing(false);
    if (replacedInPlace && headItem.id in expandedHeightsById) {
      setExpandedHeightsById((prev) => {
        if (!(headItem.id in prev)) return prev;
        const next = { ...prev };
        delete next[headItem.id];
        return next;
      });
    }
  }

  // Prune saved heights for dismissed items so closed errors do not retain state.
  const hasStaleSavedHeights = Object.keys(expandedHeightsById).some(
    (key) => !resolvedItems.some((item) => item.id === Number(key)),
  );
  if (hasStaleSavedHeights) {
    const liveIds = new Set(resolvedItems.map((item) => item.id));
    setExpandedHeightsById((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([key]) => liveIds.has(Number(key)))),
    );
  }

  const clampedIndex = Math.min(activeIndex, Math.max(0, resolvedItems.length - 1));
  if (clampedIndex !== activeIndex) {
    setActiveIndex(clampedIndex);
  }

  const activeItem = resolvedItems[clampedIndex];
  const activeItemId = activeItem?.id ?? 0;
  const activeText = activeItem?.text ?? '';
  const activeTime =
    activeItem?.timestamp !== undefined
      ? (formatTime ?? defaultClockTime)(activeItem.timestamp)
      : null;
  const activeCopyText = activeTime ? `${activeTime} ${activeText}` : activeText;
  const activeItemKey = `${activeItemId}:${activeText}`;
  const hasActionButtons = Boolean(activeItem?.actions && activeItem.actions.length > 0);
  const activeActionsKey =
    activeItem?.actions?.map((action) => `${action.id}:${action.label}`).join('|') ?? '';
  const hasActiveItem = Boolean(activeItem);
  const expandedHeight = expandedHeightsById[activeItemId] ?? null;

  const activeItemIdRef = useRef(activeItemId);
  activeItemIdRef.current = activeItemId;
  const activeTextRef = useRef(activeText);
  activeTextRef.current = activeText;
  const hasActionButtonsRef = useRef(hasActionButtons);
  hasActionButtonsRef.current = hasActionButtons;
  const stackedRef = useRef(stacked);
  stackedRef.current = stacked;
  const expandedHeightRef = useRef<number | null>(null);
  expandedHeightRef.current = expandedHeight;

  const setActiveExpandedHeight = useCallback((nextHeight: number | null) => {
    const id = activeItemIdRef.current;
    setExpandedHeightsById((prev) => {
      if (nextHeight === null) {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      }
      if (prev[id] === nextHeight) return prev;
      return { ...prev, [id]: nextHeight };
    });
  }, []);

  const mountedRef = useRef(false);
  const pendingMountRef = useRef(false);
  const pendingFocusRef = useRef<{ action?: string; ariaLabel?: string } | null>(null);
  const prevHeightRef = useRef(0);
  const prevOverlapRef = useRef(0);
  const prevItemKeyRef = useRef(activeItemKey);
  const heightAnimRef = useRef<Animation | null>(null);
  const skipNextHeightAnimRef = useRef(false);
  const closingIdRef = useRef<number | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  const cancelHeightAnimation = useCallback((element: HTMLElement | null) => {
    const anim = heightAnimRef.current;
    if (anim) {
      heightAnimRef.current = null;
      anim.onfinish = null;
      anim.oncancel = null;
      anim.cancel();
    }
    element?.removeAttribute('data-height-animating');
  }, []);

  const applyOverlap = useCallback((element: HTMLElement, overlap: number) => {
    if (overlap > 0) {
      element.style.setProperty('--strip-overlap', `${-overlap}px`);
      element.setAttribute('data-expanded', 'true');
    } else {
      element.style.removeProperty('--strip-overlap');
      element.removeAttribute('data-expanded');
    }
  }, []);

  const measureOverflow = useCallback((): boolean => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return false;
    const defaultMax =
      getLineHeight(scrollEl) * DEFAULT_VISIBLE_LINES + getVerticalPadding(scrollEl);
    setOverflowsDefault(scrollEl.scrollHeight > defaultMax + 1);
    setMultiline(scrollEl.scrollHeight > SINGLE_LINE_STRIP_HEIGHT_PX + 1);
    const nextStacked = shouldStackActions(
      scrollEl,
      innerRef.current,
      textRef.current,
      actionsRef.current,
      activeTextRef.current,
      hasActionButtonsRef.current,
      stackedRef.current,
    );
    if (nextStacked !== stackedRef.current) {
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLElement && actionsRef.current?.contains(activeEl)) {
        const action = activeEl.getAttribute('data-action') ?? undefined;
        const ariaLabel = activeEl.getAttribute('aria-label') ?? undefined;
        if (action !== undefined || ariaLabel !== undefined) {
          pendingFocusRef.current = {
            ...(action !== undefined ? { action } : {}),
            ...(ariaLabel !== undefined ? { ariaLabel } : {}),
          };
        }
      }
      setStacked(nextStacked);
      return true;
    }
    return false;
  }, []);

  // Preserve keyboard focus when toggling between inline and stacked action containers.
  useLayoutEffect(() => {
    const target = pendingFocusRef.current;
    if (!target) return;
    pendingFocusRef.current = null;
    const actionsEl = actionsRef.current;
    if (!actionsEl) return;
    const match = [...actionsEl.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) =>
        (target.action !== undefined && btn.dataset.action === target.action) ||
        (target.ariaLabel !== undefined && btn.getAttribute('aria-label') === target.ariaLabel),
    );
    match?.focus({ preventScroll: true });
  }, [stacked]);

  const finishMountEntrance = useCallback((element: HTMLElement) => {
    const height = element.getBoundingClientRect().height || element.scrollHeight;
    prevHeightRef.current = height;
    prevOverlapRef.current = 0;
    pendingMountRef.current = false;
    mountedRef.current = true;
    if (height > 0 && !prefersReducedMotion()) {
      element.style.setProperty('--strip-height', `${height}px`);
      setOpening(true);
    }
  }, []);

  // Initial slide-up entrance animation when the strip mounts with content.
  useLayoutEffect(() => {
    const element = stripRef.current;
    if (!hasActiveItem || !element) {
      mountedRef.current = false;
      pendingMountRef.current = false;
      setStacked(false);
      return;
    }
    if (measureOverflow()) {
      // Wait for the synchronous re-render with the final stacked geometry before
      // capturing --strip-height and starting the entrance animation.
      pendingMountRef.current = true;
    } else {
      finishMountEntrance(element);
    }
    return () => {
      mountedRef.current = false;
      pendingMountRef.current = false;
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
      cancelHeightAnimation(element);
    };
  }, [cancelHeightAnimation, finishMountEntrance, hasActiveItem, measureOverflow]);

  // Smoothly animate height (and upward overlap when expanded beyond 4 lines)
  // when switching errors, stacking a new error, closing one of multiple errors,
  // or expanding/collapsing. Keeping height + margin-top equal to the docked
  // 4-line footprint prevents expanded errors from crushing LOG / TRANSFERS.
  const showPager = resolvedItems.length > 1;
  useLayoutEffect(() => {
    const element = stripRef.current;
    const scrollEl = scrollRef.current;
    if (!element || !scrollEl) return;
    if (!mountedRef.current) {
      if (pendingMountRef.current && !measureOverflow()) {
        finishMountEntrance(element);
      }
      return;
    }

    const itemChanged = prevItemKeyRef.current !== activeItemKey;
    prevItemKeyRef.current = activeItemKey;
    if (itemChanged) scrollEl.scrollTop = 0;

    if (measureOverflow()) {
      // Re-run after the synchronous re-render so the height animation runs once
      // from the true previous height to the final stacked/inline height.
      return;
    }

    // If the viewport shrank while viewing another error, clamp the restored
    // height before measuring/animating so it never exceeds the current cap.
    if (expandedHeight !== null && !resizing) {
      const lineHeight = getLineHeight(scrollEl);
      const padY = getVerticalPadding(scrollEl);
      const maxLines = getMaxExpandedLines(element, scrollEl, stackedRef.current);
      const maxHeight = Math.round(maxLines * lineHeight + padY);
      if (expandedHeight > maxHeight) {
        setActiveExpandedHeight(maxLines <= DEFAULT_VISIBLE_LINES ? null : maxHeight);
        return;
      }
    }

    let fromHeight = prevHeightRef.current;
    let fromOverlap = prevOverlapRef.current;
    if (heightAnimRef.current) {
      fromHeight = element.getBoundingClientRect().height;
      const liveMarginTop = parseFloat(getComputedStyle(element).marginTop);
      fromOverlap = Number.isFinite(liveMarginTop) ? Math.max(0, -liveMarginTop) : fromOverlap;
      cancelHeightAnimation(element);
    } else if (opening) {
      // A second error arrived before the entrance animation finished: take over
      // seamlessly from the current in-flight height.
      fromHeight = element.getBoundingClientRect().height;
      fromOverlap = 0;
      element.classList.remove('is-opening');
      setOpening(false);
    }

    const toOverlap = getExpandedOverlap(scrollEl, expandedHeight);
    applyOverlap(element, toOverlap);

    const toHeight = element.getBoundingClientRect().height;
    prevHeightRef.current = toHeight;
    prevOverlapRef.current = toOverlap;

    const shouldSkip = skipNextHeightAnimRef.current || closing || resizing;
    skipNextHeightAnimRef.current = false;

    if (
      shouldSkip ||
      fromHeight <= 0 ||
      (Math.abs(toHeight - fromHeight) <= 1 && Math.abs(toOverlap - fromOverlap) <= 1) ||
      prefersReducedMotion() ||
      typeof element.animate !== 'function'
    ) {
      return;
    }

    // Keep elevated z-index while gliding back down from an expanded state.
    if (fromOverlap > 0 && toOverlap === 0) {
      element.setAttribute('data-expanded', 'true');
    }
    // Use a data attribute rather than classList so React className updates
    // (e.g. clearing is-opening) never strip the flag mid-animation.
    element.setAttribute('data-height-animating', 'true');
    const anim = element.animate(
      [
        { height: `${fromHeight}px`, marginTop: `${-fromOverlap}px` },
        { height: `${toHeight}px`, marginTop: `${-toOverlap}px` },
      ],
      {
        duration: HEIGHT_ANIM_MS,
        easing: EASE_OUT_EXPO,
      },
    );
    heightAnimRef.current = anim;
    const cleanup = () => {
      if (heightAnimRef.current !== anim) return;
      heightAnimRef.current = null;
      element.removeAttribute('data-height-animating');
      if (toOverlap === 0) element.removeAttribute('data-expanded');
    };
    anim.onfinish = cleanup;
    anim.oncancel = cleanup;
    // `opening` / `closing` / `resizing` are read as current guards, not triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeActionsKey,
    activeItemKey,
    activeTime,
    applyOverlap,
    cancelHeightAnimation,
    expandedHeight,
    finishMountEntrance,
    measureOverflow,
    setActiveExpandedHeight,
    showPager,
    stacked,
  ]);

  // Keep overflow state, cached height, and expanded cap accurate when the viewport resizes.
  useEffect(() => {
    if (!hasActiveItem) return;
    const scrollEl = scrollRef.current;
    const stripEl = stripRef.current;
    const innerEl = innerRef.current;
    if (!scrollEl || !stripEl || typeof ResizeObserver !== 'function') return;
    const hostEl = stripEl.closest(HOST_CONTAINER_SELECTOR);
    const syncLayout = () => {
      if (measureOverflow()) return;
      if (!heightAnimRef.current && !opening && !closing) {
        prevHeightRef.current = stripEl.getBoundingClientRect().height;
        const nextOverlap = getExpandedOverlap(scrollEl, expandedHeightRef.current);
        prevOverlapRef.current = nextOverlap;
        applyOverlap(stripEl, nextOverlap);
      }
      if (expandedHeightRef.current !== null && !resizing) {
        const lineHeight = getLineHeight(scrollEl);
        const padY = getVerticalPadding(scrollEl);
        const maxLines = getMaxExpandedLines(stripEl, scrollEl, stackedRef.current);
        const maxHeight = Math.round(maxLines * lineHeight + padY);
        if (expandedHeightRef.current > maxHeight) {
          setActiveExpandedHeight(maxLines <= DEFAULT_VISIBLE_LINES ? null : maxHeight);
        }
      }
    };
    const observer = new ResizeObserver(syncLayout);
    observer.observe(scrollEl);
    if (innerEl) observer.observe(innerEl);
    if (hostEl instanceof HTMLElement) observer.observe(hostEl);
    return () => observer.disconnect();
  }, [
    applyOverlap,
    closing,
    hasActiveItem,
    measureOverflow,
    opening,
    resizing,
    setActiveExpandedHeight,
  ]);

  // Collapse-out animation when dismissing the last remaining error.
  useEffect(() => {
    if (!closing) return;
    const finishDismiss = () => {
      const id = closingIdRef.current;
      if (onDismissItemRef.current && id !== null) {
        onDismissItemRef.current(id);
      } else {
        onDismissRef.current?.();
      }
    };
    const element = stripRef.current;
    if (!element || typeof element.getAnimations !== 'function') {
      finishDismiss();
      return;
    }
    const animations = element.getAnimations();
    if (animations.length === 0) {
      finishDismiss();
      return;
    }
    let cancelled = false;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (!cancelled) finishDismiss();
    });
    return () => {
      cancelled = true;
    };
  }, [closing]);

  const startResize = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || closing) return;
    const stripEl = stripRef.current;
    const scrollEl = scrollRef.current;
    if (!stripEl || !scrollEl) return;
    event.preventDefault();

    resizeCleanupRef.current?.();
    cancelHeightAnimation(stripEl);

    const scale = getInterfaceScale();
    const startY = event.clientY / scale;
    const startHeight = scrollEl.getBoundingClientRect().height;
    const lineHeight = getLineHeight(scrollEl);
    const padY = getVerticalPadding(scrollEl);
    const defaultMax = lineHeight * DEFAULT_VISIBLE_LINES + padY;
    const maxLines = getMaxExpandedLines(stripEl, scrollEl, stackedRef.current);
    const maxHeight = Math.round(maxLines * lineHeight + padY);
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    setResizing(true);

    const onMove = (moveEvent: MouseEvent) => {
      const deltaY = startY - moveEvent.clientY / getInterfaceScale();
      const targetHeight = Math.round(startHeight + deltaY);
      const nextHeight = targetHeight <= defaultMax ? null : Math.min(maxHeight, targetHeight);
      if (nextHeight !== expandedHeightRef.current) {
        skipNextHeightAnimRef.current = true;
        setActiveExpandedHeight(nextHeight);
      }
    };

    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      resizeCleanupRef.current = null;
    };

    const onUp = () => {
      cleanup();
      setResizing(false);
    };

    resizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
  };

  const toggleExpanded = () => {
    const stripEl = stripRef.current;
    const scrollEl = scrollRef.current;
    if (!stripEl || !scrollEl || closing) return;
    if (expandedHeight !== null) {
      setActiveExpandedHeight(null);
      return;
    }
    const lineHeight = getLineHeight(scrollEl);
    const padY = getVerticalPadding(scrollEl);
    const maxLines = getMaxExpandedLines(stripEl, scrollEl, stackedRef.current);
    if (maxLines > DEFAULT_VISIBLE_LINES) {
      setActiveExpandedHeight(Math.round(maxLines * lineHeight + padY));
    }
  };

  const stepActive = (delta: -1 | 1) => {
    if (closing || resolvedItems.length <= 1) return;
    setActiveIndex((clampedIndex + delta + resolvedItems.length) % resolvedItems.length);
  };

  const requestDismiss = () => {
    if (closing || !activeItem) return;
    if (resolvedItems.length > 1 && onDismissItemRef.current) {
      onDismissItemRef.current(activeItem.id);
      return;
    }
    const element = stripRef.current;
    const scrollEl = scrollRef.current;
    if (element) {
      cancelHeightAnimation(element);
      const height = element.getBoundingClientRect().height || element.scrollHeight;
      if (height > 0) element.style.setProperty('--strip-height', `${height}px`);
      const overlap = scrollEl ? getExpandedOverlap(scrollEl, expandedHeightRef.current) : 0;
      element.style.setProperty('--strip-overlap', `${-overlap}px`);
    }
    closingIdRef.current = activeItem.id;
    setOpening(false);
    setClosing(true);
  };

  if (!activeItem) return null;

  const total = resolvedItems.length;
  const canResize = overflowsDefault;
  const scrollStyle = expandedHeight !== null ? { maxHeight: `${expandedHeight}px` } : undefined;
  const actionsNode = (
    <span ref={actionsRef} className="strip-actions status-strip-error-actions">
      {activeItem.actions?.map((action) => (
        <span key={action.id} className="strip-group">
          <button
            type="button"
            className="btn strip-btn status-strip-error-action-btn"
            data-action={action.id}
            data-tooltip={action.tooltip}
            disabled={closing}
            onClick={action.onClick}
          >
            {action.icon && <Icon name={action.icon} size={12} />}
            <span className="strip-btn-label">{action.label}</span>
          </button>
        </span>
      ))}
      {showPager && (
        <span className="strip-group status-strip-error-pager">
          <button
            type="button"
            className="btn strip-btn strip-btn-icon status-strip-error-btn"
            aria-label={t('common.previous')}
            data-tooltip={t('common.previous')}
            disabled={closing}
            onClick={() => stepActive(-1)}
          >
            <Icon name="chevronLeft" size={12} />
          </button>
          <span className="status-strip-error-count">
            {clampedIndex + 1}/{total}
          </span>
          <button
            type="button"
            className="btn strip-btn strip-btn-icon status-strip-error-btn"
            aria-label={t('common.next')}
            data-tooltip={t('common.next')}
            disabled={closing}
            onClick={() => stepActive(1)}
          >
            <Icon name="chevronRight" size={12} />
          </button>
        </span>
      )}
      <span className="strip-group">
        <button
          type="button"
          className="btn strip-btn strip-btn-icon status-strip-error-btn"
          aria-label={t('common.copy')}
          aria-disabled={closing || undefined}
          data-tooltip={t('common.copy')}
          onClick={(event) => {
            if (closing) return;
            const anchor = event.currentTarget;
            void clipboard.writeText(activeCopyText).then(
              () => {
                if (anchor.isConnected) flashTooltip(anchor, t('logPanel.copiedTooltip'));
              },
              () => {
                if (anchor.isConnected) flashTooltip(anchor, t('logPanel.copyFailedTooltip'));
              },
            );
          }}
        >
          <Icon name="copy" size={12} />
        </button>
        <button
          type="button"
          className="btn strip-btn strip-btn-icon strip-btn-danger status-strip-error-btn is-close"
          aria-label={t('common.close')}
          aria-disabled={closing || undefined}
          data-tooltip={t('common.close')}
          onClick={requestDismiss}
        >
          <Icon name="windowClose" size={12} />
        </button>
      </span>
    </span>
  );

  return (
    <div
      ref={stripRef}
      className={`status-strip-error is-${tone}${opening ? ' is-opening' : ''}${closing ? ' is-closing' : ''}${resizing ? ' is-resizing' : ''}${className ? ` ${className}` : ''}`}
      data-multiline={multiline ? 'true' : undefined}
      data-stacked={stacked ? 'true' : undefined}
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget && opening) {
          setOpening(false);
          if (stripRef.current) {
            prevHeightRef.current = stripRef.current.getBoundingClientRect().height;
          }
        }
      }}
    >
      {canResize && (
        <div
          className={`status-strip-resizer${resizing ? ' dragging' : ''}`}
          onMouseDown={startResize}
          onDoubleClick={toggleExpanded}
          data-tooltip={t('resize.height')}
        />
      )}
      <div className="status-strip-error-body">
        <div ref={scrollRef} className="status-strip-error-scroll" style={scrollStyle}>
          <div ref={innerRef} className="status-strip-error-inner">
            <div className="status-strip-error-text-slot">
              <span
                ref={textRef}
                className={`status-strip-error-text${isError ? ' conn-error' : ''}`}
              >
                {/* A real space, not a margin, so copied/selected text keeps it. */}
                {activeTime && (
                  <>
                    <bdi className="status-strip-error-time">{activeTime}</bdi>{' '}
                  </>
                )}
                {activeText}
              </span>
            </div>
            {!stacked && actionsNode}
          </div>
        </div>
        {stacked && actionsNode}
      </div>
    </div>
  );
}
