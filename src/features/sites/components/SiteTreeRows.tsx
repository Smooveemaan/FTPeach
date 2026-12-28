import { useCallback } from 'react';
import type {
  CSSProperties,
  MouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import Icon from '../../../components/Icon.tsx';
import type { IconName } from '../../../components/Icon.tsx';
import TruncatedText from '../../../components/TruncatedText.tsx';
import { isolate } from '../../../shared/bidi.ts';
import type { ManagedSite } from '../../../shared/siteContracts.ts';
import type { Translate } from '../../../shared/translate.ts';
import type { DragOverlayRect } from '../useSiteDragController.ts';
import type { SiteDeleteTarget } from '../useSiteManagerDialogState.ts';
import { FolderRowActions, FolderRowBody, RowRenameInput, SiteRowBody } from './SiteRowBody.tsx';

export type SiteTreeRowNodeRef = (node: HTMLElement | null) => void;

function rowStyle(depth: number, shiftY: number, isDragging: boolean): CSSProperties {
  const base = { '--depth': depth } as CSSProperties;
  if (isDragging || shiftY === 0) return base;
  return { ...base, transform: `translate3d(0, ${shiftY}px, 0)` };
}

interface SiteTreeDragOverlayProps {
  activeEntry: ManagedSite | null | undefined;
  activeDepth?: number;
  activeFolderHasChildren?: boolean;
  hasFolders?: boolean;
  isNarrow?: boolean;
  dragCount?: number;
  overlayRect: DragOverlayRect | null;
  registerNode?: ((node: HTMLElement | null) => void) | undefined;
}

export function SiteTreeDragOverlay({
  activeEntry,
  activeDepth = 0,
  activeFolderHasChildren = false,
  hasFolders = false,
  isNarrow = false,
  dragCount = 1,
  overlayRect,
  registerNode,
}: SiteTreeDragOverlayProps) {
  if (!activeEntry || !overlayRect) return null;
  const overlayMods = `${hasFolders ? ' has-folders' : ''}${isNarrow ? ' is-narrow' : ''}`;
  const fixedStyle: CSSProperties = {
    '--depth': activeDepth,
    position: 'fixed',
    top: overlayRect.top,
    left: overlayRect.left,
    width: overlayRect.width > 0 ? overlayRect.width : undefined,
    height:
      activeEntry.kind === 'folder'
        ? undefined
        : overlayRect.height > 0
          ? overlayRect.height
          : undefined,
  } as CSSProperties;

  const overlay =
    activeEntry.kind === 'folder' ? (
      <div
        ref={registerNode}
        className={`site-manage-folder-group site-manage-folder-overlay${overlayMods}`}
        style={fixedStyle}
      >
        <div className="site-manage-row site-manage-row-overlay is-folder">
          <FolderRowBody name={activeEntry.name} hasChildren={activeFolderHasChildren} />
          {dragCount > 1 && <span className="bm-drag-count">{dragCount}</span>}
        </div>
      </div>
    ) : (
      <div
        ref={registerNode}
        className={`site-manage-row site-manage-row-overlay is-site${overlayMods}`}
        style={fixedStyle}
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
    );
  return typeof document === 'undefined' ? overlay : createPortal(overlay, document.body);
}

export function RootDropZone({
  isDropTarget = false,
  registerNode,
  children,
}: {
  isDropTarget?: boolean;
  registerNode?: ((node: HTMLElement | null) => void) | undefined;
  children: ReactNode;
}) {
  return (
    <div
      ref={registerNode}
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
  isDragging: boolean;
  shiftY: number;
  dragDisabled?: boolean;
  isMultiDragMember?: boolean;
  t: Translate;
  onPointerDown?: ((event: ReactPointerEvent<HTMLElement>) => void) | undefined;
  onSelect: (site: ManagedSite, event?: MouseEvent<HTMLDivElement>) => void;
  onFocusRow: (id: string) => void;
  onConnect: (site: ManagedSite) => void;
  onDuplicate: (site: ManagedSite) => void;
  onRequestDelete: (target: SiteDeleteTarget) => void;
  isRenaming: boolean;
  renameSiteName: string;
  onRenameNameChange: (name: string) => void;
  onCommitRename: () => void | Promise<void>;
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
  isDragging,
  shiftY,
  dragDisabled = false,
  isMultiDragMember = false,
  t,
  onPointerDown,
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
  const setRefs = useCallback(
    (node: HTMLElement | null) => {
      registerNode(node);
      focusRef(node);
    },
    [focusRef, registerNode],
  );
  const shifted = !isDragging && shiftY !== 0;
  return (
    <div
      ref={setRefs}
      style={rowStyle(depth, shiftY, isDragging)}
      className={`site-manage-row is-site${selected ? ' is-selected' : ''}${
        isMultiDragMember ? ' is-multi-drag-member' : isDragging ? ' dragging' : ''
      }${!isMultiDragMember && isDragging && collapseDraggingSource ? ' collapse-source' : ''}`}
      data-kind="site"
      data-row-id={site.id}
      data-depth={depth}
      data-selected={selected ? 'true' : undefined}
      data-drag-shifted={shifted ? 'true' : undefined}
      onPointerDown={dragDisabled || isRenaming ? undefined : onPointerDown}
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
  isDragging: boolean;
  isDropTarget: boolean;
  isMultiDragMember?: boolean;
  renameFolderName: string;
  onRenameChange: (name: string) => void;
  onCommitRename: () => void | Promise<void>;
  onCancelRename: () => void;
  onPointerDown?: ((event: ReactPointerEvent<HTMLElement>) => void) | undefined;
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
  isDragging,
  isDropTarget,
  isMultiDragMember = false,
  renameFolderName,
  onRenameChange,
  onCommitRename,
  onCancelRename,
  onPointerDown,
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
  const setRefs = useCallback(
    (node: HTMLElement | null) => {
      registerNode(node);
      focusRef(node);
    },
    [focusRef, registerNode],
  );
  const toggleLabelKey = expanded
    ? 'siteManagerDialog.collapseFolder'
    : 'siteManagerDialog.expandFolder';
  const toggleLabel = t(toggleLabelKey, { name: isolate(folder.name) });

  return (
    <div
      ref={setRefs}
      style={{ '--depth': depth } as CSSProperties}
      className={`site-manage-folder-group${
        isMultiDragMember ? ' is-multi-drag-member' : isDragging ? ' dragging' : ''
      }`}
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
        onPointerDown={isRenaming ? undefined : onPointerDown}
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
