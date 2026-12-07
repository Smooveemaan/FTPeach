import { getInterfaceScale } from './interfaceScale.ts';

// Unified overlay scrollbar manager: native scrollbars are hidden so they never
// consume layout width, shift content, or clip row backgrounds/dividers. One
// lightweight pair of fixed overlay tracks renders over the active container's
// edge while scrolling or hovering that edge.
const TRACK_SIZE_PX = 8;
const TRACK_END_INSET_PX = 4;
const EDGE_HIT_PX = 12;
const MIN_THUMB_PX = 20;
const IDLE_HIDE_MS = 700;

interface ScrollMetrics {
  canScrollY: boolean;
  canScrollX: boolean;
  rtl: boolean;
}

function isScrollableOverflow(value: string): boolean {
  return value === 'auto' || value === 'scroll';
}

function measureScrollable(element: Element): ScrollMetrics | null {
  if (element === document.documentElement || element === document.body) return null;
  if (element.classList.contains('tab-strip-scroll') || element.hasAttribute('data-no-scrollbar')) {
    return null;
  }
  const overflowsY = element.scrollHeight - element.clientHeight > 1;
  const overflowsX = element.scrollWidth - element.clientWidth > 1;
  if (!overflowsY && !overflowsX) return null;
  const style = getComputedStyle(element);
  const canScrollY = overflowsY && isScrollableOverflow(style.overflowY);
  const canScrollX = overflowsX && isScrollableOverflow(style.overflowX);
  if (!canScrollY && !canScrollX) return null;
  return { canScrollY, canScrollX, rtl: style.direction === 'rtl' };
}

function findScrollable(
  node: EventTarget | null,
): { element: Element; metrics: ScrollMetrics } | null {
  let current = node instanceof Element ? node : null;
  while (current && current !== document.documentElement) {
    const metrics = measureScrollable(current);
    if (metrics) return { element: current, metrics };
    current = current.parentElement;
  }
  return null;
}

function hitAxis(
  element: Element,
  metrics: ScrollMetrics,
  clientX: number,
  clientY: number,
): { y: boolean; x: boolean } {
  const rect = element.getBoundingClientRect();
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) {
    return { y: false, x: false };
  }
  const y =
    metrics.canScrollY &&
    (metrics.rtl ? clientX <= rect.left + EDGE_HIT_PX : clientX >= rect.right - EDGE_HIT_PX);
  const x = metrics.canScrollX && clientY >= rect.bottom - EDGE_HIT_PX;
  return { y, x };
}

function createTrack(axis: 'vertical' | 'horizontal') {
  const track = document.createElement('div');
  track.className = `app-scrollbar is-${axis}`;
  track.setAttribute('aria-hidden', 'true');
  const thumb = document.createElement('div');
  thumb.className = 'app-scrollbar-thumb';
  track.appendChild(thumb);
  return { track, thumb };
}

