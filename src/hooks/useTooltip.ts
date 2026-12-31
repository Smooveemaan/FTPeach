import { useEffect } from 'react';

const EDGE_MARGIN = 8;
const GAP = 8;
const SHOW_DELAY = 500;
// Brief grace window after leaving a visible tooltip so moving across a small
// gap to an adjacent toolbar button switches instantaneously without re-fading.
const WARM_SWITCH_WINDOW = 300;
const FLASH_DURATION = 2200;
const MAX_TOOLTIP_WIDTH = 400;

let tooltipEl: HTMLDivElement | null = null;
function ensureTooltipEl(): HTMLDivElement {
  if (tooltipEl) return tooltipEl;
  tooltipEl = document.createElement('div');
  tooltipEl.className = 'floating-tooltip';
  tooltipEl.setAttribute('role', 'tooltip');
  document.body.appendChild(tooltipEl);
  return tooltipEl;
}

function fitWidth(el: HTMLElement) {
  const cs = getComputedStyle(el);
  // Constant across every candidate width, so subtracting it out turns
  // "rendered height" into "line count" without hardcoding padding/border.
  const base =
    parseFloat(cs.paddingTop) +
    parseFloat(cs.paddingBottom) +
    parseFloat(cs.borderTopWidth) +
    parseFloat(cs.borderBottomWidth);

  // Measured from the window's edge: left where the last tooltip stood, near
  // the right edge of a narrow window, an auto width would wrap to the little
  // room left there, even for text that fits the window on one line.
  el.style.left = '0px';
  el.style.top = '0px';
  el.style.display = 'block';
  el.style.webkitLineClamp = 'unset';
  el.style.width = '';
  el.style.whiteSpace = 'nowrap';
  const naturalWidth = el.getBoundingClientRect().width;
  const lineHeight = el.getBoundingClientRect().height - base;
  el.style.whiteSpace = 'normal';

  const cap = Math.min(MAX_TOOLTIP_WIDTH, window.innerWidth - EDGE_MARGIN * 2);
  const linesAt = (w: number) => {
    el.style.width = `${w}px`;
    return Math.round((el.getBoundingClientRect().height - base) / lineHeight);
  };

  if (naturalWidth <= cap) {
    // Pinned, so moving it into place cannot rewrap it either.
    el.style.width = `${Math.ceil(naturalWidth)}px`;
  } else if (linesAt(cap) > 2) {
    // Even the cap can't fit two lines; leave it there and let the CSS
    // line-clamp take a third line and ellipsize the rest.
    el.style.width = `${cap}px`;
  } else {
    let lo = 1;
    let hi = Math.ceil(cap);
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (linesAt(mid) <= 2) hi = mid;
      else lo = mid + 1;
    }
    el.style.width = `${hi}px`;
  }

  el.style.display = '';
  el.style.webkitLineClamp = '';
}

function position(
  anchor: HTMLElement,
  text: string,
  preferBelow = false,
  cursorX: number | null = null,
) {
  const el = ensureTooltipEl();
  el.textContent = text;
  fitWidth(el);
  const rect = anchor.getBoundingClientRect();
  const vgroup = anchor.closest('[data-tooltip-vgroup]');
  const vrect = vgroup ? vgroup.getBoundingClientRect() : rect;
  const bubble = el.getBoundingClientRect();
  let top;
  if (preferBelow) {
    top = vrect.bottom + GAP;
    if (top + bubble.height > window.innerHeight - EDGE_MARGIN)
      top = vrect.top - GAP - bubble.height;
  } else {
    top = vrect.top - GAP - bubble.height;
    if (top < EDGE_MARGIN) top = vrect.bottom + GAP;
  }
  const centerX =
    cursorX == null
      ? rect.left + rect.width / 2
      : Math.min(Math.max(cursorX, rect.left), rect.right);
  let left = centerX - bubble.width / 2;
  left = Math.min(Math.max(left, EDGE_MARGIN), window.innerWidth - bubble.width - EDGE_MARGIN);
  el.style.top = `${top}px`;
  el.style.left = `${left}px`;
}

let hideTimer: ReturnType<typeof setTimeout> | null = null;
let dismissCleanup: (() => void) | null = null;
let cancelPendingShow: (() => void) | null = null;

