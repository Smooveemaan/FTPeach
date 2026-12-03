import type { MouseEvent as ReactMouseEvent } from 'react';
import { useCallback, useMemo, useRef, useState } from 'react';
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
  t: Translate;
}

export interface OpenContextMenu {
  x: number;
  y: number;
  items: MenuItem[];
}

type StoredMenu =
  | { kind: 'files'; x: number; y: number; items: MenuItem[] }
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
  t,
}: FileContextMenuOptions): FileContextMenuModel {
  const [stored, setStored] = useState<StoredMenu | null>(null);

  const optionsRef = useRef({ getContextMenuItems, folderOrder, onRename, rename });
  optionsRef.current = { getContextMenuItems, folderOrder, onRename, rename };

  const openFiles = useCallback((event: ReactMouseEvent<HTMLElement>, entry: FileEntry | null) => {
    const { getContextMenuItems, folderOrder, onRename, rename } = optionsRef.current;
    event.preventDefault();
    event.stopPropagation();
    // The application decides where Rename goes among its own items.
    const items = getContextMenuItems
      ? getContextMenuItems(entry, {
          permanent: event.shiftKey,
          folderOrder,
          rename: entry && onRename ? () => rename.start(entry) : undefined,
        })
      : [];
    if (items.length === 0) return;
    setStored({ kind: 'files', x: event.clientX, y: event.clientY, items });

    if (entry && !entry.isDirectory) {
      void preloadOpenWithCandidates(entry.name).then((candidates) => {
        if (candidates.length > 0) {
          const currentItems = optionsRef.current.getContextMenuItems?.(entry, {
            permanent: event.shiftKey,
            folderOrder: optionsRef.current.folderOrder,
            rename: optionsRef.current.onRename
              ? () => optionsRef.current.rename.start(entry)
              : undefined,
          });
          if (currentItems) {
            setStored((current) =>
              current?.kind === 'files' ? { ...current, items: currentItems } : current,
            );
          }
        }
      });
    }
  }, []);

  const openColumns = (event: ReactMouseEvent<HTMLElement>) => {
    if (availableColumns.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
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
        { separator: true },
        { label: t('filePane.resetColumnWidths'), onClick: resetColumnWidths },
      ],
    };
  }, [availableColumns, columnLabels, resetColumnWidths, stored, t, toggleColumn, visibleColumns]);

  return { menu, close: () => setStored(null), openFiles, openColumns };
}
