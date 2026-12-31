import { focusMenuItem } from './focusMenuItem.ts';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import Icon from './Icon.tsx';
import TruncatedText from './TruncatedText.tsx';
import { getInterfaceScale } from '../platform/interfaceScale.ts';

export interface MenuItem {
  id?: string | undefined;
  label?: ReactNode | undefined;
  separator?: boolean | undefined;
  danger?: boolean | undefined;
  className?: string | undefined;
  disabled?: boolean | undefined;
  onClick?: (() => void) | undefined;
  glyph?: ReactNode | undefined;
  /** Set on an item that is on or off; screen readers are told which. */
  checked?: boolean | undefined;
  /** One choice of a set where only one is on, rather than a toggle of its own. */
  radio?: boolean | undefined;
  /** A toggle that leaves the menu open, so several can be set in a row. */
  keepOpen?: boolean | undefined;
  icon?: ReactNode | undefined;
  shortcut?: string | undefined;
  scrollStart?: boolean | undefined;
  submenu?: readonly MenuItem[] | undefined;
}

interface MenuItemsProps {
  items: readonly MenuItem[];
  onAction: () => void;
  onCloseSubmenu?: (() => void) | undefined;
  onNextMenu?: (() => void) | undefined;
  onPrevMenu?: (() => void) | undefined;
  initialFocus?: 'first' | 'last' | undefined;
}

/** Every item keyboard navigation moves through, whatever kind it is. */
const ENTRIES = [
  ':scope > .menu-item-row > button[role="menuitem"]:not(:disabled)',
  ':scope > .menu-item-row > button[role="menuitemcheckbox"]:not(:disabled)',
  ':scope > .menu-item-row > button[role="menuitemradio"]:not(:disabled)',
  ':scope > .menu-items-scroll > .menu-item-row > button[role="menuitem"]:not(:disabled)',
  ':scope > .menu-items-scroll > .menu-item-row > button[role="menuitemcheckbox"]:not(:disabled)',
  ':scope > .menu-items-scroll > .menu-item-row > button[role="menuitemradio"]:not(:disabled)',
].join(', ');

const itemRole = (item: MenuItem) =>
  item.checked === undefined ? 'menuitem' : item.radio ? 'menuitemradio' : 'menuitemcheckbox';

