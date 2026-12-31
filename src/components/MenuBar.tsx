import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { flushSync } from 'react-dom';
import MenuItems from './MenuItems.tsx';
import type { MenuItem } from './MenuItems.tsx';
import useDismissableOverlay from '../hooks/useDismissableOverlay.ts';
import { useAnchoredOverlay } from '../hooks/useMenuPosition.ts';

export interface MenuBarEntry {
  id?: string | undefined;
  label: ReactNode;
  items: readonly MenuItem[];
}

interface MenuBarProps {
  menus: readonly MenuBarEntry[];
}

function asReturnFocusTarget(
  element: EventTarget | null,
  root: HTMLElement | null,
): HTMLElement | null {
  if (!(element instanceof HTMLElement)) return null;
  if (element === document.body || element === document.documentElement) return null;
  if (root?.contains(element)) return null;
  return element;
}

export default function MenuBar({ menus }: MenuBarProps) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [openFocus, setOpenFocus] = useState<'first' | 'last'>('first');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const altAloneRef = useRef(false);

  const rovingIndex = menus.length > 0 ? Math.min(focusedIndex, menus.length - 1) : 0;
  const openIndexRef = useRef(openIndex);
  openIndexRef.current = openIndex;
  const rovingIndexRef = useRef(rovingIndex);
  rovingIndexRef.current = rovingIndex;

  activeTriggerRef.current = openIndex === null ? null : (triggerRefs.current[openIndex] ?? null);
  const panelPos = useAnchoredOverlay(
    openIndex !== null,
    activeTriggerRef,
    panelRef,
    openIndex,
    rootRef,
  );

  const restoreWorkspaceFocus = useCallback(() => {
    const saved = returnFocusRef.current;
    returnFocusRef.current = null;
    if (
      saved &&
      document.contains(saved) &&
      !rootRef.current?.contains(saved) &&
      !saved.closest('[inert], [hidden]') &&
      !saved.matches(':disabled')
    ) {
      saved.focus();
      if (document.activeElement === saved) return;
    }
    const home = document.querySelector<HTMLElement>('[data-focus-home]');
    if (home && !home.closest('[inert], [hidden]')) {
      home.focus();
      if (document.activeElement === home) return;
    }
    if (
      document.activeElement instanceof HTMLElement &&
      rootRef.current?.contains(document.activeElement)
    ) {
      document.activeElement.blur();
    }
  }, []);

  const isBlockedByOverlay = useCallback(
    () =>
      Boolean(
        rootRef.current?.closest('[inert]') ||
        document.querySelector('[role="dialog"], [role="alertdialog"]') ||
        Array.from(document.querySelectorAll('.context-menu, .menu-dropdown, [role="menu"]')).some(
          (el) => !rootRef.current?.contains(el),
        ),
      ),
    [],
  );

  // Short standalone Alt press toggles focus into and out of the menubar on Windows/Linux.
  useEffect(() => {
    const cancelAlt = () => {
      altAloneRef.current = false;
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Alt' && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (!event.repeat && !isBlockedByOverlay()) {
          altAloneRef.current = true;
        }
      } else {
        altAloneRef.current = false;
      }
    };
    const onKeyUp = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Alt' || !altAloneRef.current) return;
      altAloneRef.current = false;
      if (isBlockedByOverlay()) return;
      event.preventDefault();
      const insideMenuBar =
        openIndexRef.current !== null ||
        (document.activeElement instanceof Node &&
          rootRef.current?.contains(document.activeElement));
      if (insideMenuBar) {
        setOpenIndex(null);
        restoreWorkspaceFocus();
        return;
      }
      returnFocusRef.current = asReturnFocusTarget(document.activeElement, rootRef.current);
      document.documentElement.setAttribute('data-keyboard-navigation', '');
      triggerRefs.current[rovingIndexRef.current]?.focus();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('pointerdown', cancelAlt, true);
    window.addEventListener('blur', cancelAlt);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('pointerdown', cancelAlt, true);
      window.removeEventListener('blur', cancelAlt);
    };
  }, [isBlockedByOverlay, restoreWorkspaceFocus]);

  const moveTrigger = (nextIndex: number) => {
    setFocusedIndex(nextIndex);
    triggerRefs.current[nextIndex]?.focus();
    if (openIndex !== null) {
      setOpenFocus('first');
      setOpenIndex(nextIndex);
    }
  };

  const switchOpenMenu = (index: number, step: 1 | -1) => {
    if (menus.length === 0) return;
    const next = (index + step + menus.length) % menus.length;
    setFocusedIndex(next);
    // Keep focus on the next trigger so all-disabled menus never strand focus on body.
    triggerRefs.current[next]?.focus();
    setOpenFocus('first');
    setOpenIndex(next);
  };

  const handleTriggerKeyDown = (i: number) => (e: KeyboardEvent<HTMLButtonElement>) => {
    if (menus.length === 0 || e.altKey || e.ctrlKey || e.metaKey) return;
    const rtl = document.documentElement.dir === 'rtl';
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      moveTrigger((i + (rtl ? -1 : 1) + menus.length) % menus.length);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      moveTrigger((i + (rtl ? 1 : -1) + menus.length) % menus.length);
    } else if (e.key === 'Home') {
      e.preventDefault();
      moveTrigger(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      moveTrigger(menus.length - 1);
    } else if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setOpenFocus('first');
      setOpenIndex(i);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setOpenFocus('last');
      setOpenIndex(i);
    } else if (e.key === 'Escape' && openIndex === null) {
      e.preventDefault();
      e.stopPropagation();
      restoreWorkspaceFocus();
    }
  };

  const closeMenu = (index: number) => {
    setOpenIndex(null);
    triggerRefs.current[index]?.focus();
  };

  const dismissMenu = useCallback(() => setOpenIndex(null), []);
  useDismissableOverlay({
    open: openIndex !== null,
    rootRef,
    onDismiss: dismissMenu,
    restoreFocusRef: activeTriggerRef,
  });

  return (
    <div
      className="menu-bar"
      role="menubar"
      ref={rootRef}
      onFocusCapture={(event) => {
        const previous = asReturnFocusTarget(event.relatedTarget, rootRef.current);
        if (previous) returnFocusRef.current = previous;
      }}
      onKeyDown={(event) => {
        if (
          openIndex === null ||
          event.key !== 'Tab' ||
          event.defaultPrevented ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey
        ) {
          return;
        }
        // Unmount the dropdown synchronously before native Tab runs from the trigger.
        const trigger = triggerRefs.current[openIndex];
        flushSync(() => setOpenIndex(null));
        trigger?.focus();
      }}
    >
      {menus.map((menu, i) => (
        <div className="menu-bar-item" key={menu.id ?? i}>
          <button
            type="button"
            ref={(el) => {
              triggerRefs.current[i] = el;
            }}
            role="menuitem"
            tabIndex={i === rovingIndex ? 0 : -1}
            aria-haspopup="menu"
            aria-expanded={openIndex === i}
            data-menu={menu.id}
            className={`menu-bar-trigger ${openIndex === i ? 'active' : ''}`}
            onFocus={() => setFocusedIndex(i)}
            onClick={() => {
              setFocusedIndex(i);
              setOpenFocus('first');
              setOpenIndex((prev) => (prev === i ? null : i));
            }}
            onKeyDown={handleTriggerKeyDown(i)}
            onMouseEnter={() => {
              if (openIndex !== null && openIndex !== i) {
                setFocusedIndex(i);
                triggerRefs.current[i]?.focus();
                setOpenFocus('first');
                setOpenIndex(i);
              }
            }}
          >
            {menu.label}
          </button>
          {openIndex === i && (
            <div
              className="menu-dropdown"
              ref={panelRef}
              data-measuring={panelPos ? undefined : ''}
              style={
                panelPos
                  ? {
                      position: 'fixed',
                      top: panelPos.top,
                      insetInlineStart: panelPos.inlineStart,
                    }
                  : undefined
              }
            >
              <MenuItems
                items={menu.items}
                initialFocus={openFocus}
                onAction={() => closeMenu(i)}
                onNextMenu={() => switchOpenMenu(i, 1)}
                onPrevMenu={() => switchOpenMenu(i, -1)}
              />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
