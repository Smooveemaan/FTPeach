import { useMemo, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import { DndContext } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import ContextMenu from '../../components/ContextMenu.tsx';
import type { MenuItem } from '../../components/MenuItems.tsx';
import Icon from '../../components/Icon.tsx';
import { FolderRowActions, FolderRowBody, RowRenameInput } from './components/SiteRowBody.tsx';
import {
  RootDropZone,
  SiteTreeDragOverlay,
  SortableFolderRow,
  SortableSiteRow,
} from './components/SiteTreeRows.tsx';
import type { SiteTreeRowNodeRef } from './components/SiteTreeRows.tsx';
import { canMoveEntriesToFolder, FOLDERS, resolveEffectiveDragIds, ROOT } from './siteDragModel.ts';
import {
  buildVisibleTreeRows,
  canCreateSubfolder,
  folderBranchStats,
  folderDepth,
  orderedFolderOptions,
} from './siteManagerModel.ts';
import type { VisibleTreeRow } from './siteManagerModel.ts';
import { siteMenuItems } from './siteMenuItems.ts';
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
  | 'sensors'
  | 'collisionDetection'
  | 'modifiers'
  | 'activeId'
  | 'activeEntry'
  | 'activeRect'
  | 'canCollapseSource'
  | 'localEntries'
  | 'containers'
  | 'dragContentHeight'
  | 'entriesById'
  | 'dropTargetFolderId'
  | 'dropTargetRoot'
> {
  activeDragIds?: readonly string[] | undefined;
  dropIndicator?: SiteDragController['dropIndicator'] | undefined;
  isLocalPathManager?: boolean;
  showEmptyState?: boolean;
  onEmptyAddItem?: () => void;
  onEmptyImport?: () => void;
  searchQuery?: string;
  selectedId: string | null;
  selectedIds?: ReadonlySet<string> | undefined;
  focusedRowId: string | null;
  onFocusRow: (id: string) => void;
  onSelect: (entry: ManagedSite, event?: MouseEvent<HTMLDivElement>) => void;
  onExtendRange?: ((entry: ManagedSite) => void) | undefined;
  onToggleSelect?: ((entry: ManagedSite) => void) | undefined;
  onSelectAll?: (() => void) | undefined;
  onClearSelection?: (() => void) | undefined;
  onClearMultiSelection?: (() => void) | undefined;
  onDragStart: SiteDragController['handleDragStart'];
  onDragOver: SiteDragController['handleDragOver'];
  onDragEnd: SiteDragController['handleDragEnd'];
  onDragCancel: SiteDragController['handleDragCancel'];
  addingFolder: boolean;
  addingFolderParentId: string | null;
  newFolderName: string;
  onNewFolderNameChange: (name: string) => void;
  onCommitAddFolder: () => void;
  onCancelAddFolder: () => void;
  expandedFolderIds: Set<string>;
  renamingFolderId: string | null;
  renameFolderName: string;
  renamingSiteId: string | null;
  renameSiteName: string;
  onRenameFolderNameChange: (name: string) => void;
  onCommitRenameFolder: (folder: ManagedSite) => void;
  onCancelRenameFolder: () => void;
  onRenameSiteNameChange: (name: string) => void;
  onCommitRenameSite: (site: ManagedSite) => void;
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
  onMoveEntry?:
    ((id: string, kind: string | undefined, delta: number) => void | Promise<void>) | undefined;
  reorderEnabled?: boolean;
  registerRowNode: (id: string) => SiteTreeRowNodeRef;
  t: Translate;
}

export default function SiteTree({
  isLocalPathManager = false,
  showEmptyState = false,
  onEmptyAddItem,
  onEmptyImport,
  searchQuery = '',
  selectedId,
  selectedIds,
  focusedRowId,
  onFocusRow,
  onSelect,
  onExtendRange,
  onToggleSelect,
  onSelectAll,
  onClearSelection,
  onClearMultiSelection,
  sensors,
  collisionDetection,
  modifiers,
  onDragStart,
  onDragOver,
  onDragEnd,
  onDragCancel,
  activeId,
  activeDragIds = [],
  activeEntry,
  activeRect,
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
  dropIndicator = null,
  dropTargetFolderId,
  dropTargetRoot,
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
  onMoveEntry,
  reorderEnabled = true,
  registerRowNode,
  t,
}: SiteTreeProps) {
  const [contextMenu, setContextMenu] = useState<TreeContextMenu | null>(null);
  const suppressEmptyClickRef = useRef(false);
  const isSearching = searchQuery.trim().length > 0;

  const visibleRows = useMemo(
    () => buildVisibleTreeRows(localEntries, expandedFolderIds, searchQuery),
    [expandedFolderIds, localEntries, searchQuery],
  );
  const visibleRowById = useMemo(
    () => new Map<string, VisibleTreeRow>(visibleRows.map((row) => [row.id, row])),
    [visibleRows],
  );
  const folderOptions = useMemo(() => orderedFolderOptions(localEntries), [localEntries]);

  // Roving tabindex: exactly one visible row holds tabIndex=0 at any time.
  const activeTabStopId = useMemo(() => {
    if (focusedRowId && visibleRowById.has(focusedRowId)) return focusedRowId;
    if (selectedId && visibleRowById.has(selectedId)) return selectedId;
    return visibleRows[0]?.id ?? null;
  }, [focusedRowId, selectedId, visibleRowById, visibleRows]);

  const { handleKeyDown, registerFocusNode } = useSiteTreeNavigation({
    activeId,
    visibleRows,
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

  const openContextMenu = (e: MouseEvent, items: MenuItem[]) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const multiSelectionMenuItems = (clickedId: string): MenuItem[] => {
    const visibleOrder = visibleRows.map((row) => row.id);
    const effectiveIds = resolveEffectiveDragIds(selectedIds, clickedId, entriesById, visibleOrder);
    const moveSubmenu: MenuItem[] | undefined =
      onMoveMultipleToFolder && (folderOptions.length > 0 || effectiveIds.length > 0)
        ? [
            {
              label: t('siteManagerDialog.noFolder'),
              disabled: !canMoveEntriesToFolder(
                effectiveIds,
                null,
                localEntries,
                entriesById,
                containers,
              ),
              onClick: () => onMoveMultipleToFolder(effectiveIds, null),
            },
            ...(folderOptions.length > 0 ? [{ separator: true }] : []),
            ...folderOptions.map((option) => ({
              label: option.label,
              disabled: !canMoveEntriesToFolder(
                effectiveIds,
                option.id,
                localEntries,
                entriesById,
                containers,
              ),
              onClick: () => onMoveMultipleToFolder(effectiveIds, option.id),
            })),
          ]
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
        onCancel={onCancelAddFolder}
      />
    </div>
  );

  const allowLiveTransform =
    reorderEnabled && !isSearching && dropTargetFolderId == null && activeDragIds.length <= 1;

  const renderSiteRow = (site: ManagedSite, depth: number, matchDetail?: string) => {
    const selected = isRowSelected(site.id);
    const items =
      isMultiSelected && selected
        ? multiSelectionMenuItems(site.id)
        : siteMenuItems(site, t, siteActions, folderOptions);
    return (
      <SortableSiteRow
        key={site.id}
        site={site}
        depth={depth}
        selected={selected}
        tabIndex={activeTabStopId === site.id ? 0 : -1}
        matchDetail={matchDetail}
        reorderEnabled={allowLiveTransform}
        dragDisabled={isSearching}
        isMultiDragMember={Boolean(multiDragSet?.has(site.id))}
        dropIndicatorPosition={dropIndicator?.rowId === site.id ? dropIndicator.position : null}
        t={t}
        onSelect={onSelect}
        onFocusRow={onFocusRow}
        onConnect={onConnect}
        onDuplicate={onDuplicate}
        onRequestDelete={onRequestDelete}
        isRenaming={renamingSiteId === site.id}
        renameSiteName={renameSiteName}
        onRenameNameChange={onRenameSiteNameChange}
        onCommitRename={() => onCommitRenameSite(site)}
        onCancelRename={onCancelRenameSite}
        onContextMenu={(e) => openContextMenu(e, items)}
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

    const childFolderIds = childFolders.map((sub) => sub.id);
    const childSiteIds = childSites.map((site) => site.id);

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
        isDropTarget={dropTargetFolderId === folder.id}
        isMultiDragMember={Boolean(multiDragSet?.has(folder.id))}
        dropIndicatorPosition={dropIndicator?.rowId === folder.id ? dropIndicator.position : null}
        reorderEnabled={allowLiveTransform}
        renameFolderName={renameFolderName}
        onRenameChange={onRenameFolderNameChange}
        onCommitRename={() => onCommitRenameFolder(folder)}
        onCancelRename={onCancelRenameFolder}
        onSelect={onSelect}
        onFocusRow={onFocusRow}
        onToggle={() => onToggleFolder(folder.id)}
        onRequestDelete={onRequestDelete}
        onContextMenu={(e) => openContextMenu(e, items)}
        registerNode={registerRowNode(folder.id)}
        focusRef={registerFocusNode(folder.id)}
        t={t}
      >
        {expanded && (
          <>
            {addingHere && renderNewFolderRow(depth + 1)}
            <SortableContext items={childFolderIds} strategy={verticalListSortingStrategy}>
              {childFolders.map((sub) => renderFolderGroup(sub, depth + 1, visited))}
            </SortableContext>
            <SortableContext items={childSiteIds} strategy={verticalListSortingStrategy}>
              {childSites.map((site) => renderSiteRow(site, depth + 1))}
            </SortableContext>
          </>
        )}
      </SortableFolderRow>
    );
  };

  // Search view keeps folder hierarchy intact without drag-and-drop mutation.
  const renderSearchTree = () => {
    if (visibleRows.length === 0) {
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
    return visibleRows.map((row) => {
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
            aria-expanded={row.hasChildren ? row.expanded : undefined}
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
            onContextMenu={(e) => openContextMenu(e, items)}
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
                  onCancel={onCancelRenameFolder}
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
    <DndContext
      autoScroll={false}
      sensors={sensors}
      collisionDetection={collisionDetection}
      modifiers={modifiers}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onDragCancel={onDragCancel}
    >
      <div
        className={`site-manage-list${activeId ? ' is-dragging' : ''}${
          isMultiSelected ? ' is-multi-select' : ''
        }`}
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
      >
        <div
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
              <SortableContext items={containers[FOLDERS]} strategy={verticalListSortingStrategy}>
                {containers[FOLDERS].map((id) => entriesById.get(id))
                  .filter((folder): folder is ManagedSite => folder != null)
                  .map((folder) => renderFolderGroup(folder, 0))}
              </SortableContext>
              <RootDropZone isDropTarget={dropTargetRoot}>
                <SortableContext items={containers[ROOT]} strategy={verticalListSortingStrategy}>
                  {containers[ROOT].map((id) => entriesById.get(id))
                    .filter((site): site is ManagedSite => site != null)
                    .map((site) => renderSiteRow(site, 0))}
                </SortableContext>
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
        dragCount={activeDragIds.length}
        activeRect={activeRect}
      />
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenu.items}
          onClose={() => setContextMenu(null)}
        />
      )}
    </DndContext>
  );
}
