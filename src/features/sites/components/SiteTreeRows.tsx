import type { CSSProperties, MouseEvent, PointerEventHandler, ReactNode } from 'react';
import { DragOverlay, useDroppable } from '@dnd-kit/core';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { Transform } from '@dnd-kit/utilities';
import Icon from '../../../components/Icon.tsx';
import type { IconName } from '../../../components/Icon.tsx';
import TruncatedText from '../../../components/TruncatedText.tsx';
import { isolate } from '../../../shared/bidi.ts';
import type { ManagedSite } from '../../../shared/siteContracts.ts';
import type { Translate } from '../../../shared/translate.ts';
import { getInterfaceScale } from '../../../platform/interfaceScale.ts';
import { ROOT } from '../siteDragModel.ts';
import type { SiteDeleteTarget } from '../useSiteManagerDialogState.ts';
import { FolderRowActions, FolderRowBody, RowRenameInput, SiteRowBody } from './SiteRowBody.tsx';

export type SiteTreeRowNodeRef = (node: HTMLElement | null) => void;

function localTransformStyle(
  transform: Transform | null,
  isDragging: boolean,
  reorderEnabled: boolean,
  depth: number,
): CSSProperties {
  const base = { '--depth': depth } as CSSProperties;
  if (isDragging || !transform || !reorderEnabled) return base;
  const scale = getInterfaceScale();
  const local = { ...transform, x: transform.x / scale, y: transform.y / scale };
  return { ...base, transform: CSS.Transform.toString(local) };
}

interface SiteTreeDragOverlayProps {
  activeEntry: ManagedSite | null | undefined;
  activeDepth?: number;
  activeFolderHasChildren?: boolean;
  dragCount?: number;
  activeRect: { width: number; height: number } | null;
}

export function SiteTreeDragOverlay({
  activeEntry,
  activeDepth = 0,
  activeFolderHasChildren = false,
  dragCount = 1,
  activeRect,
}: SiteTreeDragOverlayProps) {
  const depthVar = { '--depth': activeDepth } as CSSProperties;
  return (
    <DragOverlay dropAnimation={null}>
      {activeEntry?.kind === 'folder' ? (
        <div
          className="site-manage-folder-group site-manage-folder-overlay"
          style={activeRect ? { ...depthVar, width: activeRect.width } : depthVar}
        >
          <div className="site-manage-row site-manage-row-overlay is-folder">
            <FolderRowBody name={activeEntry.name} hasChildren={activeFolderHasChildren} />
            {dragCount > 1 && <span className="bm-drag-count">{dragCount}</span>}
          </div>
        </div>
      ) : activeEntry ? (
        <div
          className="site-manage-row site-manage-row-overlay is-site"
          style={
            activeRect
              ? { ...depthVar, width: activeRect.width, height: activeRect.height }
              : depthVar
          }
        >
          <span className="bm-row-icon" aria-hidden="true">
            <Icon
              name={(activeEntry.icon || 'bookmark') as IconName}
              size={14}
              color={activeEntry.color || undefined}
            />
          </span>
          <div className="site-info">
            <div className="site-name">{activeEntry.name}</div>
          </div>
          {dragCount > 1 && <span className="bm-drag-count">{dragCount}</span>}
        </div>
      ) : null}
    </DragOverlay>
  );
}

export function RootDropZone({
  isDropTarget = false,
  children,
}: {
  isDropTarget?: boolean;
  children: ReactNode;
}) {
  const { setNodeRef } = useDroppable({ id: ROOT });
  return (
    <div
      ref={setNodeRef}
      className={`site-manage-root-zone${isDropTarget ? ' is-root-drop-target' : ''}`}
    >
      {children}
    </div>
  );
}

