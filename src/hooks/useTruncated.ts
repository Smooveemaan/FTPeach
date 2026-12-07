import type { MutableRefObject } from 'react';
import { useLayoutEffect, useRef, useState } from 'react';

const observedElements = new Map<Element, () => void>();
let sharedObserver: ResizeObserver | null = null;
let sharedObserverCtor: typeof ResizeObserver | undefined;

function getSharedResizeObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === 'undefined') return null;
  if (!sharedObserver || sharedObserverCtor !== ResizeObserver) {
    sharedObserver?.disconnect();
    observedElements.clear();
    sharedObserverCtor = ResizeObserver;
    sharedObserver = new ResizeObserver((entries) => {
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          observedElements.get(entry.target)?.();
        }
      } else {
        for (const callback of observedElements.values()) callback();
      }
    });
  }
  return sharedObserver;
}

function unobserveElement(el: Element): void {
  observedElements.delete(el);
  if (!sharedObserver || sharedObserverCtor !== ResizeObserver) return;
  if (typeof sharedObserver.unobserve === 'function') {
    sharedObserver.unobserve(el);
  } else if (observedElements.size === 0) {
    sharedObserver.disconnect();
  }
}

function measureTruncated(el: HTMLElement): boolean {
  if (el.scrollWidth > el.clientWidth + 1) return true;
  // Integer scroll metrics miss fractional clipping. Measure text nodes
  // individually so header resize handles do not count as label content.
  const bounds = el.getBoundingClientRect();
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue;
    range.selectNodeContents(node);
    const textBounds = range.getBoundingClientRect();
    if (textBounds.width === 0) continue;
    // Range and element bounds may round differently (especially at a
    // fractional zoom). Ignore layout-unit noise, not a clipped pixel.
    const roundingTolerance = 0.05;
    if (
      textBounds.left < bounds.left - roundingTolerance ||
      textBounds.right > bounds.right + roundingTolerance
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Tracks whether an element's content actually overflows its box, so a
 * fade-out mask (see the `.truncated` CSS variants) only ever appears when
 * text is really being cut off, not on every fixed-width label.
 */
export function useTruncated<T extends HTMLElement = HTMLDivElement>(
  deps: readonly unknown[] = [],
): readonly [MutableRefObject<T | null>, boolean] {
  const ref = useRef<T | null>(null);
  const observedElRef = useRef<T | null>(null);
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const measuredThisCommitRef = useRef(false);
  const [truncated, setTruncated] = useState(false);

  // Sync singleton ResizeObserver membership whenever the ref'd node itself
  // mounts, unmounts, or swaps (e.g. toggling a column while its text is unchanged).
  // Guarded by observedElRef.current !== el so it only updates state when the node changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const el = ref.current;
    const needsSync = observedElRef.current !== el || (el !== null && !observedElements.has(el));
    if (!needsSync) return;
    if (observedElRef.current) unobserveElement(observedElRef.current);
    observedElRef.current = el;
    clearTimeout(resizeTimerRef.current);
    resizeTimerRef.current = undefined;
    if (!el) {
      setTruncated(false);
      return;
    }
    const observer = getSharedResizeObserver();
    if (observer) {
      // Measuring text ranges is cosmetic work; keep it out of each resize frame.
      // Content changes still run measureTruncated() immediately through the deps effect.
      observedElements.set(el, () => {
        clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = setTimeout(() => {
          resizeTimerRef.current = undefined;
          if (ref.current === el) setTruncated(measureTruncated(el));
        }, 100);
      });
      observer.observe(el);
    }
    measuredThisCommitRef.current = true;
    setTruncated(measureTruncated(el));
  });

  useLayoutEffect(() => {
    if (measuredThisCommitRef.current) {
      measuredThisCommitRef.current = false;
      return;
    }
    clearTimeout(resizeTimerRef.current);
    resizeTimerRef.current = undefined;
    const el = ref.current;
    if (!el) return;
    setTruncated(measureTruncated(el));
    // Re-checks on every caller-supplied dep in addition to the shared ResizeObserver,
    // which only fires on the element's own box size — not on content swaps
    // (e.g. a recycled virtualized row) that leave the box size unchanged.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useLayoutEffect(
    () => () => {
      clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = undefined;
      if (observedElRef.current) {
        unobserveElement(observedElRef.current);
        observedElRef.current = null;
      }
    },
    [],
  );

  return [ref, truncated] as const;
}