function hideNow(clearInstant = true) {
  if (hideTimer != null) clearTimeout(hideTimer);
  hideTimer = null;
  if (dismissCleanup) {
    dismissCleanup();
    dismissCleanup = null;
  }
  if (tooltipEl) {
    tooltipEl.classList.remove('visible');
    if (clearInstant) tooltipEl.classList.remove('instant');
  }
}

export function flashTooltip(anchorEl: HTMLElement, text: string, duration = FLASH_DURATION) {
  // Cancel any scheduled hover/focus tooltip so it cannot overwrite the flash.
  cancelPendingShow?.();
  if (hideTimer != null) clearTimeout(hideTimer);
  if (dismissCleanup) {
    dismissCleanup();
    dismissCleanup = null;
  }
  const el = ensureTooltipEl();
  el.classList.toggle('instant', el.classList.contains('visible'));
  position(anchorEl, text, true);
  el.classList.add('visible');
  hideTimer = setTimeout(hideNow, duration);

  const onPointerDown = () => hideNow();
  document.addEventListener('mousedown', onPointerDown, true);
  dismissCleanup = () => document.removeEventListener('mousedown', onPointerDown, true);
}

function isSuppressed(anchor: HTMLElement): boolean {
  return (
    !!anchor.closest('[inert]') ||
    anchor.getAttribute('aria-expanded') === 'true' ||
    anchor.classList.contains('open')
  );
}

// Disabled controls do not dispatch mouseover/mousemove in Chromium/WebView2:
// pointer events fall through to their parent container instead. Only hit-test
// when the event target is such a container (or `document` in synthetic tests),
// so moving across ordinary content never forces `elementFromPoint`.
function mayCoverDisabledTooltip(target: EventTarget | null): boolean {
  if (target === document) return true;
  if (!(target instanceof Element)) return false;
  for (let child = target.firstElementChild; child; child = child.nextElementSibling) {
    if (child.hasAttribute('data-tooltip') && child.matches(':disabled')) return true;
  }
  return false;
}

function findDisabledAnchor(event: MouseEvent): HTMLElement | null {
  if (event.target instanceof Element) {
    const direct = event.target.closest<HTMLElement>(':disabled[data-tooltip]');
    if (direct) return direct;
  }
  if (!mayCoverDisabledTooltip(event.target)) return null;
  if (typeof document.elementFromPoint !== 'function') return null;
  const hit = document.elementFromPoint(event.clientX, event.clientY);
  return hit?.closest<HTMLElement>(':disabled[data-tooltip]') ?? null;
}