interface SortableSiteRowProps {
  site: ManagedSite;
  depth: number;
  selected: boolean;
  tabIndex: number;
  matchDetail?: string | undefined;
  reorderEnabled: boolean;
  dragDisabled?: boolean;
  isMultiDragMember?: boolean;
  dropIndicatorPosition?: 'before' | 'after' | null;
  t: Translate;
  onSelect: (site: ManagedSite, event?: MouseEvent<HTMLDivElement>) => void;
  onFocusRow: (id: string) => void;
  onConnect: (site: ManagedSite) => void;
  onDuplicate: (site: ManagedSite) => void;
  onRequestDelete: (target: SiteDeleteTarget) => void;
  isRenaming: boolean;
  renameSiteName: string;
  onRenameNameChange: (name: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
  collapseDraggingSource: boolean;
  registerNode: SiteTreeRowNodeRef;
  focusRef: SiteTreeRowNodeRef;
}

export function SortableSiteRow({
  site,
  depth,
  selected,
  tabIndex,
  matchDetail,
  reorderEnabled,
  dragDisabled = false,
  isMultiDragMember = false,
  dropIndicatorPosition = null,
  t,
  onSelect,
  onFocusRow,
  onConnect,
  onDuplicate,
  onRequestDelete,
  isRenaming,
  renameSiteName,
  onRenameNameChange,
  onCommitRename,
  onCancelRename,
  onContextMenu,
  collapseDraggingSource,
  registerNode,
  focusRef,
}: SortableSiteRowProps) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, isDragging } =
    useSortable({
      id: site.id,
      data: { kind: 'site' },
      disabled: dragDisabled,
    });
  const setRefs = (node: HTMLElement | null) => {
    setNodeRef(node);
    setActivatorNodeRef(node);
    registerNode(node);
    focusRef(node);
  };
  const style = localTransformStyle(transform, isDragging, reorderEnabled, depth);
  return (
    <div
      ref={setRefs}
      style={style}
      className={`site-manage-row is-site${selected ? ' is-selected' : ''}${
        isMultiDragMember ? ' is-multi-drag-member' : isDragging ? ' dragging' : ''
      }${!isMultiDragMember && isDragging && collapseDraggingSource ? ' collapse-source' : ''}${
        dropIndicatorPosition === 'before'
          ? ' is-drop-before'
          : dropIndicatorPosition === 'after'
            ? ' is-drop-after'
            : ''
      }`}
      data-kind="site"
      data-row-id={site.id}
      data-depth={depth}
      data-selected={selected ? 'true' : undefined}
      {...attributes}
      onPointerDown={listeners?.onPointerDown as PointerEventHandler<HTMLDivElement> | undefined}
      role="treeitem"
      aria-level={depth + 1}
      aria-selected={selected}
      tabIndex={tabIndex}
      onFocus={() => onFocusRow(site.id)}
      onContextMenu={onContextMenu}
      onClick={(e) => {
        if (e.target instanceof Element && e.target.closest('button, input')) return;
        onSelect(site, e);
      }}
      onDoubleClick={(e) => {
        if (e.target instanceof Element && e.target.closest('button, input')) return;
        if (e.shiftKey || e.ctrlKey || e.metaKey) return;
        onConnect(site);
      }}
    >
      <SiteRowBody
        site={site}
        matchDetail={matchDetail}
        isRenaming={isRenaming}
        renameName={renameSiteName}
        onRenameNameChange={onRenameNameChange}
        onCommitRename={onCommitRename}
        onCancelRename={onCancelRename}
        onConnect={onConnect}
        onDuplicate={onDuplicate}
        onRequestDelete={onRequestDelete}
        t={t}
      />
    </div>
  );
}