export default function MenuItems({
  items,
  onAction,
  onCloseSubmenu,
  onNextMenu,
  onPrevMenu,
  initialFocus = 'first',
}: MenuItemsProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const [activeSubmenu, setActiveSubmenu] = useState<number | null>(null);
  const [submenuSize, setSubmenuSize] = useState<{
    index: number;
    width: number;
    height: number;
  } | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const onCloseSubmenuRef = useRef(onCloseSubmenu);
  onCloseSubmenuRef.current = onCloseSubmenu;

  useLayoutEffect(() => {
    if (activeSubmenu === null) {
      setSubmenuSize(null);
      return;
    }
    const width = submenuRef.current?.offsetWidth ?? 0;
    const height = submenuRef.current?.offsetHeight ?? 0;
    setSubmenuSize((prev) =>
      prev && prev.index === activeSubmenu && prev.width === width && prev.height === height
        ? prev
        : { index: activeSubmenu, width, height },
    );
  }, [activeSubmenu, items]);

  useEffect(() => {
    const entries = Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>(ENTRIES) || []);
    const target = initialFocus === 'last' ? entries.at(-1) : entries[0];
    focusMenuItem(target);
  }, [initialFocus]);

  // Close only the innermost open submenu on Escape before the parent overlay
  // listener on `document` dismisses the entire menu.
  const hasSubmenuClose = Boolean(onCloseSubmenu);
  useEffect(() => {
    if (!hasSubmenuClose || activeSubmenu !== null) return undefined;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onCloseSubmenuRef.current?.();
    };
    window.addEventListener('keydown', onEscape, true);
    return () => window.removeEventListener('keydown', onEscape, true);
  }, [hasSubmenuClose, activeSubmenu]);

  const rtl = typeof document !== 'undefined' && document.documentElement.dir === 'rtl';

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
      const entries = Array.from(
        rootRef.current?.querySelectorAll<HTMLButtonElement>(ENTRIES) || [],
      );
      if (entries.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      const activeElement = document.activeElement;
      const current =
        activeElement instanceof HTMLButtonElement ? entries.indexOf(activeElement) : -1;
      let next;
      if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = entries.length - 1;
      else if (e.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % entries.length;
      else
        next = current < 0 ? entries.length - 1 : (current - 1 + entries.length) % entries.length;
      focusMenuItem(entries[next]);
      return;
    }

    if (e.key === (rtl ? 'ArrowLeft' : 'ArrowRight')) {
      const activeElement = document.activeElement;
      const current =
        activeElement instanceof HTMLButtonElement ? itemRefs.current.indexOf(activeElement) : -1;
      if (
        current >= 0 &&
        !items[current]?.disabled &&
        items[current]?.submenu &&
        items[current].submenu.length > 0
      ) {
        e.preventDefault();
        e.stopPropagation();
        setActiveSubmenu(current);
      } else if (onNextMenu) {
        e.preventDefault();
        e.stopPropagation();
        onNextMenu();
      }
      return;
    }

    if (e.key === (rtl ? 'ArrowRight' : 'ArrowLeft')) {
      if (onCloseSubmenu) {
        e.preventDefault();
        e.stopPropagation();
        onCloseSubmenu();
      } else if (onPrevMenu) {
        e.preventDefault();
        e.stopPropagation();
        onPrevMenu();
      }
    }
  };

  const getSubmenuPlacement = (index: number): { style: CSSProperties; openLeft: boolean } => {
    const el = itemRefs.current[index];
    if (!el || typeof window === 'undefined') {
      return { style: { position: 'fixed', zIndex: 450 }, openLeft: rtl };
    }
    const rect = el.getBoundingClientRect();
    const scale = getInterfaceScale();
    const minWidth = 220;
    const submenuItems = items[index]?.submenu ?? [];
    const localRight = rect.right / scale;
    const localLeft = rect.left / scale;
    const localTop = rect.top / scale;
    const viewportWidth = window.innerWidth / scale;
    const viewportHeight = window.innerHeight / scale;
    const measured = submenuSize?.index === index ? submenuSize : null;
    const menuWidth = Math.min(Math.max(minWidth, measured?.width ?? 0), viewportWidth);
    const estimatedHeight = measured?.height || submenuItems.length * 28 + 12;
    const fitsOnRight = localRight + menuWidth <= viewportWidth;
    const openLeft = rtl ? localLeft - menuWidth >= 0 : !fitsOnRight;
    const left = openLeft
      ? Math.max(0, localLeft - menuWidth)
      : rtl
        ? Math.min(localRight, Math.max(0, viewportWidth - menuWidth))
        : localRight - 2;
    const top = Math.max(0, Math.min(localTop - 4, viewportHeight - estimatedHeight));
    return {
      openLeft,
      style: {
        position: 'fixed',
        left: `${left}px`,
        top: `${top}px`,
        minWidth: `${minWidth}px`,
        width: 'max-content',
        maxWidth: `${viewportWidth}px`,
        maxHeight: `${viewportHeight}px`,
        overflowY: 'auto',
        zIndex: 450,
      },
    };
  };

  const renderItem = (item: MenuItem, i: number) => {
    if (item.separator) {
      return <div className="menu-separator" key={`sep-${i}`} />;
    }
    const hasSubmenu = Boolean(item.submenu && item.submenu.length > 0);
    const isOpen = activeSubmenu === i;
    return (
      <div
        className="menu-item-row"
        key={item.id ?? (typeof item.label === 'string' ? `${item.label}-${i}` : `item-${i}`)}
        onMouseEnter={() => {
          if (item.disabled) {
            if (activeSubmenu !== null) focusMenuItem(itemRefs.current[activeSubmenu]);
            setActiveSubmenu(null);
            return;
          }
          focusMenuItem(itemRefs.current[i]);
          if (hasSubmenu) setActiveSubmenu(i);
          else setActiveSubmenu(null);
        }}
      >
        <button
          type="button"
          ref={(el) => {
            itemRefs.current[i] = el;
          }}
          role={itemRole(item)}
          aria-haspopup={hasSubmenu ? 'menu' : undefined}
          aria-expanded={hasSubmenu ? isOpen : undefined}
          aria-checked={item.checked}
          aria-keyshortcuts={item.shortcut?.replace(/\bCtrl\b/, 'Control') || undefined}
          data-action={item.id}
          className={`menu-item ${item.danger ? 'danger' : ''} ${item.className || ''}`}
          disabled={item.disabled}
          onClick={() => {
            if (hasSubmenu) {
              setActiveSubmenu(i);
              return;
            }
            if (!item.keepOpen) onAction();
            item.onClick?.();
          }}
        >
          {/* glyph overrides the plain checkmark for items that need a
              different marker (PaneSourceSwitcher's "+" on "new
              connection") — falls back to the usual checked/unchecked
              behavior when unset. */}
          <span className="menu-item-check" aria-hidden="true">
            {item.glyph ?? (item.checked ? '✓' : '')}
          </span>
          {item.icon && <span className="menu-item-icon">{item.icon}</span>}
          <TruncatedText className="menu-item-label">{item.label}</TruncatedText>
          {item.shortcut && <span className="menu-item-shortcut">{item.shortcut}</span>}
          {hasSubmenu && (
            <span className="menu-item-arrow" aria-hidden="true">
              <Icon name="chevronRight" size={12} />
            </span>
          )}
        </button>
        {hasSubmenu &&
          isOpen &&
          (() => {
            const { style, openLeft } = getSubmenuPlacement(i);
            return (
              <div
                ref={submenuRef}
                className={`context-menu context-submenu${openLeft ? ' open-left' : ''}`}
                style={style}
              >
                <MenuItems
                  items={item.submenu!}
                  onAction={onAction}
                  onCloseSubmenu={() => {
                    setActiveSubmenu(null);
                    focusMenuItem(itemRefs.current[i]);
                  }}
                  onNextMenu={onNextMenu}
                />
              </div>
            );
          })()}
      </div>
    );
  };

  const scrollIndex = items.findIndex((item) => item.scrollStart);
  const leading = scrollIndex === -1 ? items : items.slice(0, scrollIndex);
  const scrollable = scrollIndex === -1 ? [] : items.slice(scrollIndex);

  return (
    <div className="menu-items" role="menu" ref={rootRef} onKeyDown={handleKeyDown}>
      {leading.map(renderItem)}
      {scrollable.length > 0 && (
        <div className="menu-items-scroll">
          {scrollable.map((item, i) => renderItem(item, scrollIndex + i))}
        </div>
      )}
    </div>
  );
}
