import { focusMenuItem } from './focusMenuItem.ts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import useDismissableOverlay from '../hooks/useDismissableOverlay.ts';
import { useTruncated } from '../hooks/useTruncated.ts';
import { getInterfaceScale } from '../platform/interfaceScale.ts';
import Icon from './Icon.tsx';
import TruncatedText from './TruncatedText.tsx';

const DROPDOWN_GAP = 2;
const VIEWPORT_MARGIN = 8;

interface PortalPosition {
  openAbove: boolean;
  top?: number;
  bottom?: number;
  inlineStart: number;
  triggerWidth: number;
  maxHeight?: number;
}

export interface SelectMenuOption<T extends string | number> {
  value: T;
  label: ReactNode;
}

interface SelectMenuProps<T extends string | number> {
  id?: string | undefined;
  labelledBy?: string | undefined;
  value: T;
  options: readonly SelectMenuOption<T>[];
  onChange: (value: T) => void;
  label?: string;
  disabled?: boolean;
  fitToOptions?: boolean;
  rootClassName: string;
  triggerClassName: string;
  dropdownClassName: string;
  valueClassName?: string;
  caretClassName: string;
}

export default function SelectMenu<T extends string | number>({
  id,
  labelledBy,
  value,
  options,
  onChange,
  label,
  disabled,
  fitToOptions = false,
  rootClassName,
  triggerClassName,
  dropdownClassName,
  valueClassName,
  caretClassName,
}: SelectMenuProps<T>) {
  const [open, setOpen] = useState(false);
  if (disabled && open) setOpen(false);
  const [portalPos, setPortalPos] = useState<PortalPosition | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isOpen = open && !disabled;
  const currentIndex = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  );
  const dismiss = useCallback(() => setOpen(false), []);
  useDismissableOverlay({
    open: isOpen,
    rootRef,
    portalRef: dropdownRef,
    onDismiss: dismiss,
    restoreFocusRef: triggerRef,
  });

  useLayoutEffect(() => {
    if (!isOpen) {
      setPortalPos(null);
      return;
    }
    const update = () => {
      const trigger = triggerRef.current;
      const dropdown = dropdownRef.current;
      if (!trigger || !dropdown) return;
      const scale = getInterfaceScale();
      const rtl = document.documentElement.dir === 'rtl';
      const viewportWidth = window.innerWidth / scale;
      const viewportHeight = window.innerHeight / scale;
      const triggerRect = trigger.getBoundingClientRect();
      const triggerWidth = triggerRect.width / scale;
      // Apply trigger width and clear any previous inline maxHeight before
      // measuring so width-matched and previously clamped dropdowns report
      // their true unconstrained size on resize/scroll.
      const prevMaxHeight = dropdown.style.maxHeight;
      dropdown.style.setProperty('--select-trigger-width', `${triggerWidth}px`);
      dropdown.style.maxHeight = '';
      const dropdownRect = dropdown.getBoundingClientRect();
      dropdown.style.maxHeight = prevMaxHeight;
      const dropdownWidth = Math.max(triggerWidth, dropdownRect.width / scale);
      const dropdownHeight = dropdownRect.height / scale;
      const triggerTop = triggerRect.top / scale;
      const triggerBottom = triggerRect.bottom / scale;
      const triggerStart = rtl
        ? viewportWidth - triggerRect.right / scale
        : triggerRect.left / scale;
      const maxStart = Math.max(VIEWPORT_MARGIN, viewportWidth - dropdownWidth - VIEWPORT_MARGIN);
      const inlineStart = Math.max(VIEWPORT_MARGIN, Math.min(triggerStart, maxStart));
      const spaceBelow = viewportHeight - triggerBottom - DROPDOWN_GAP - VIEWPORT_MARGIN;
      const spaceAbove = triggerTop - DROPDOWN_GAP - VIEWPORT_MARGIN;
      const openAbove = dropdownHeight > spaceBelow && spaceAbove > spaceBelow;
      const availableHeight = openAbove ? spaceAbove : spaceBelow;
      const maxHeight =
        dropdownHeight > 0 && dropdownHeight > availableHeight
          ? Math.max(80, Math.floor(availableHeight))
          : undefined;
      const next: PortalPosition = {
        openAbove,
        ...(openAbove
          ? { bottom: Math.max(VIEWPORT_MARGIN, viewportHeight - triggerTop + DROPDOWN_GAP) }
          : { top: Math.max(VIEWPORT_MARGIN, triggerBottom + DROPDOWN_GAP) }),
        inlineStart,
        triggerWidth,
        ...(maxHeight !== undefined ? { maxHeight } : {}),
      };
      setPortalPos((prev) =>
        prev &&
        prev.openAbove === next.openAbove &&
        prev.top === next.top &&
        prev.bottom === next.bottom &&
        prev.inlineStart === next.inlineStart &&
        prev.triggerWidth === next.triggerWidth &&
        prev.maxHeight === next.maxHeight
          ? prev
          : next,
      );
    };
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && dropdownRef.current?.contains(target)) return;
      if (target instanceof Element && triggerRef.current && target.contains(triggerRef.current)) {
        const containerRect = target.getBoundingClientRect();
        const triggerRect = triggerRef.current.getBoundingClientRect();
        if (triggerRect.bottom <= containerRect.top || triggerRect.top >= containerRect.bottom) {
          setOpen(false);
          return;
        }
      }
      update();
    };
    update();
    window.addEventListener('resize', update);
    document.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', update);
      document.removeEventListener('scroll', onScroll, true);
    };
  }, [isOpen, options.length]);

  // Wait until the portal is positioned and `visibility: hidden` is cleared;
  // React flushes the first render's passive effects before committing the
  // layout-effect update, and browsers ignore `.focus()` on hidden elements.
  const isPositioned = isOpen && portalPos !== null;
  useEffect(() => {
    if (!isPositioned) return;
    const option = optionRefs.current[currentIndex];
    focusMenuItem(option);
  }, [currentIndex, isPositioned]);

  const moveFocus = (index: number, key: string) => {
    const last = options.length - 1;
    const next =
      key === 'Home'
        ? 0
        : key === 'End'
          ? last
          : key === 'ArrowDown'
            ? (index + 1) % options.length
            : (index - 1 + options.length) % options.length;
    focusMenuItem(optionRefs.current[next]);
  };
  const current = options[currentIndex];
  const [valueRef, valueTruncated] = useTruncated<HTMLSpanElement>([current?.label]);

  const portalStyle: CSSProperties & { '--select-trigger-width'?: string } = portalPos
    ? {
        '--select-trigger-width': `${portalPos.triggerWidth}px`,
        insetInlineStart: `${portalPos.inlineStart}px`,
        ...(portalPos.openAbove
          ? { bottom: `${portalPos.bottom}px` }
          : { top: `${portalPos.top}px` }),
        ...(portalPos.maxHeight !== undefined ? { maxHeight: `${portalPos.maxHeight}px` } : {}),
      }
    : { visibility: 'hidden' };

  return (
    <div className={`${rootClassName}${fitToOptions ? ' select-menu-fit' : ''}`} ref={rootRef}>
      {fitToOptions && (
        <div className={`menu-dropdown ${dropdownClassName} select-menu-sizer`} aria-hidden="true">
          <div className="menu-items">
            {options.map((option) => (
              <span key={option.value} className="menu-item">
                <span className="menu-item-check">✓</span>
                <span className="menu-item-label">{option.label}</span>
              </span>
            ))}
          </div>
        </div>
      )}
      <button
        ref={triggerRef}
        id={id}
        type="button"
        className={`${triggerClassName} ${isOpen ? 'active' : ''}`}
        aria-labelledby={labelledBy}
        aria-label={labelledBy ? undefined : label}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        disabled={disabled}
        onClick={() => setOpen((previous) => !previous)}
        onKeyDown={(event) => {
          if (!isOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span
          ref={valueRef}
          className={`${valueClassName ?? ''}${valueTruncated ? ' truncated' : ''}`}
        >
          {current?.label}
        </span>
        <span className={caretClassName} aria-hidden="true">
          <Icon name="chevronDown" size={11} />
        </span>
      </button>
      {isOpen &&
        createPortal(
          <div
            ref={dropdownRef}
            className={`menu-dropdown select-menu-portal ${dropdownClassName}${portalPos?.openAbove ? ' open-above' : ''}`}
            data-measuring={portalPos ? undefined : ''}
            style={portalStyle}
            onClick={(event) => event.preventDefault()}
          >
            <div
              className="menu-items"
              role="listbox"
              aria-labelledby={labelledBy}
              aria-label={labelledBy ? undefined : label}
            >
              {options.map((option, index) => (
                <button
                  ref={(element) => {
                    optionRefs.current[index] = element;
                  }}
                  type="button"
                  key={option.value}
                  role="option"
                  aria-selected={option.value === value}
                  className={`menu-item ${option.value === value ? 'active' : ''}`}
                  onKeyDown={(event) => {
                    if (event.key === 'Tab') {
                      setOpen(false);
                      triggerRef.current?.focus();
                      return;
                    }
                    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
                    event.preventDefault();
                    moveFocus(index, event.key);
                  }}
                  onClick={() => {
                    if (option.value !== value) onChange(option.value);
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                >
                  <span className="menu-item-check" aria-hidden="true">
                    {option.value === value ? '✓' : ''}
                  </span>
                  <TruncatedText className="menu-item-label">{option.label}</TruncatedText>
                </button>
              ))}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
