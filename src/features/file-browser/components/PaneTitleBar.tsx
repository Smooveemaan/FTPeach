import type { CSSProperties, ReactElement, ReactNode, Ref, RefObject } from 'react';
import React, { useLayoutEffect, useRef, useState } from 'react';
import { ITEM_WIDTH } from '../../../hooks/useOverflowFold.ts';
import { useDateFormatter } from '../../settings/index.ts';
import type { PaneId } from '../panes/paneModel.ts';
import type { Translate } from './fileListModel.ts';
import type { ShortcutOverrides } from '../../../shortcuts/resolve.ts';
import { SearchFilterField, SearchToggleButton } from './SearchFilter.tsx';

interface PaneSourceMinWidthOptions {
  disconnected: boolean;
  style?: CSSProperties | undefined;
  onWidthChange?: ((width: number | undefined) => void) | undefined;
}

interface PaneSearchState {
  open: boolean;
  text: string;
  inputRef: RefObject<HTMLInputElement | null>;
  setOpen: (open: boolean) => void;
  close: () => void;
  setText: (text: string) => void;
}

interface PaneTitleBarProps {
  title: ReactNode;
  titleSlot?: ReactElement<{ ref?: Ref<HTMLElement>; searchButton?: ReactNode }> | null | undefined;
  updatedAt?: string | number | Date | null | undefined;
  disconnected: boolean;
  side: PaneId;
  search: PaneSearchState;
  toolbar?: ReactNode | undefined;
  sourceRef?: Ref<HTMLElement> | undefined;
  t: Translate;
  keyboardShortcuts?: ShortcutOverrides | null | undefined;
}

export interface PaneSourceMinWidthModel {
  sourceRef: React.RefObject<HTMLElement | null>;
  paneStyle: React.CSSProperties | undefined;
}

const FOLDED_TOOLS_WIDTH = 26; // the .btn-icon "more" button

export function usePaneSourceMinWidth({
  disconnected,
  style,
  onWidthChange,
}: PaneSourceMinWidthOptions): PaneSourceMinWidthModel {
  const sourceRef = useRef<HTMLElement>(null);
  const [minWidth, setMinWidth] = useState<number>();
  useLayoutEffect(() => {
    const element = sourceRef.current;
    if (!element) return undefined;
    // The connection form's first row holds everything up to the port, and only
    // the address field there may shrink (down to its min-width). The pane
    // takes the rest of the row as its floor, so the port is never cut off
    // whatever the protocol, its warning or the language's source label add.
    // The floor counts the utility buttons folded into the 26px "more" button
    // (ConnectionBar folds them), or the pane could never narrow enough to fold.
    let previousWidth: number | undefined | null = null;
    const measure = () => {
      let nextWidth: number | undefined;
      if (disconnected) {
        const row = element.querySelector<HTMLElement>('.connection-row');
        const address = row?.querySelector<HTMLElement>('.field-host, .field-webdav-url');
        const pane = element.closest<HTMLElement>('.pane');
        const tools = row?.querySelector<HTMLElement>(':scope > .connection-tools');
        nextWidth =
          row && address && pane
            ? Math.ceil(
                row.scrollWidth -
                  address.offsetWidth +
                  (parseFloat(getComputedStyle(address).minWidth) || 0) +
                  pane.offsetWidth -
                  row.clientWidth -
                  (tools ? tools.offsetWidth - FOLDED_TOOLS_WIDTH : 0),
              )
            : undefined;
        if (nextWidth === 0) nextWidth = undefined;
      } else {
        const sourceWidth = element.getBoundingClientRect().width;
        // 24px horizontal titlebar padding + source block (which includes Search
        // inside its .btn-group) + gap and overflow button (ITEM_WIDTH).
        nextWidth = sourceWidth > 0 ? Math.ceil(24 + sourceWidth + ITEM_WIDTH) : undefined;
      }
      // The form stretches with the pane, but its minimum usually stays fixed.
      // Publish only that minimum, not intermediate widths of the whole form.
      if (nextWidth !== previousWidth) {
        previousWidth = nextWidth;
        setMinWidth(nextWidth);
      }
    };
    measure();
    const resizes = new ResizeObserver(measure);
    resizes.observe(element);
    const mutations = new MutationObserver(measure);
    mutations.observe(element, { childList: true, subtree: true, characterData: true });
    return () => {
      resizes.disconnect();
      mutations.disconnect();
    };
  }, [disconnected]);
  useLayoutEffect(() => onWidthChange?.(minWidth), [minWidth, onWidthChange]);
  return { sourceRef, paneStyle: minWidth ? { ...style, minWidth } : style };
}

export default function PaneTitleBar({
  title,
  titleSlot,
  updatedAt,
  disconnected,
  side,
  search,
  toolbar,
  sourceRef,
  t,
  keyboardShortcuts,
}: PaneTitleBarProps) {
  const formatDate = useDateFormatter();
  const searchToggle = (
    <SearchToggleButton
      side={side}
      open={search.open}
      onOpen={() => search.setOpen(true)}
      onClose={search.close}
      t={t}
      keyboardShortcuts={keyboardShortcuts}
    />
  );
  const hasTitleSlot = Boolean(titleSlot && React.isValidElement(titleSlot));
  const measuredTitleSlot =
    titleSlot && React.isValidElement(titleSlot)
      ? React.cloneElement(titleSlot, {
          ...(sourceRef ? { ref: sourceRef } : {}),
          searchButton: !disconnected ? searchToggle : undefined,
        })
      : titleSlot;
  return (
    <div
      className={`pane-titlebar ${search.open ? 'search-open' : ''} ${disconnected ? 'form-open' : ''}`}
    >
      {measuredTitleSlot || (
        <>
          <span
            className="pane-title"
            data-tooltip={
              updatedAt
                ? t('filePane.updatedAtTooltip', { date: formatDate(updatedAt) })
                : undefined
            }
          >
            {title}
          </span>
          {!hasTitleSlot && !disconnected && searchToggle}
        </>
      )}
      <SearchFilterField
        side={side}
        open={search.open}
        value={search.text}
        inputRef={search.inputRef}
        onOpen={() => search.setOpen(true)}
        onClose={search.close}
        onChange={search.setText}
        t={t}
        keyboardShortcuts={keyboardShortcuts}
      />
      {toolbar}
    </div>
  );
}