export function useTooltip(): void {
  useEffect(() => {
    ensureTooltipEl();
    let showTimer: ReturnType<typeof setTimeout> | null = null;
    let current: HTMLElement | null = null;
    let observing = false;
    // Only meaningful for mouse-driven hovers, not keyboard focus — reset to
    // null on focusin so a focused anchor falls back to dead-center.
    let hoverX: number | null = null;
    let blurredAnchor: HTMLElement | null = null;
    let hoverVisible = false;
    let warmUntil = 0;

    const observer = new MutationObserver(() => {
      if (!current) return;
      if (!current.isConnected || isSuppressed(current)) {
        hide();
        return;
      }
      if (tooltipEl?.classList.contains('visible')) {
        const text = current.getAttribute('data-tooltip');
        if (!text) {
          hide();
        } else if (tooltipEl.textContent !== text) {
          position(current, text, !!current.closest('[data-tooltip-below]'), hoverX);
        }
      }
    });

    const startObserving = () => {
      if (observing) return;
      observing = true;
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['inert', 'data-tooltip', 'aria-expanded'],
      });
    };

    const stopObserving = () => {
      if (!observing) return;
      observing = false;
      observer.disconnect();
    };

    const clearPending = () => {
      if (showTimer != null) clearTimeout(showTimer);
      showTimer = null;
      current = null;
      stopObserving();
    };

    const hide = (preserveWarm = false) => {
      if (preserveWarm && hoverVisible) {
        warmUntil = Date.now() + WARM_SWITCH_WINDOW;
      } else if (!preserveWarm) {
        warmUntil = 0;
      }
      hoverVisible = false;
      clearPending();
      hideNow(!preserveWarm);
    };

    cancelPendingShow = () => {
      hoverVisible = false;
      warmUntil = 0;
      clearPending();
    };

    const isDragging = () => document.body.classList.contains('resize-active');

    const showForAnchor = (anchor: HTMLElement, instant: boolean) => {
      if (isDragging()) {
        hide();
        return;
      }
      const text = anchor.getAttribute('data-tooltip');
      if (!text || !anchor.isConnected || isSuppressed(anchor)) {
        hide();
        return;
      }
      if (hideTimer != null) clearTimeout(hideTimer); // don't let a pending flashTooltip() hide us right after we show
      const el = ensureTooltipEl();
      // Set or clear `.instant` before `position()` flushes layout so cold
      // entrances always transition from opacity 0 over 90ms ease-out, while
      // warm switches snap at 0ms without re-fading.
      el.classList.toggle('instant', instant);
      position(anchor, text, !!anchor.closest('[data-tooltip-below]'), hoverX);
      el.classList.add('visible');
      hoverVisible = true;
    };

    const schedule = (anchor: HTMLElement, pointerX: number | null) => {
      const warm = hoverVisible || Date.now() <= warmUntil;
      if (warm) {
        clearPending();
        current = anchor;
        hoverX = pointerX;
        startObserving();
        showForAnchor(anchor, true);
        return;
      }
      hide();
      current = anchor;
      hoverX = pointerX;
      startObserving();
      showTimer = setTimeout(() => {
        showTimer = null;
        showForAnchor(anchor, false);
      }, SHOW_DELAY);
    };

    const show = (event: MouseEvent | FocusEvent) => {
      if (event.type === 'mouseover') {
        if ((event instanceof MouseEvent && event.buttons !== 0) || isDragging()) {
          hide();
          return;
        }
      }
      const direct =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>('[data-tooltip]')
          : null;
      const anchor =
        direct ??
        (event instanceof MouseEvent && event.type === 'mouseover'
          ? findDisabledAnchor(event)
          : null);
      if (!anchor || isSuppressed(anchor)) {
        if (event.type === 'mouseover' && current?.matches(':disabled')) hide(true);
        return;
      }
      if (event.type === 'focusin' && anchor === blurredAnchor) {
        blurredAnchor = null;
        current = anchor;
        return;
      }
      blurredAnchor = null;
      if (
        event.type === 'focusin' &&
        (!document.documentElement.hasAttribute('data-keyboard-navigation') ||
          !anchor.matches(':focus-visible'))
      )
        return;
      if (anchor === current) return;
      schedule(
        anchor,
        event instanceof MouseEvent && event.type === 'mouseover' ? event.clientX : null,
      );
    };

    const move = (event: MouseEvent) => {
      if (current) hoverX = event.clientX;
      if (event.buttons !== 0 || isDragging()) return;
      const disabledAnchor = findDisabledAnchor(event);
      if (disabledAnchor) {
        if (disabledAnchor !== current && !isSuppressed(disabledAnchor)) {
          schedule(disabledAnchor, event.clientX);
        }
      } else if (current?.matches(':disabled')) {
        hide(true);
      }
    };

    const leave = (event: MouseEvent | FocusEvent) => {
      if (current?.matches(':disabled')) {
        if (event.type === 'mouseout' && event.relatedTarget == null) hide(true);
        return;
      }
      const anchor =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>('[data-tooltip]')
          : null;
      if (!anchor || anchor !== current) return;
      const related = event.relatedTarget;
      if (related instanceof Node && anchor.contains(related)) return;
      hide(true);
    };

    const onPointerDown = () => hide();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ') {
        hide();
      }
    };
    const onViewportChange = () => {
      if (current || tooltipEl?.classList.contains('visible')) hide();
    };

    const onWindowBlur = () => {
      warmUntil = 0;
      blurredAnchor = document.activeElement?.closest<HTMLElement>('[data-tooltip]') ?? null;
    };
    const onWindowFocus = () => {
      if (blurredAnchor && document.activeElement !== blurredAnchor) blurredAnchor = null;
    };

    document.addEventListener('mouseover', show);
    document.addEventListener('focusin', show);
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseout', leave);
    document.addEventListener('focusout', leave);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('wheel', onViewportChange, { passive: true });
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('focus', onWindowFocus);

    return () => {
      if (cancelPendingShow === clearPending) cancelPendingShow = null;
      document.removeEventListener('mouseover', show);
      document.removeEventListener('focusin', show);
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseout', leave);
      document.removeEventListener('focusout', leave);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('scroll', onViewportChange, true);
      window.removeEventListener('wheel', onViewportChange);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('focus', onWindowFocus);
      observer.disconnect();
      hide();
    };
  }, []);
}
