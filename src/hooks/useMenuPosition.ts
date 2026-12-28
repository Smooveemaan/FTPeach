import type { Dispatch, RefObject, SetStateAction } from 'react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import useDismissableOverlay from './useDismissableOverlay.ts';
import { getInterfaceScale } from '../platform/interfaceScale.ts';

export interface MenuPosition {
  top: number;
  left: number;
}

/** Offsets of an overlay in the scaled root; `inlineStart` counts from the right edge in RTL. */
export interface OverlayPlacement {
  top: number;
  inlineStart: number;
}

export interface OverlayViewport {
  width: number;
  height: number;
  scale: number;
  rtl: boolean;
}

export interface OverlayBox {
  /** Known size keeps the overlay inside the viewport on that axis; unknown keeps its start edge in. */
  width?: number | undefined;
  height?: number | undefined;
  /** Space between the anchor's bottom and the overlay, in screen pixels. */
  gap: number;
  /** Least distance from any viewport edge the overlay is clamped to. */
  margin: number;
}

type AnchorRect = Pick<DOMRect, 'left' | 'right' | 'bottom'>;

function readOverlayViewport(): OverlayViewport {
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    scale: getInterfaceScale(),
    rtl: document.documentElement.dir === 'rtl',
  };
}

/**
 * Where an overlay opened below its anchor goes. The anchor rectangle and the window size are
 * screen pixels; the result is in the root's pixels, which the interface scale divides.
 */
export function placeBelowAnchor(
  anchor: AnchorRect,
  viewport: OverlayViewport,
  { width, height, gap, margin }: OverlayBox,
): OverlayPlacement {
  const viewportWidth = viewport.width / viewport.scale;
  const viewportHeight = viewport.height / viewport.scale;
  const start = viewport.rtl
    ? viewportWidth - anchor.right / viewport.scale
    : anchor.left / viewport.scale;
  const below = (anchor.bottom + gap) / viewport.scale;
  return {
    top: Math.max(
      margin,
      height === undefined ? below : Math.min(below, viewportHeight - height - margin),
    ),
    inlineStart: Math.max(
      margin,
      width === undefined ? start : Math.min(start, viewportWidth - width - margin),
    ),
  };
}

/**
 * Places an open overlay below its trigger. It is placed once to render, then
 * measured and placed again, so its real width and height keep it inside the
 * window: an estimate falls short once the interface is scaled up or the
 * labels are long.
 */
export function useAnchoredOverlay(
  open: boolean,
  trigger: RefObject<HTMLElement | null>,
  panel: RefObject<HTMLElement | null>,
  placementKey?: unknown,
  verticalAnchor?: RefObject<HTMLElement | null>,
): OverlayPlacement | null {
  const [placement, setPlacement] = useState<OverlayPlacement | null>(null);
  const placed = placement !== null;
  useLayoutEffect(() => {
    if (!open) {
      setPlacement(null);
      return;
    }
    const update = () => {
      if (!trigger.current) return;
      const viewport = readOverlayViewport();
      const triggerRect = trigger.current.getBoundingClientRect();
      // Keep bar-hosted dropdowns clear of their host bar's bottom border.
      const verticalBottom = verticalAnchor?.current?.getBoundingClientRect().bottom ?? 0;
      const size = panel.current?.getBoundingClientRect();
      setPlacement(
        placeBelowAnchor(
          {
            left: triggerRect.left,
            right: triggerRect.right,
            bottom: Math.max(triggerRect.bottom, verticalBottom),
          },
          viewport,
          {
            width: size && size.width / viewport.scale,
            height: size && size.height / viewport.scale,
            gap: 2,
            margin: 8,
          },
        ),
      );
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [open, placed, trigger, panel, placementKey, verticalAnchor]);
  return open ? placement : null;
}

export interface AnchoredMenu {
  open: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
  rootRef: RefObject<HTMLDivElement | null>;
  triggerRef: RefObject<HTMLButtonElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  panelPos: OverlayPlacement | null;
}

/** A menu opened from a button: its state, refs and placement, closed from outside. */
export function useAnchoredMenu(): AnchoredMenu {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelPos = useAnchoredOverlay(open, triggerRef, panelRef);
  const dismiss = useCallback(() => setOpen(false), []);
  useDismissableOverlay({
    open,
    rootRef,
    portalRef: panelRef,
    onDismiss: dismiss,
    restoreFocusRef: triggerRef,
  });
  return { open, setOpen, rootRef, triggerRef, panelRef, panelPos };
}

interface MenuGrid {
  count: number;
  columns: number;
  cell: number;
  gap: number;
  padding: number;
  maxRows: number;
  scrollbarWidth: number;
  portalRef?: RefObject<HTMLElement | null>;
  onScrollOut?: () => void;
}

export function useMenuPosition(
  anchor: RefObject<HTMLElement | null>,
  open: boolean,
  { count, columns, cell, gap, padding, maxRows, scrollbarWidth, portalRef, onScrollOut }: MenuGrid,
): MenuPosition | null {
  const [position, setPosition] = useState<MenuPosition | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      if (!anchor.current) return;
      const rows = Math.min(maxRows, Math.ceil(count / columns));
      const width =
        columns * cell +
        (columns - 1) * gap +
        padding * 2 +
        (count > columns * maxRows ? scrollbarWidth : 0);
      const height = rows * cell + (rows - 1) * gap + padding * 2;
      const viewport = readOverlayViewport();
      const { top, inlineStart } = placeBelowAnchor(
        anchor.current.getBoundingClientRect(),
        viewport,
        { width, height, gap: 2, margin: 8 },
      );
      setPosition({
        top,
        left: viewport.rtl ? viewport.width / viewport.scale - inlineStart - width : inlineStart,
      });
    };
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && portalRef?.current?.contains(target)) return;
      if (target instanceof Element && anchor.current && target.contains(anchor.current)) {
        const containerRect = target.getBoundingClientRect();
        const anchorRect = anchor.current.getBoundingClientRect();
        if (anchorRect.bottom <= containerRect.top || anchorRect.top >= containerRect.bottom) {
          onScrollOut?.();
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
  }, [
    anchor,
    open,
    count,
    columns,
    cell,
    gap,
    padding,
    maxRows,
    scrollbarWidth,
    portalRef,
    onScrollOut,
  ]);
  return open ? position : null;
}