export function installScrollActivity() {
  const vertical = createTrack('vertical');
  const horizontal = createTrack('horizontal');
  let mounted = false;

  const ensureMounted = () => {
    if (mounted) return;
    document.body.append(vertical.track, horizontal.track);
    mounted = true;
  };

  let activeEl: Element | null = null;
  let activeMetrics: ScrollMetrics | null = null;
  let trackedEl: Element | null = null;
  let trackedMetrics: ScrollMetrics | null = null;
  let scrolling = false;
  let hoverY = false;
  let hoverX = false;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let mutationSyncRafId: number | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let domObserver: MutationObserver | null = null;
  let watchingDom = false;

  let drag: {
    axis: 'vertical' | 'horizontal';
    element: Element;
    rtl: boolean;
    pointerId: number;
    startClient: number;
    startScroll: number;
    scrollPerPixel: number;
  } | null = null;

  const isOverlayTarget = (target: EventTarget | null): boolean =>
    target instanceof Node &&
    (vertical.track.contains(target) || horizontal.track.contains(target));

  const cancelMutationSync = () => {
    if (mutationSyncRafId !== null) {
      cancelAnimationFrame(mutationSyncRafId);
      mutationSyncRafId = null;
    }
  };

  const scheduleMutationSync = () => {
    if (mutationSyncRafId !== null || typeof requestAnimationFrame !== 'function') return;
    mutationSyncRafId = requestAnimationFrame(() => {
      mutationSyncRafId = null;
      render();
    });
  };

  const stopDomObserver = () => {
    cancelMutationSync();
    if (!watchingDom) return;
    domObserver?.disconnect();
    watchingDom = false;
  };

  const watchDom = () => {
    if (watchingDom || typeof MutationObserver === 'undefined') return;
    domObserver ??= new MutationObserver(() => {
      if (!activeEl) return;
      if (!activeEl.isConnected) {
        render();
      } else {
        // Content or sibling banner mutations can shift position or scrollHeight
        // without changing activeEl's border-box size; coalesce a single re-sync.
        scheduleMutationSync();
      }
    });
    domObserver.observe(document.body, { childList: true, subtree: true });
    watchingDom = true;
  };

  const hideTracks = () => {
    stopDomObserver();
    vertical.track.classList.remove('is-visible', 'is-dragging');
    horizontal.track.classList.remove('is-visible', 'is-dragging');
  };

  const render = () => {
    if (!activeEl || !activeEl.isConnected) {
      resizeObserver?.disconnect();
      activeEl = null;
      activeMetrics = null;
      scrolling = false;
      hoverY = false;
      hoverX = false;
      drag = null;
      hideTracks();
      return;
    }

    const metrics = measureScrollable(activeEl);
    activeMetrics = metrics;
    if (!metrics) {
      hideTracks();
      return;
    }

    const showY =
      metrics.canScrollY && (scrolling || hoverY || (drag !== null && drag.axis === 'vertical'));
    const showX =
      metrics.canScrollX && (scrolling || hoverX || (drag !== null && drag.axis === 'horizontal'));

    if (!showY && !showX) {
      hideTracks();
      return;
    }

    ensureMounted();
    const scale = getInterfaceScale();
    const rect = activeEl.getBoundingClientRect();
    const left = rect.left / scale + activeEl.clientLeft;
    const top = rect.top / scale + activeEl.clientTop;
    const width = activeEl.clientWidth || rect.width / scale;
    const height = activeEl.clientHeight || rect.height / scale;
    const right = left + width;
    const bottom = top + height;

    if (showY) {
      const endInset = metrics.canScrollX ? TRACK_SIZE_PX : TRACK_END_INSET_PX;
      const trackHeight = Math.max(0, height - TRACK_END_INSET_PX - endInset);
      const maxScroll = Math.max(1, activeEl.scrollHeight - activeEl.clientHeight);
      const ratio = activeEl.clientHeight / activeEl.scrollHeight;
      const thumbHeight = Math.max(
        MIN_THUMB_PX,
        Math.min(trackHeight, Math.round(trackHeight * ratio)),
      );
      const travel = Math.max(0, trackHeight - thumbHeight);
      const offset = Math.round(Math.min(1, Math.max(0, activeEl.scrollTop / maxScroll)) * travel);

      vertical.track.style.top = `${top + TRACK_END_INSET_PX}px`;
      vertical.track.style.left = `${metrics.rtl ? left : right - TRACK_SIZE_PX}px`;
      vertical.track.style.width = `${TRACK_SIZE_PX}px`;
      vertical.track.style.height = `${trackHeight}px`;
      vertical.thumb.style.height = `${thumbHeight}px`;
      vertical.thumb.style.transform = `translateY(${offset}px)`;
      vertical.track.classList.add('is-visible');
    } else {
      vertical.track.classList.remove('is-visible');
    }

    if (showX) {
      const startInset = metrics.rtl && metrics.canScrollY ? TRACK_SIZE_PX : TRACK_END_INSET_PX;
      const endInset = !metrics.rtl && metrics.canScrollY ? TRACK_SIZE_PX : TRACK_END_INSET_PX;
      const trackWidth = Math.max(0, width - startInset - endInset);
      const maxScroll = Math.max(1, activeEl.scrollWidth - activeEl.clientWidth);
      const ratio = activeEl.clientWidth / activeEl.scrollWidth;
      const thumbWidth = Math.max(
        MIN_THUMB_PX,
        Math.min(trackWidth, Math.round(trackWidth * ratio)),
      );
      const travel = Math.max(0, trackWidth - thumbWidth);
      const scrollFraction = Math.min(1, Math.max(0, Math.abs(activeEl.scrollLeft) / maxScroll));
      const offset = Math.round((metrics.rtl ? 1 - scrollFraction : scrollFraction) * travel);

      horizontal.track.style.top = `${bottom - TRACK_SIZE_PX}px`;
      horizontal.track.style.left = `${left + startInset}px`;
      horizontal.track.style.width = `${trackWidth}px`;
      horizontal.track.style.height = `${TRACK_SIZE_PX}px`;
      horizontal.thumb.style.width = `${thumbWidth}px`;
      horizontal.thumb.style.transform = `translateX(${offset}px)`;
      horizontal.track.classList.add('is-visible');
    } else {
      horizontal.track.classList.remove('is-visible');
    }

    watchDom();
  };

  const setActive = (element: Element | null, metrics: ScrollMetrics | null) => {
    if (activeEl !== element) {
      resizeObserver?.disconnect();
      activeEl = element;
      activeMetrics = metrics;
      if (activeEl && typeof ResizeObserver !== 'undefined') {
        resizeObserver ??= new ResizeObserver(render);
        resizeObserver.observe(activeEl);
      }
    } else {
      activeMetrics = metrics;
    }
  };

  const scheduleScrollHide = () => {
    if (hideTimer !== null) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      scrolling = false;
      render();
    }, IDLE_HIDE_MS);
  };

  const onScroll = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const metrics = measureScrollable(target);
    if (!metrics) return;
    if (activeEl !== target) {
      hoverY = false;
      hoverX = false;
    }
    setActive(target, metrics);
    scrolling = true;
    render();
    scheduleScrollHide();
  };

  const syncHoverAt = (clientX: number, clientY: number) => {
    if (drag) return;
    if (!trackedEl || !trackedEl.isConnected) {
      trackedEl = null;
      trackedMetrics = null;
      if (hoverY || hoverX) {
        hoverY = false;
        hoverX = false;
        render();
      }
      return;
    }
    const metrics = trackedMetrics ?? measureScrollable(trackedEl);
    if (!metrics) {
      if (hoverY || hoverX) {
        hoverY = false;
        hoverX = false;
        render();
      }
      return;
    }
    const hit = hitAxis(trackedEl, metrics, clientX, clientY);
    if (hit.y || hit.x) {
      if (activeEl !== trackedEl) scrolling = false;
      setActive(trackedEl, metrics);
      if (hoverY !== hit.y || hoverX !== hit.x) {
        hoverY = hit.y;
        hoverX = hit.x;
        render();
      }
    } else if (hoverY || hoverX) {
      hoverY = false;
      hoverX = false;
      render();
    }
  };

  const onPointerOver = (event: PointerEvent) => {
    if (drag) return;
    if (isOverlayTarget(event.target)) {
      if (activeEl) {
        hoverY = vertical.track.contains(event.target as Node);
        hoverX = horizontal.track.contains(event.target as Node);
        render();
      }
      return;
    }
    const found = findScrollable(event.target);
    trackedEl = found?.element ?? null;
    trackedMetrics = found?.metrics ?? null;
    syncHoverAt(event.clientX, event.clientY);
  };

  const onPointerMove = (event: PointerEvent) => {
    if (drag) {
      const delta = (drag.axis === 'vertical' ? event.clientY : event.clientX) - drag.startClient;
      const scale = getInterfaceScale();
      const scrollDelta = (delta / scale) * drag.scrollPerPixel;
      if (drag.axis === 'vertical') {
        drag.element.scrollTop = drag.startScroll + scrollDelta;
      } else {
        drag.element.scrollLeft = drag.startScroll + scrollDelta;
      }
      render();
      return;
    }
    if (isOverlayTarget(event.target)) return;
    syncHoverAt(event.clientX, event.clientY);
  };

  const endDrag = (event?: PointerEvent) => {
    if (!drag) return;
    const track = drag.axis === 'vertical' ? vertical.track : horizontal.track;
    track.classList.remove('is-dragging');
    if (
      event &&
      typeof track.hasPointerCapture === 'function' &&
      track.hasPointerCapture(drag.pointerId)
    ) {
      track.releasePointerCapture(drag.pointerId);
    }
    drag = null;
    if (event && !isOverlayTarget(event.target)) {
      hoverY = false;
      hoverX = false;
    }
    render();
  };

  const bindTrack = (
    axis: 'vertical' | 'horizontal',
    parts: { track: HTMLDivElement; thumb: HTMLDivElement },
  ) => {
    const onMouseDown = (event: MouseEvent) => {
      // Keep open dropdowns and file selections intact when grabbing a scrollbar.
      event.preventDefault();
      event.stopPropagation();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || !activeEl || !activeMetrics) return;
      event.preventDefault();
      event.stopPropagation();

      const scale = getInterfaceScale();
      const trackRect = parts.track.getBoundingClientRect();
      const thumbRect = parts.thumb.getBoundingClientRect();
      const isVertical = axis === 'vertical';
      const trackSpan = (isVertical ? trackRect.height : trackRect.width) / scale;
      const thumbSpan = (isVertical ? thumbRect.height : thumbRect.width) / scale;
      const travel = Math.max(1, trackSpan - thumbSpan);
      const maxScroll = isVertical
        ? Math.max(0, activeEl.scrollHeight - activeEl.clientHeight)
        : Math.max(0, activeEl.scrollWidth - activeEl.clientWidth);
      const scrollPerPixel = maxScroll / travel;

      // Clicking the track outside the thumb jumps there before starting the drag.
      if (event.target === parts.track) {
        const clickPos = isVertical
          ? (event.clientY - trackRect.top) / scale
          : (event.clientX - trackRect.left) / scale;
        const targetOffset = Math.min(travel, Math.max(0, clickPos - thumbSpan / 2));
        const fraction = targetOffset / travel;
        if (isVertical) {
          activeEl.scrollTop = fraction * maxScroll;
        } else {
          activeEl.scrollLeft = activeMetrics.rtl
            ? -(1 - fraction) * maxScroll
            : fraction * maxScroll;
        }
        render();
      }

      drag = {
        axis,
        element: activeEl,
        rtl: activeMetrics.rtl,
        pointerId: event.pointerId,
        startClient: isVertical ? event.clientY : event.clientX,
        startScroll: isVertical ? activeEl.scrollTop : activeEl.scrollLeft,
        scrollPerPixel,
      };
      parts.track.classList.add('is-dragging');
      if (typeof parts.track.setPointerCapture === 'function')
        parts.track.setPointerCapture(event.pointerId);
    };
    const onTrackLeave = (event: PointerEvent) => {
      if (drag) return;
      if (axis === 'vertical') hoverY = false;
      else hoverX = false;
      syncHoverAt(event.clientX, event.clientY);
      render();
    };
    parts.track.addEventListener('mousedown', onMouseDown);
    parts.track.addEventListener('pointerdown', onPointerDown);
    parts.track.addEventListener('pointerleave', onTrackLeave);
    return () => {
      parts.track.removeEventListener('mousedown', onMouseDown);
      parts.track.removeEventListener('pointerdown', onPointerDown);
      parts.track.removeEventListener('pointerleave', onTrackLeave);
    };
  };

  const unbindV = bindTrack('vertical', vertical);
  const unbindH = bindTrack('horizontal', horizontal);

  const onWindowBlur = () => {
    endDrag();
    trackedEl = null;
    trackedMetrics = null;
    hoverY = false;
    hoverX = false;
    render();
  };

  const onDocLeave = () => {
    if (drag) return;
    trackedEl = null;
    trackedMetrics = null;
    hoverY = false;
    hoverX = false;
    render();
  };

  const onWindowResize = () => render();

  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  document.addEventListener('pointerover', onPointerOver, { capture: true, passive: true });
  document.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
  window.addEventListener('pointerup', endDrag, true);
  window.addEventListener('pointercancel', endDrag, true);
  document.documentElement.addEventListener('pointerleave', onDocLeave, { passive: true });
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('resize', onWindowResize);

  return () => {
    document.removeEventListener('scroll', onScroll, true);
    document.removeEventListener('pointerover', onPointerOver, true);
    document.removeEventListener('pointermove', onPointerMove, true);
    window.removeEventListener('pointerup', endDrag, true);
    window.removeEventListener('pointercancel', endDrag, true);
    document.documentElement.removeEventListener('pointerleave', onDocLeave);
    window.removeEventListener('blur', onWindowBlur);
    window.removeEventListener('resize', onWindowResize);
    unbindV();
    unbindH();
    resizeObserver?.disconnect();
    stopDomObserver();
    if (hideTimer !== null) clearTimeout(hideTimer);
    vertical.track.remove();
    horizontal.track.remove();
  };
}
