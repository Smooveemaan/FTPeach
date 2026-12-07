import { useLayoutEffect, useRef } from 'react';
import type { FocusEvent, KeyboardEvent, RefObject } from 'react';

export interface RovingTabIndexHandlers {
  onFocusCapture: (event: FocusEvent<HTMLElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

/**
 * Keeps a horizontal bar of buttons at a single Tab stop and moves focus
 * across enabled items with ArrowLeft/ArrowRight (RTL-aware), Home and End.
 */
export function useRovingTabIndex(
  containerRef: RefObject<HTMLElement | null>,
  selector: string,
  enabled = true,
): RovingTabIndexHandlers {
  const activeRef = useRef<HTMLButtonElement | null>(null);

  const queryButtons = () => {
    const container = containerRef.current;
    if (!container) return { all: [] as HTMLButtonElement[], focusable: [] as HTMLButtonElement[] };
    const all = Array.from(container.querySelectorAll<HTMLButtonElement>(selector));
    const focusable = all.filter((el) => !el.disabled && !el.hidden);
    return { all, focusable };
  };

  const syncTabIndexes = (preferred?: HTMLButtonElement | null) => {
    const { all, focusable } = queryButtons();
    const candidate = preferred ?? activeRef.current;
    const active = candidate && focusable.includes(candidate) ? candidate : (focusable[0] ?? null);
    activeRef.current = active;
    for (const el of all) {
      el.tabIndex = el === active ? 0 : -1;
    }
    return { focusable, active };
  };

  useLayoutEffect(() => {
    if (!enabled) return;
    syncTabIndexes();
  });

  const onFocusCapture = (event: FocusEvent<HTMLElement>) => {
    if (!enabled) return;
    if (!(event.target instanceof HTMLButtonElement)) return;
    const { focusable } = queryButtons();
    if (!focusable.includes(event.target)) return;
    syncTabIndexes(event.target);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!enabled || event.altKey || event.ctrlKey || event.metaKey) return;
    if (
      event.key !== 'ArrowRight' &&
      event.key !== 'ArrowLeft' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    if (!(event.target instanceof HTMLButtonElement)) return;
    const { focusable } = queryButtons();
    const current = focusable.indexOf(event.target);
    if (current < 0 || focusable.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const rtl = document.documentElement.dir === 'rtl';
    let nextIndex: number;
    if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = focusable.length - 1;
    else if (event.key === 'ArrowRight')
      nextIndex = (current + (rtl ? -1 : 1) + focusable.length) % focusable.length;
    else nextIndex = (current + (rtl ? 1 : -1) + focusable.length) % focusable.length;
    const next = focusable[nextIndex];
    if (!next) return;
    syncTabIndexes(next);
    next.focus();
  };

  return { onFocusCapture, onKeyDown };
}
