import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import ContextMenu from '../../components/ContextMenu.tsx';
import type { MenuItem } from '../../components/MenuItems.tsx';
import Icon from '../../components/Icon.tsx';
import { getInterfaceScale } from '../../platform/interfaceScale.ts';
import { animateFlipOffset, animateHeightReveal } from '../../shared/motion.ts';
import { FolderRowActions, FolderRowBody, RowRenameInput } from './components/SiteRowBody.tsx';
import {
  RootDropZone,
  SiteTreeDragOverlay,
  SortableFolderRow,
  SortableSiteRow,
} from './components/SiteTreeRows.tsx';
import type { SiteTreeRowNodeRef } from './components/SiteTreeRows.tsx';
import { FOLDERS, resolveEffectiveDragIds, ROOT } from './siteDragModel.ts';
import {
  buildVisibleTreeRows,
  canCreateSubfolder,
  folderBranchStats,
  folderDepth,
  orderedFolderOptions,
} from './siteManagerModel.ts';
import type { VisibleTreeRow } from './siteManagerModel.ts';
import { moveEntriesMenuItems, siteMenuItems } from './siteMenuItems.ts';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import type { Translate } from '../../shared/translate.ts';
import type { SiteDeleteTarget } from './useSiteManagerDialogState.ts';
import type { useSiteDragController } from './useSiteDragController.ts';
import { useSiteTreeNavigation } from './useSiteTreeNavigation.ts';

type SiteDragController = ReturnType<typeof useSiteDragController>;
interface TreeContextMenu {
  x: number;
  y: number;
  items: MenuItem[];
}

export interface SiteTreeProps extends Pick<
  SiteDragController,
  | 'activeId'
  | 'activeEntry'
  | 'overlayRect'
  | 'canCollapseSource'
  | 'localEntries'
  | 'containers'
  | 'dragContentHeight'
  | 'entriesById'
  | 'dropTargetFolderId'
  | 'dropTargetRoot'
  | 'rowShifts'
> {
  activeDragIds?: readonly string[] | undefined;
  /** Precomputed visible rows from SiteManagerDialog to avoid duplicate tree walks. */
  visibleRows?: readonly VisibleTreeRow[] | undefined;
  isLocalPathManager?: boolean;
  isNarrow?: boolean;
  showEmptyState?: boolean;
  onEmptyAddItem?: () => void;
  onEmptyImport?: () => void;
  searchQuery?: string;
  selectedId: string | null;
  selectedIds?: ReadonlySet<string> | undefined;
  focusedRowId: string | null;
  onFocusRow: (id: string) => void;
  onSelect: (entry: ManagedSite, event?: MouseEvent<HTMLDivElement>) => void;
  onContextSelect?: ((entry: ManagedSite) => void) | undefined;
  onExtendRange?: ((entry: ManagedSite) => void) | undefined;
  onToggleSelect?: ((entry: ManagedSite) => void) | undefined;
  onSelectAll?: (() => void) | undefined;
  onClearSelection?: (() => void) | undefined;
  onClearMultiSelection?: (() => void) | undefined;
  onRowPointerDown: SiteDragController['handleRowPointerDown'];
  addingFolder: boolean;
  addingFolderParentId: string | null;
  newFolderName: string;
  onNewFolderNameChange: (name: string) => void;
  onCommitAddFolder: () => void | Promise<void>;
  onCancelAddFolder: () => void;
  expandedFolderIds: Set<string>;
  renamingFolderId: string | null;
  renameFolderName: string;
  renamingSiteId: string | null;
  renameSiteName: string;
  onRenameFolderNameChange: (name: string) => void;
  onCommitRenameFolder: (folder: ManagedSite) => void | Promise<void>;
  onCancelRenameFolder: () => void;
  onRenameSiteNameChange: (name: string) => void;
  onCommitRenameSite: (site: ManagedSite) => void | Promise<void>;
  onCancelRenameSite: () => void;
  onStartRenameSite: (site: ManagedSite) => void;
  onToggleFolder: (id: string) => void;
  onStartRenameFolder: (folder: ManagedSite) => void;
  onRequestDelete: (target: SiteDeleteTarget) => void;
  onRequestDeleteMultiple?: ((targets: SiteDeleteTarget[]) => void) | undefined;
  onConnect: (site: ManagedSite) => void;
  onDuplicate: (site: ManagedSite) => void;
  onMoveToFolder?: (site: ManagedSite, targetFolderId: string | null) => void;
  onMoveMultipleToFolder?:
    ((ids: readonly string[], targetFolderId: string | null) => void) | undefined;
  onCreateInFolder: (folderId: string) => void;
  onCreateSubfolderInFolder: (folderId: string) => void;
  onCreateRootBookmark?: (() => void) | undefined;
  onCreateRootFolder?: (() => void) | undefined;
  onMoveEntry?:
    ((id: string, kind: string | undefined, delta: number) => void | Promise<void>) | undefined;
  reorderEnabled?: boolean;
  registerRowNode: (id: string) => SiteTreeRowNodeRef;
  registerRootZoneNode?: (node: HTMLElement | null) => void;
  registerOverlayNode?: ((node: HTMLElement | null) => void) | undefined;
  t: Translate;
}

