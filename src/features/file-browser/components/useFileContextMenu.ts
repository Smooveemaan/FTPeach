import type { MouseEvent as ReactMouseEvent } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MenuItem } from '../../../components/MenuItems.tsx';
import type { FileEntry } from '../../../shared/paneContracts.ts';
import { preloadOpenWithCandidates } from '../../open-with/index.ts';
import type { ColumnKey, Translate } from './fileListModel.ts';

interface RenameController {
  start: (entry: FileEntry) => void;
}

interface FileContextMenuOptions {
  getContextMenuItems?:
    | ((
        entry: FileEntry | null,
        options: {
          permanent: boolean;
          folderOrder: string[];
          /** Starts renaming the entry in place; absent where it cannot be renamed. */
          rename?: (() => unknown) | undefined;
        },
      ) => MenuItem[])
    | undefined;
  folderOrder: string[];
  onRename?: ((entry: FileEntry, newName: string) => unknown) | undefined;
  rename: RenameController;
  availableColumns: readonly ColumnKey[];
  visibleColumns: readonly ColumnKey[];
  columnLabels: Record<ColumnKey, string>;
  toggleColumn: (key: ColumnKey) => void;
  resetColumnWidths: () => void;
  foldersFirst?: boolean | undefined;
  onToggleFoldersFirst?: (() => unknown) | undefined;
  t: Translate;
}

export interface OpenContextMenu {
  x: number;
  y: number;
  items: MenuItem[];
}

type StoredMenu =
  | { kind: 'files'; token: number; x: number; y: number; items: MenuItem[] }
  | { kind: 'columns'; x: number; y: number };

export interface FileContextMenuModel {
  menu: OpenContextMenu | null;
  close: () => void;
  openFiles: (event: ReactMouseEvent<HTMLElement>, entry: FileEntry | null) => void;
  openColumns: (event: ReactMouseEvent<HTMLElement>) => void;
}

export default function useFileContextMenu({
  getContextMenuItems,
  folderOrder,
  onRename,
  rename,
  availableColumns,
  visibleColumns,
  columnLabels,
  toggleColumn,
  resetColumnWidths,
  foldersFirst = true,
  onToggleFoldersFirst,
  t,
}: FileContextMenuOptions): FileContextMenuModel {
  const [stored, setStored] = useState<StoredMenu | null>(null);
  const menuTokenRef = useRef(0);

  const optionsRef = useRef({ getContextMenuItems, folderOrder, onRename, rename });
  optionsRef.current = { getContextMenuItems, folderOrder, onRename, rename };

  useEffect(
    () => () => {
      menuTokenRef.current += 1;
    },
    [],
  );

  const close = useCallback(() => {
    menuTokenRef.current += 1;
    setStored(null);
  }, []);

  const openFiles = useCallback((event: ReactMouseEvent<HTMLElement>, entry: FileEntry | null) => {
    const { getContextMenuItems, folderOrder, onRename, rename } = optionsRef.current;
    event.preventDefault();
    event.stopPropagation();
    const permanent = event.shiftKey;
    // The application decides where Rename goes among its own items.
    const items = getContextMenuItems
      ? getContextMenuItems(entry, {
          permanent,
          folderOrder,
          rename: entry && onRename ? () => rename.start(entry) : undefined,
        })
      : [];
    if (items.length === 0) return;
    const token = ++menuTokenRef.current;
    setStored({ kind: 'files', token, x: event.clientX, y: event.clientY, items });

    if (entry && !entry.isDirectory) {
      void preloadOpenWithCandidates(entry.name).then((candidates) => {
        if (menuTokenRef.current !== token || candidates.length === 0) return;
        const currentItems = optionsRef.current.getContextMenuItems?.(entry, {
          permanent,
          folderOrder: optionsRef.current.folderOrder,
          rename: optionsRef.current.onRename
            ? () => optionsRef.current.rename.start(entry)
            : undefined,
        });
        if (!currentItems || menuTokenRef.current !== token) return;
        setStored((current) =>
          current?.kind === 'files' && current.token === token
            ? { ...current, items: currentItems }
            : current,
        );
      });
    }
  }, []);

  const openColumns = (event: ReactMouseEvent<HTMLElement>) => {
    if (availableColumns.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    menuTokenRef.current += 1;
    setStored({ kind: 'columns', x: event.clientX, y: event.clientY });
  };

  const menu = useMemo<OpenContextMenu | null>(() => {
    if (!stored) return null;
    if (stored.kind === 'files') {
      return { x: stored.x, y: stored.y, items: stored.items };
    }
    return {
      x: stored.x,
      y: stored.y,
      items: [
        ...availableColumns.map((key) => ({
          label: columnLabels[key],
          checked: visibleColumns.includes(key),
          keepOpen: true,
          onClick: () => toggleColumn(key),
        })),
        ...(onToggleFoldersFirst
          ? [
              { separator: true as const },
              {
                label: t('settings.foldersFirst'),
                checked: foldersFirst,
                keepOpen: true,
                onClick: onToggleFoldersFirst,
              },
            ]
          : []),
        { separator: true },
        { label: t('filePane.resetColumnWidths'), onClick: resetColumnWidths },
      ],
    };
  }, [
    availableColumns,
    columnLabels,
    foldersFirst,
    onToggleFoldersFirst,
    resetColumnWidths,
    stored,
    t,
    toggleColumn,
    visibleColumns,
  ]);

  return { menu, close, openFiles, openColumns };
}