interface SortableFolderRowProps {
  folder: ManagedSite;
  depth: number;
  selected: boolean;
  tabIndex: number;
  expanded: boolean;
  hasChildren: boolean;
  branchItemCount: number;
  isRenaming: boolean;
  isDropTarget: boolean;
  isMultiDragMember?: boolean;
  dropIndicatorPosition?: 'before' | 'after' | null;
  reorderEnabled: boolean;
  renameFolderName: string;
  onRenameChange: (name: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onSelect: (folder: ManagedSite, event?: MouseEvent<HTMLDivElement>) => void;
  onFocusRow: (id: string) => void;
  onToggle: () => void;
  onRequestDelete: (target: SiteDeleteTarget) => void;
  onContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
  registerNode: SiteTreeRowNodeRef;
  focusRef: SiteTreeRowNodeRef;
  t: Translate;
  children: ReactNode;
}

export function SortableFolderRow({
  folder,
  depth,
  selected,
  tabIndex,
  expanded,
  hasChildren,
  branchItemCount,
  isRenaming,
  isDropTarget,
  isMultiDragMember = false,
  dropIndicatorPosition = null,
  reorderEnabled,
  renameFolderName,
  onRenameChange,
  onCommitRename,
  onCancelRename,
  onSelect,
  onFocusRow,
  onToggle,
  onRequestDelete,
  onContextMenu,
  registerNode,
  focusRef,
  t,
  children,
}: SortableFolderRowProps) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, isDragging } =
    useSortable({
      id: folder.id,
      data: { kind: 'folder' },
    });
  const setRefs = (node: HTMLElement | null) => {
    setNodeRef(node);
    setActivatorNodeRef(node);
    registerNode(node);
    focusRef(node);
  };
  const style = localTransformStyle(transform, isDragging, reorderEnabled, depth);
  const toggleLabelKey = expanded
    ? 'siteManagerDialog.collapseFolder'
    : 'siteManagerDialog.expandFolder';
  const toggleLabel = t(toggleLabelKey, { name: isolate(folder.name) });

  return (
    <div
      ref={setRefs}
      style={style}
      className={`site-manage-folder-group${
        isMultiDragMember ? ' is-multi-drag-member' : isDragging ? ' dragging' : ''
      }`}
      {...attributes}
      role="treeitem"
      aria-label={folder.name}
      aria-level={depth + 1}
      aria-expanded={hasChildren ? expanded : undefined}
      aria-selected={selected}
      tabIndex={tabIndex}
      data-row-id={folder.id}
      data-kind="folder"
      data-depth={depth}
      data-selected={selected ? 'true' : undefined}
      onFocus={(event) => {
        if (event.target === event.currentTarget) onFocusRow(folder.id);
      }}
      onContextMenu={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('[role="treeitem"]') === event.currentTarget
        ) {
          onContextMenu(event);
        }
      }}
    >
      <div
        className={`site-manage-row is-folder${selected ? ' is-selected' : ''}${
          isDropTarget ? ' drop-target' : ''
        }${
          dropIndicatorPosition === 'before'
            ? ' is-drop-before'
            : dropIndicatorPosition === 'after'
              ? ' is-drop-after'
              : ''
        }`}
        onClick={(e) => {
          if (e.target instanceof Element && e.target.closest('button, input')) return;
          onSelect(folder, e);
        }}
        onDoubleClick={(e) => {
          if (e.target instanceof Element && e.target.closest('button, input')) return;
          if (e.shiftKey || e.ctrlKey || e.metaKey) return;
          if (hasChildren) onToggle();
        }}
        onPointerDown={listeners?.onPointerDown as PointerEventHandler<HTMLDivElement> | undefined}
      >
        <button
          type="button"
          className={`site-manage-chevron${hasChildren ? '' : ' is-empty'}`}
          tabIndex={-1}
          disabled={!hasChildren}
          aria-hidden={!hasChildren || undefined}
          aria-label={hasChildren ? toggleLabel : undefined}
          aria-expanded={hasChildren ? expanded : undefined}
          onClick={(e) => {
            e.stopPropagation();
            if (hasChildren) onToggle();
          }}
        >
          <Icon name="chevronRight" size={12} />
        </button>
        <span className="bm-row-icon" aria-hidden="true">
          <Icon name="folder" size={14} />
        </span>
        {isRenaming ? (
          <RowRenameInput
            label={t('siteManagerDialog.folderNamePlaceholder')}
            value={renameFolderName}
            onChange={onRenameChange}
            onCommit={onCommitRename}
            onCancel={onCancelRename}
          />
        ) : (
          <div className="site-info">
            <TruncatedText as="div" className="site-name">
              <bdi>{folder.name}</bdi>
            </TruncatedText>
          </div>
        )}
        {!isRenaming && branchItemCount > 0 && (
          <span className="bm-folder-count" aria-hidden="true">
            {branchItemCount}
          </span>
        )}
        {!isRenaming && (
          <FolderRowActions folder={folder} onRequestDelete={onRequestDelete} t={t} />
        )}
      </div>
      {/* Hidden while this folder is being dragged solo so the invisible placeholder
          does not reserve the whole expanded subtree's height. Kept intact during
          multi-drag so insertion-line layout stays motionless. */}
      {(!isDragging || isMultiDragMember) && expanded && hasChildren && (
        <div className="site-manage-folder-children" role="group">
          {children}
        </div>
      )}
    </div>
  );
}
