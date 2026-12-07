import Icon from '../../../components/Icon.tsx';
import type { RefObject } from 'react';
import type { PaneId } from '../panes/paneModel.ts';
import type { Translate } from './fileListModel.ts';
import { effectiveBinding } from '../../../shortcuts/resolve.ts';
import { formatBinding } from '../../../shortcuts/bindings.ts';
import type { ShortcutOverrides } from '../../../shortcuts/resolve.ts';

function searchShortcut(side: PaneId, keyboardShortcuts?: ShortcutOverrides | null): string {
  return formatBinding(
    effectiveBinding(side === 'b' ? 'search-remote' : 'search-local', keyboardShortcuts),
  );
}

export interface SearchToggleButtonProps {
  side: PaneId;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  t: Translate;
  keyboardShortcuts?: ShortcutOverrides | null | undefined;
}

export function SearchToggleButton({
  side,
  open,
  onOpen,
  onClose,
  t,
  keyboardShortcuts,
}: SearchToggleButtonProps) {
  const shortcut = searchShortcut(side, keyboardShortcuts);
  const label = shortcut ? t('filePane.searchTooltip', { shortcut }) : t('filePane.search');
  return (
    <button
      type="button"
      className={`btn btn-icon pane-search-toggle ${open ? 'active' : ''}`}
      data-tooltip={label}
      aria-label={label}
      onClick={() => (open ? onClose() : onOpen())}
    >
      <Icon name="search" size={13} />
    </button>
  );
}

export interface SearchFilterFieldProps {
  side: PaneId;
  open: boolean;
  value: string;
  inputRef: RefObject<HTMLInputElement | null>;
  onOpen: () => void;
  onClose: () => void;
  onChange: (value: string) => void;
  t: Translate;
  keyboardShortcuts?: ShortcutOverrides | null | undefined;
}

export function SearchFilterField({
  side,
  open,
  value,
  inputRef,
  onOpen,
  onClose,
  onChange,
  t,
  keyboardShortcuts,
}: SearchFilterFieldProps) {
  const shortcut = searchShortcut(side, keyboardShortcuts);
  const placeholder = shortcut
    ? t('filePane.searchPlaceholder', { shortcut })
    : t('siteManagerDialog.searchPlaceholder');
  const clearLabel = t('siteManagerDialog.clearSearch');
  return (
    <div className="pane-filter">
      <input
        ref={inputRef}
        type="text"
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        tabIndex={open ? undefined : -1}
        placeholder={placeholder}
        aria-label={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onFocus={onOpen}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            onChange('');
            onClose();
          }
        }}
      />
      {value && (
        <button
          type="button"
          className="filter-clear"
          aria-label={clearLabel}
          data-tooltip={clearLabel}
          onClick={() => {
            onChange('');
            inputRef.current?.focus();
          }}
        >
          <Icon name="x" size={11} />
        </button>
      )}
    </div>
  );
}

export default function SearchFilter(props: SearchFilterFieldProps) {
  return (
    <>
      <SearchToggleButton
        side={props.side}
        open={props.open}
        onOpen={props.onOpen}
        onClose={props.onClose}
        t={props.t}
        keyboardShortcuts={props.keyboardShortcuts}
      />
      <SearchFilterField {...props} />
    </>
  );
}
