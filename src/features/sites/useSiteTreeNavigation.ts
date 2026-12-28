import type { KeyboardEvent } from 'react';
import { useRef } from 'react';
import { hostPlatform } from '../../platform/os.ts';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import type { VisibleTreeRow } from './siteManagerModel.ts';
import type { SiteDeleteTarget } from './useSiteManagerDialogState.ts';

interface UseSiteTreeNavigationOptions {
  activeId: string | null;
  visibleRows: readonly VisibleTreeRow[];
  entriesById: ReadonlyMap<string, ManagedSite>;
  selectedIds?: ReadonlySet<string> | undefined;
  onFocusRow: (id: string) => void;
  onSelect: (entry: ManagedSite) => void;
  onExtendRange?: ((entry: ManagedSite) => void) | undefined;
  onToggleSelect?: ((entry: ManagedSite) => void) | undefined;
  onSelectAll?: (() => void) | undefined;
  onClearMultiSelection?: (() => void) | undefined;
  onConnect: (site: ManagedSite) => void;
  onMoveEntry?:
    ((id: string, kind: string | undefined, delta: number) => void | Promise<void>) | undefined;
  onRequestDelete: (target: SiteDeleteTarget) => void;
  onRequestDeleteMultiple?: ((targets: SiteDeleteTarget[]) => void) | undefined;
  onStartRenameFolder: (folder: ManagedSite) => void;
  onStartRenameSite: (site: ManagedSite) => void;
  onToggleFolder?: ((id: string) => void) | undefined;
}

export interface SiteTreeNavigationModel {
  handleKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  registerFocusNode: (id: string) => (node: HTMLElement | null) => void;
  focusRowById: (id: string) => void;
}

export function useSiteTreeNavigation({
  activeId,
  visibleRows,
  entriesById,
  selectedIds,
  onFocusRow,
  onSelect,
  onExtendRange,
  onToggleSelect,
  onSelectAll,
  onClearMultiSelection,
  onConnect,
  onMoveEntry,
  onRequestDelete,
  onRequestDeleteMultiple,
  onStartRenameFolder,
  onStartRenameSite,
  onToggleFolder,
}: UseSiteTreeNavigationOptions): SiteTreeNavigationModel {
  const rowNodesRef = useRef(new Map<string, HTMLElement>());
  const focusCallbacksRef = useRef(new Map<string, (node: HTMLElement | null) => void>());
  const registerFocusNode = (id: string) => {
    let cb = focusCallbacksRef.current.get(id);
    if (!cb) {
      cb = (node: HTMLElement | null): void => {
        if (node) rowNodesRef.current.set(id, node);
        else rowNodesRef.current.delete(id);
      };
      focusCallbacksRef.current.set(id, cb);
    }
    return cb;
  };

  const focusRowById = (id: string) => {
    onFocusRow(id);
    rowNodesRef.current.get(id)?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (activeId != null || !(event.target instanceof Element)) return;
    const row = event.target.closest<HTMLElement>('[role="treeitem"][data-row-id]');
    if (!row || event.target !== row) return;

    const id = row.dataset.rowId;
    const kind = row.dataset.kind;
    if (!id) return;
    const entry = entriesById.get(id);
    if (!entry) return;

    const isMac = hostPlatform() === 'macos';
    const primaryMod = isMac ? event.metaKey : event.ctrlKey || event.metaKey;
    const isMulti = (selectedIds?.size ?? 0) > 1;

    if (primaryMod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'a') {
      if (onSelectAll) {
        event.preventDefault();
        onSelectAll();
      }
      return;
    }

    if (event.key === 'Escape' && isMulti && onClearMultiSelection) {
      event.preventDefault();
      event.stopPropagation();
      onClearMultiSelection();
      return;
    }

    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      if (!isMulti && onMoveEntry) void onMoveEntry(id, kind, event.key === 'ArrowDown' ? 1 : -1);
      return;
    }

    const index = visibleRows.findIndex((candidate) => candidate.id === id);
    const currentRow = index >= 0 ? visibleRows[index] : undefined;
    const rtl = document.documentElement.dir === 'rtl';
    const expandKey = rtl ? 'ArrowLeft' : 'ArrowRight';
    const collapseKey = rtl ? 'ArrowRight' : 'ArrowLeft';

    const moveToRow = (target: VisibleTreeRow | undefined) => {
      if (!target) return;
      focusRowById(target.id);
      if (event.shiftKey && onExtendRange) onExtendRange(target.entry);
    };

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveToRow(visibleRows[index + 1]);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveToRow(visibleRows[index - 1]);
    } else if (event.key === 'Home') {
      event.preventDefault();
      moveToRow(visibleRows[0]);
    } else if (event.key === 'End') {
      event.preventDefault();
      moveToRow(visibleRows.at(-1));
    } else if (event.key === expandKey && kind === 'folder' && currentRow) {
      event.preventDefault();
      if (!currentRow.hasChildren) return;
      if (!currentRow.expanded && onToggleFolder) {
        onToggleFolder(id);
      } else {
        const nextRow = visibleRows[index + 1];
        if (nextRow && nextRow.parentId === id) focusRowById(nextRow.id);
      }
    } else if (event.key === collapseKey && currentRow) {
      if (kind === 'folder' && currentRow.expanded && currentRow.hasChildren && onToggleFolder) {
        event.preventDefault();
        onToggleFolder(id);
      } else if (entry.parentId) {
        event.preventDefault();
        focusRowById(entry.parentId);
      }
    } else if (event.key === ' ') {
      event.preventDefault();
      if (primaryMod && onToggleSelect) onToggleSelect(entry);
      else onSelect(entry);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (isMulti) return;
      if (kind === 'folder') {
        if (currentRow?.hasChildren && onToggleFolder) onToggleFolder(id);
        else onSelect(entry);
      } else {
        onConnect(entry);
      }
    } else if (event.key === 'F2') {
      if (isMulti) return;
      event.preventDefault();
      if (kind === 'folder') onStartRenameFolder(entry);
      else onStartRenameSite(entry);
    } else if (event.key === 'Delete') {
      event.preventDefault();
      if (isMulti && selectedIds && onRequestDeleteMultiple) {
        const targets: SiteDeleteTarget[] = [];
        for (const selectedRowId of selectedIds) {
          const item = entriesById.get(selectedRowId);
          if (!item) continue;
          targets.push({
            kind: item.kind === 'folder' ? 'folder' : 'site',
            id: item.id,
            name: item.name,
          });
        }
        if (targets.length > 0) {
          onRequestDeleteMultiple(targets);
          return;
        }
      }
      onRequestDelete({ kind: kind === 'folder' ? 'folder' : 'site', id, name: entry.name });
    }
  };

  return {
    handleKeyDown,
    registerFocusNode,
    focusRowById,
  };
}