export default function SiteTree({
  visibleRows: visibleRowsProp,
  isLocalPathManager = false,
  isNarrow = false,
  showEmptyState = false,
  onEmptyAddItem,
  onEmptyImport,
  searchQuery = '',
  selectedId,
  selectedIds,
  focusedRowId,
  onFocusRow,
  onSelect,
  onContextSelect,
  onExtendRange,
  onToggleSelect,
  onSelectAll,
  onClearSelection,
  onClearMultiSelection,
  onRowPointerDown,
  activeId,
  activeDragIds = [],
  activeEntry,
  overlayRect,
  canCollapseSource,
  localEntries,
  addingFolder,
  addingFolderParentId,
  newFolderName,
  onNewFolderNameChange,
  onCommitAddFolder,
  onCancelAddFolder,
  containers,
  dragContentHeight,
  entriesById,
  expandedFolderIds,
  renamingFolderId,
  renameFolderName,
  renamingSiteId,
  renameSiteName,
  dropTargetFolderId,
  dropTargetRoot,
  rowShifts,
  onRenameFolderNameChange,
  onCommitRenameFolder,
  onCancelRenameFolder,
  onRenameSiteNameChange,
  onCommitRenameSite,
  onCancelRenameSite,
  onStartRenameSite,
  onToggleFolder,
  onStartRenameFolder,
  onRequestDelete,
  onRequestDeleteMultiple,
  onConnect,
  onDuplicate,
  onMoveToFolder,
  onMoveMultipleToFolder,
  onCreateInFolder,
  onCreateSubfolderInFolder,
  onCreateRootBookmark,
  onCreateRootFolder,
  onMoveEntry,
  reorderEnabled = true,
  registerRowNode,
  registerRootZoneNode,
  registerOverlayNode,
  t,
}: SiteTreeProps) {
  const [contextMenu, setContextMenu] = useState<TreeContextMenu | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const prevTreeMotionRef = useRef<{
    initialized: boolean;
    scope: boolean;
    searching: boolean;
    expanded: Set<string>;
    rowTops: Map<string, number>;
  }>({
    initialized: false,
    scope: isLocalPathManager,
    searching: false,
    expanded: new Set(),
    rowTops: new Map(),
  });
  const listRef = useRef<HTMLDivElement>(null);
  const suppressEmptyClickRef = useRef(false);
  const isSearching = searchQuery.trim().length > 0;
  const expandedKey = useMemo(() => [...expandedFolderIds].sort().join('\0'), [expandedFolderIds]);

  useLayoutEffect(() => {
    const root = contentRef.current;
    const prev = prevTreeMotionRef.current;
    const nextExpanded = new Set(expandedFolderIds);
    const nextTops = new Map<string, number>();

    if (root && !isSearching && !activeId) {
      const rows = root.querySelectorAll<HTMLElement>('[data-row-id]');
      const sameContext = prev.initialized && prev.scope === isLocalPathManager && !prev.searching;
      const newlyExpanded: string[] = [];
      let collapsedAny = false;
      if (sameContext) {
        for (const id of nextExpanded) {
          if (!prev.expanded.has(id)) newlyExpanded.push(id);
        }
        for (const id of prev.expanded) {
          if (!nextExpanded.has(id)) {
            collapsedAny = true;
            break;
          }
        }
      }

      const scale = getInterfaceScale();
      for (const row of rows) {
        const id = row.dataset.rowId;
        if (!id) continue;
        const top = row.getBoundingClientRect().top;
        nextTops.set(id, top);
        if (collapsedAny && newlyExpanded.length === 0) {
          const prevTop = prev.rowTops.get(id);
          if (prevTop !== undefined) {
            animateFlipOffset(row, 'y', (prevTop - top) / scale, 150);
          }
        }
      }

      for (const id of newlyExpanded) {
        for (const row of rows) {
          if (row.dataset.rowId !== id) continue;
          const group = row.querySelector<HTMLElement>(':scope > .site-manage-folder-children');
          animateHeightReveal(group, 150);
          break;
        }
      }
    }

    prevTreeMotionRef.current = {
      initialized: true,
      scope: isLocalPathManager,
      searching: isSearching,
      expanded: nextExpanded,
      rowTops: nextTops,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandedKey, isLocalPathManager, isSearching, activeId]);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [isLocalPathManager]);

  const computedVisibleRows = useMemo(
    () => visibleRowsProp ?? buildVisibleTreeRows(localEntries, expandedFolderIds, searchQuery),
    [expandedFolderIds, localEntries, searchQuery, visibleRowsProp],
  );
  const hasVisibleFolders = isSearching
    ? computedVisibleRows.some((row) => row.kind === 'folder')
    : addingFolder || containers[FOLDERS].length > 0;
  const visibleRowById = useMemo(
    () => new Map<string, VisibleTreeRow>(computedVisibleRows.map((row) => [row.id, row])),
    [computedVisibleRows],
  );
  const folderOptions = useMemo(() => orderedFolderOptions(localEntries), [localEntries]);

  // Roving tabindex: exactly one visible row holds tabIndex=0 at any time.
  const activeTabStopId = useMemo(() => {
    if (focusedRowId && visibleRowById.has(focusedRowId)) return focusedRowId;
    if (selectedId && visibleRowById.has(selectedId)) return selectedId;
    return computedVisibleRows[0]?.id ?? null;
  }, [computedVisibleRows, focusedRowId, selectedId, visibleRowById]);

  const { handleKeyDown, registerFocusNode, focusRowById } = useSiteTreeNavigation({
    activeId,
    visibleRows: computedVisibleRows,
    entriesById,
    selectedIds,
    onFocusRow,
    onSelect: (entry) => onSelect(entry),
    onExtendRange,
    onToggleSelect,
    onSelectAll,
    onClearMultiSelection,
    onConnect,
    onMoveEntry: isSearching ? undefined : onMoveEntry,
    onRequestDelete,
    onRequestDeleteMultiple,
    onStartRenameFolder,
    onStartRenameSite,
    onToggleFolder: isSearching ? undefined : onToggleFolder,
  });

  const isMultiSelected = (selectedIds?.size ?? 0) > 1;
  const isRowSelected = (id: string) =>
    selectedIds && selectedIds.size > 0 ? selectedIds.has(id) : selectedId === id;
  const multiDragSet = useMemo(
    () => (activeDragIds.length > 1 ? new Set(activeDragIds) : null),
    [activeDragIds],
  );

  const openContextMenu = (e: MouseEvent, items: MenuItem[], entry?: ManagedSite) => {
    e.preventDefault();
    e.stopPropagation();
    if (entry && !isRowSelected(entry.id)) {
      onContextSelect?.(entry);
    }
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const multiSelectionMenuItems = (clickedId: string): MenuItem[] => {
    const visibleOrder = computedVisibleRows.map((row) => row.id);
    const effectiveIds = resolveEffectiveDragIds(selectedIds, clickedId, entriesById, visibleOrder);
    const moveSubmenu: MenuItem[] | undefined =
      onMoveMultipleToFolder && (folderOptions.length > 0 || effectiveIds.length > 0)
        ? moveEntriesMenuItems(
            effectiveIds,
            folderOptions,
            localEntries,
            entriesById,
            containers,
            t,
            (targetFolderId) => onMoveMultipleToFolder(effectiveIds, targetFolderId),
          )
        : undefined;

    const deleteTargets: SiteDeleteTarget[] = [];
    if (selectedIds) {
      for (const id of selectedIds) {
        const entry = entriesById.get(id);
        if (!entry) continue;
        deleteTargets.push({
          kind: entry.kind === 'folder' ? 'folder' : 'site',
          id: entry.id,
          name: entry.name,
        });
      }
    }

    return [
      ...(moveSubmenu
        ? [
            {
              label: t('siteManagerDialog.moveToFolder'),
              submenu: moveSubmenu,
            },
            { separator: true },
          ]
        : []),
      {
        label: t('paneMenu.delete'),
        danger: true,
        onClick: () => {
          if (deleteTargets.length > 1 && onRequestDeleteMultiple) {
            onRequestDeleteMultiple(deleteTargets);
          } else if (deleteTargets[0]) {
            onRequestDelete(deleteTargets[0]);
          }
        },
      },
    ];
  };

  const siteActions = {
    onConnect,
    onDuplicate,
    onStartRenameSite,
    onMoveToFolder,
    onRequestDelete,
  };

  const folderMenuItems = (folder: ManagedSite): MenuItem[] => [
    {
      label: t(
        isLocalPathManager
          ? 'siteManagerDialog.newLocalPathInFolder'
          : 'siteManagerDialog.newBookmarkInFolder',
      ),
      onClick: () => onCreateInFolder(folder.id),
    },
    {
      label: t('siteManagerDialog.newSubfolder'),
      disabled: !canCreateSubfolder(folder.id, entriesById),
      onClick: () => onCreateSubfolderInFolder(folder.id),
    },
    { label: t('filePane.rename'), onClick: () => onStartRenameFolder(folder) },
    { separator: true },
    {
      label: t('siteManagerDialog.deleteFolderLabel'),
      danger: true,
      onClick: () => onRequestDelete({ kind: 'folder', id: folder.id, name: folder.name }),
    },
  ];

  const renderNewFolderRow = (depth: number) => (
    <div
      className="site-manage-row is-folder"
      style={{ '--depth': depth } as CSSProperties}
      data-depth={depth}
    >
      <span className="site-manage-chevron is-empty" aria-hidden="true">
        <Icon name="chevronRight" size={12} />
      </span>
      <span className="bm-row-icon" aria-hidden="true">
        <Icon name="folder" size={14} />
      </span>
      <RowRenameInput
        label={t('siteManagerDialog.folderNamePlaceholder')}
        placeholder={t('siteManagerDialog.folderNamePlaceholder')}
        value={newFolderName}
        onChange={onNewFolderNameChange}
        onCommit={onCommitAddFolder}
        onCancel={() => {
          onCancelAddFolder();
          if (addingFolderParentId) focusRowById(addingFolderParentId);
        }}
      />
    </div>
  );

  const allowLiveTransform = reorderEnabled && !isSearching && activeEntry?.kind !== 'folder';

  const renderSiteRow = (site: ManagedSite, depth: number, matchDetail?: string) => {
    const selected = isRowSelected(site.id);
    const items =
      isMultiSelected && selected
        ? multiSelectionMenuItems(site.id)
        : siteMenuItems(site, t, siteActions, folderOptions);
    const shiftY = allowLiveTransform ? (rowShifts.get(site.id) ?? 0) : 0;
    return (
      <SortableSiteRow
        key={site.id}
        site={site}
        depth={depth}
        selected={selected}
        tabIndex={activeTabStopId === site.id ? 0 : -1}
        matchDetail={matchDetail}
        isDragging={activeId === site.id}
        shiftY={shiftY}
        dragDisabled={isSearching}
        isMultiDragMember={
          !reorderEnabled && (activeId === site.id || Boolean(multiDragSet?.has(site.id)))
        }
        t={t}
        onPointerDown={(event) => onRowPointerDown(event, site.id, 'site')}
        onSelect={onSelect}
        onFocusRow={onFocusRow}
        onConnect={onConnect}
        onDuplicate={onDuplicate}
        onRequestDelete={onRequestDelete}
        isRenaming={renamingSiteId === site.id}
        renameSiteName={renameSiteName}
        onRenameNameChange={onRenameSiteNameChange}
        onCommitRename={() => onCommitRenameSite(site)}
        onCancelRename={() => {
          onCancelRenameSite();
          focusRowById(site.id);
        }}
        onContextMenu={(e) => openContextMenu(e, items, site)}
        collapseDraggingSource={Boolean(dropTargetFolderId) && canCollapseSource}
        registerNode={registerRowNode(site.id)}
        focusRef={registerFocusNode(site.id)}
      />
    );
  };

  const renderFolderGroup = (
    folder: ManagedSite,
    depth: number,
    visited = new Set<string>(),
  ): ReactNode => {
    if (visited.has(folder.id)) return null;
    visited.add(folder.id);
    const childIds = containers[folder.id] || [];
    const addingHere = addingFolder && addingFolderParentId === folder.id;
    const stats = folderBranchStats(folder.id, localEntries);
    const hasChildren = stats.hasDirectChildren || addingHere;
    const expanded = addingHere ? true : expandedFolderIds.has(folder.id);
    const isRenaming = renamingFolderId === folder.id;
    const selected = isRowSelected(folder.id);
    const items =
      isMultiSelected && selected ? multiSelectionMenuItems(folder.id) : folderMenuItems(folder);

    const childFolders: ManagedSite[] = [];
    const childSites: ManagedSite[] = [];
    for (const id of childIds) {
      const entry = entriesById.get(id);
      if (!entry) continue;
      if (entry.kind === 'folder') childFolders.push(entry);
      else childSites.push(entry);
    }

    return (
      <SortableFolderRow
        key={folder.id}
        folder={folder}
        depth={depth}
        selected={selected}
        tabIndex={activeTabStopId === folder.id ? 0 : -1}
        expanded={expanded}
        hasChildren={hasChildren}
        branchItemCount={stats.totalItems}
        isRenaming={isRenaming}
        isDragging={activeId === folder.id}
        isDropTarget={dropTargetFolderId === folder.id}
        isMultiDragMember={
          !reorderEnabled && (activeId === folder.id || Boolean(multiDragSet?.has(folder.id)))
        }
        renameFolderName={renameFolderName}
        onRenameChange={onRenameFolderNameChange}
        onCommitRename={() => onCommitRenameFolder(folder)}
        onCancelRename={() => {
          onCancelRenameFolder();
          focusRowById(folder.id);
        }}
        onPointerDown={(event) => onRowPointerDown(event, folder.id, 'folder')}
        onSelect={onSelect}
        onFocusRow={onFocusRow}
        onToggle={() => onToggleFolder(folder.id)}
        onRequestDelete={onRequestDelete}
        onContextMenu={(e) => openContextMenu(e, items, folder)}
        registerNode={registerRowNode(folder.id)}
        focusRef={registerFocusNode(folder.id)}
        t={t}
      >
        {expanded && (
          <>
            {addingHere && renderNewFolderRow(depth + 1)}
            {childFolders.map((sub) => renderFolderGroup(sub, depth + 1, visited))}
            {childSites.map((site) => renderSiteRow(site, depth + 1))}
          </>
        )}
      </SortableFolderRow>
    );
  };

  // Search view keeps folder hierarchy intact without drag-and-drop mutation.
  const renderSearchTree = () => {
    if (computedVisibleRows.length === 0) {
      return (
        <div className="site-manager-empty">
          <span>
            {t(
              isLocalPathManager
                ? 'siteManagerDialog.noLocalPathSearchResults'
                : 'siteManagerDialog.noSearchResults',
            )}
          </span>
        </div>
      );
    }
    return computedVisibleRows.map((row) => {
      if (row.kind === 'folder') {
        const folder = row.entry;
        const selected = isRowSelected(folder.id);
        const items =
          isMultiSelected && selected
            ? multiSelectionMenuItems(folder.id)
            : folderMenuItems(folder);
        return (
          <div
            key={folder.id}
            ref={registerFocusNode(folder.id)}
            className={`site-manage-row is-folder${selected ? ' is-selected' : ''}`}
            style={{ '--depth': row.depth } as CSSProperties}
            role="treeitem"
            aria-label={folder.name}
            aria-level={row.depth + 1}
            aria-selected={selected}
            tabIndex={activeTabStopId === folder.id ? 0 : -1}
            data-row-id={folder.id}
            data-kind="folder"
            data-depth={row.depth}
            data-selected={selected ? 'true' : undefined}
            onFocus={() => onFocusRow(folder.id)}
            onClick={(e) => {
              if (e.target instanceof Element && e.target.closest('button, input')) return;
              onSelect(folder, e);
            }}
            onContextMenu={(e) => openContextMenu(e, items, folder)}
          >
            {renamingFolderId === folder.id ? (
              <>
                <span
                  className={`site-manage-chevron${row.hasChildren ? '' : ' is-empty'}`}
                  aria-hidden="true"
                  data-expanded={row.expanded ? 'true' : undefined}
                >
                  <Icon name="chevronRight" size={12} />
                </span>
                <span className="bm-row-icon" aria-hidden="true">
                  <Icon name="folder" size={14} />
                </span>
                <RowRenameInput
                  label={t('filePane.rename')}
                  value={renameFolderName}
                  onChange={onRenameFolderNameChange}
                  onCommit={() => onCommitRenameFolder(folder)}
                  onCancel={() => {
                    onCancelRenameFolder();
                    focusRowById(folder.id);
                  }}
                />
              </>
            ) : (
              <>
                <FolderRowBody
                  name={folder.name}
                  hasChildren={row.hasChildren}
                  expanded={row.expanded}
                />
                {row.branchItemCount > 0 && (
                  <span className="bm-folder-count" aria-hidden="true">
                    {row.branchItemCount}
                  </span>
                )}
                <FolderRowActions folder={folder} onRequestDelete={onRequestDelete} t={t} />
              </>
            )}
          </div>
        );
      }
      return renderSiteRow(row.entry, row.depth, row.matchDetail);
    });
  };

  return (
    <>
      <div
        ref={listRef}
        className={`site-manage-list${hasVisibleFolders ? ' has-folders' : ''}${
          activeId ? ' is-dragging' : ''
        }${isMultiSelected ? ' is-multi-select' : ''}`}
        onPointerDown={(e) => {
          // Clicking empty space while an inline rename/add input is focused should
          // only commit or cancel that input, not also clear the current selection.
          suppressEmptyClickRef.current = Boolean(
            document.activeElement?.closest('.site-manage-list input') &&
            !(e.target instanceof Element && e.target.closest('input')),
          );
        }}
        onClick={(e) => {
          if (suppressEmptyClickRef.current) {
            suppressEmptyClickRef.current = false;
            return;
          }
          if (activeId != null || !onClearSelection) return;
          if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
          if (
            e.target instanceof Element &&
            e.target.closest('.site-manage-row, button, input, .site-manager-empty')
          ) {
            return;
          }
          onClearSelection();
        }}
        onContextMenu={(e) => {
          if (
            e.target instanceof Element &&
            e.target.closest('[role="treeitem"], .site-manage-row, button, input')
          ) {
            return;
          }
          const rootItems: MenuItem[] = [];
          if (onCreateRootBookmark) {
            rootItems.push({
              label: t(
                isLocalPathManager
                  ? 'siteManagerDialog.addLocalBookmark'
                  : 'siteManagerDialog.addBookmark',
              ),
              onClick: onCreateRootBookmark,
            });
          }
          if (onCreateRootFolder) {
            rootItems.push({
              label: t('siteManagerDialog.newFolder'),
              onClick: onCreateRootFolder,
            });
          }
          if (rootItems.length > 0) openContextMenu(e, rootItems);
        }}
      >
        <div
          ref={contentRef}
          className="site-manage-content"
          role="tree"
          aria-multiselectable="true"
          aria-label={t(
            isLocalPathManager
              ? 'siteManagerDialog.titleLocalPathList'
              : 'siteManagerDialog.titleList',
          )}
          onKeyDown={handleKeyDown}
          style={dragContentHeight != null ? { minHeight: dragContentHeight } : undefined}
        >
          {isSearching ? (
            renderSearchTree()
          ) : (
            <>
              {localEntries.length === 0 && !addingFolder && showEmptyState && (
                <div className="site-manager-empty">
                  <span>
                    {t(
                      isLocalPathManager ? 'siteManager.emptyLocalPaths' : 'siteManager.emptyList',
                    )}
                  </span>
                  {(onEmptyAddItem || onEmptyImport) && (
                    <div className="bm-empty-actions">
                      {onEmptyAddItem && (
                        <button
                          type="button"
                          className="btn btn-primary"
                          data-action="empty-add-item"
                          onClick={onEmptyAddItem}
                        >
                          {t(
                            isLocalPathManager
                              ? 'siteManagerDialog.addLocalBookmark'
                              : 'siteManagerDialog.addBookmark',
                          )}
                        </button>
                      )}
                      {onEmptyImport && (
                        <button
                          type="button"
                          className="btn"
                          data-action="empty-import"
                          onClick={onEmptyImport}
                        >
                          {t('siteManagerDialog.importBookmarks')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
              {addingFolder && addingFolderParentId === null && renderNewFolderRow(0)}
              {containers[FOLDERS].map((id) => entriesById.get(id))
                .filter((folder): folder is ManagedSite => folder != null)
                .map((folder) => renderFolderGroup(folder, 0))}
              <RootDropZone isDropTarget={dropTargetRoot} registerNode={registerRootZoneNode}>
                {containers[ROOT].map((id) => entriesById.get(id))
                  .filter((site): site is ManagedSite => site != null)
                  .map((site) => renderSiteRow(site, 0))}
              </RootDropZone>
            </>
          )}
        </div>
      </div>
      <SiteTreeDragOverlay
        activeEntry={activeEntry}
        activeDepth={activeEntry ? folderDepth(activeEntry.parentId, entriesById) : 0}
        activeFolderHasChildren={
          activeEntry?.kind === 'folder' ? (containers[activeEntry.id]?.length ?? 0) > 0 : false
        }
        hasFolders={hasVisibleFolders}
        isNarrow={isNarrow}
        dragCount={activeDragIds.length}
        overlayRect={overlayRect}
        registerNode={registerOverlayNode}
      />
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenu.items}
          onClose={() => setContextMenu(null)}
        />
      )}
    </>
  );
}
