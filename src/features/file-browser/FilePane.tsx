import { hostPlatform } from '../../platform/os.ts';
import { getInterfaceScale } from '../../platform/interfaceScale.ts';
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  CSSProperties,
  MouseEvent as ReactMouseEvent,
  ReactElement,
  ReactNode,
  Ref,
  MutableRefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import ContextMenu from '../../components/ContextMenu.tsx';
import Icon from '../../components/Icon.tsx';
import type { MenuItem } from '../../components/MenuItems.tsx';
import StatusStripMessage from '../../components/StatusStripMessage.tsx';
import type { StatusStripTransitionPhase } from '../../components/StatusStripMessage.tsx';
import {
  animateDockReveal,
  animateRowHighlight,
  cancelElementAnimation,
} from '../../shared/motion.ts';
import { prefersReducedMotion } from '../../shared/reducedMotion.ts';
import TruncatedText from '../../components/TruncatedText.tsx';

import FileColumnHeader from './components/FileColumnHeader.tsx';
import FileList from './components/FileList.tsx';
import FileRow from './components/FileRow.tsx';
import PathBar from './components/PathBar.tsx';
import type { PathCrumb } from './components/PathBar.tsx';
import PaneTitleBar, { usePaneSourceMinWidth } from './components/PaneTitleBar.tsx';
import useRenameWorkflow from './components/useRenameWorkflow.ts';
import useFileSelection from './components/useFileSelection.ts';
import useFileSearch from './components/useFileSearch.ts';
import type { FileSearchHandle } from './components/useFileSearch.ts';
import useFileColumns from './components/useFileColumns.ts';
import useFileContextMenu from './components/useFileContextMenu.ts';
import useFileDragDrop from './components/useFileDragDrop.ts';
import type { DroppedFile } from './components/useFileDragDrop.ts';
import useVirtualizedFileList from './components/useVirtualizedFileList.ts';
import {
  formatPaneSummary,
  shouldVirtualize,
  summarizeFolderEntries,
} from './components/fileListModel.ts';
import type { ColumnKey, FolderSizeEntry } from './components/fileListModel.ts';
import useFilePaneKeyboard from './components/useFilePaneKeyboard.ts';
import useFilePaneSorting from './components/useFilePaneSorting.ts';
import type { ShortcutOverrides } from '../../shortcuts/resolve.ts';
import { FILE_LIST_SCALE_DEFAULT, fileListIconMetrics } from '../../shared/contentZoom.ts';
import type { ErrorStackItem } from '../../shared/errorStack.ts';
import type { FileEntry } from '../../shared/paneContracts.ts';
import type { PaneId, PaneKind } from './panes/paneModel.ts';
import { getDoubleClickMs } from './doubleClick.ts';
import { useDragSession } from '../../hooks/resize/useDragSession.ts';
import { useLogTimeFormatter } from '../settings/index.ts';

/** Matches `.section-resizer` (1px) and `.section-panel-header` (28px) in CSS. */
const TERMINAL_RESIZER_HEIGHT = 1;
const TERMINAL_HEADER_HEIGHT = 28;
/** Half-width of the 7px invisible grab zone; snaps cleanly to top/bottom edges. */
const TERMINAL_EDGE_SNAP_PX = 3;
/** Small click-deadzone before dragging out of collapsed or maximized edges. */
const TERMINAL_DRAG_DEADZONE_PX = 4;

export interface FilePaneProps {
  side: PaneId;
  kind: PaneKind;
  style?: CSSProperties | undefined;
  title?: ReactNode | undefined;
  titleSlot?: ReactElement<{ ref?: Ref<HTMLElement>; searchButton?: ReactNode }> | null | undefined;
  updatedAt?: string | number | Date | null | undefined;
  errorMessage?: string | undefined;
  errorMessages?: readonly ErrorStackItem[] | undefined;
  onDismissError?: ((id?: number) => unknown) | undefined;
  onActivate?: (() => unknown) | undefined;
  crumbs: readonly PathCrumb[];
  entries: readonly FileEntry[];
  selectedNames: ReadonlySet<string>;
  onCrumbClick: (path: string) => void;
  onDriveMenuOpen?: ((event: ReactMouseEvent<HTMLElement>) => void) | undefined;
  driveMenuOpen?: boolean | undefined;
  onSelectionChange: (selectedNames: Set<string>) => void;
  /** Names held by a cut, shown paler until they are pasted. */
  cutNames?: ReadonlySet<string> | undefined;
  onRowDoubleClick: (entry: FileEntry) => unknown;
  toolbar?: ReactNode | undefined;
  loading: boolean;
  loadFailed?: boolean | undefined;
  emptyMessage?: ReactNode | undefined;
  emptyScrollable?: boolean | undefined;
  disconnected: boolean;
  onDropFiles?: ((files: DroppedFile[], targetFolder: string | null) => unknown) | undefined;
  dragMoveStart: (
    side: PaneId,
    names: string[],
    entry: FileEntry,
    event: ReactMouseEvent<HTMLElement>,
  ) => unknown;
  outboundDragRef: MutableRefObject<boolean>;
  onRename?: ((entry: FileEntry, newName: string) => unknown) | undefined;
  onDeleteSelected?: ((options?: { permanent?: boolean }) => unknown) | undefined;
  onNavigateUp?: (() => unknown) | undefined;
  onNavigateBack?: (() => unknown) | undefined;
  onNavigateForward?: (() => unknown) | undefined;
  onNavigateHome?: (() => unknown) | undefined;
  onMoveTo?: ((folderOrder: string[]) => unknown) | undefined;
  onNewFolder?: (() => unknown) | undefined;
  onNewFile?: (() => unknown) | undefined;
  onCopyToOtherPane?: (() => unknown) | undefined;
  onCopySelection?: (() => unknown) | undefined;
  onCutSelection?: (() => unknown) | undefined;
  onPaste?: ((options?: { move?: boolean }) => unknown) | undefined;
  onPathSubmit?: ((path: string) => unknown) | undefined;
  getContextMenuItems?: (
    entry: FileEntry | null,
    options: {
      permanent: boolean;
      folderOrder: string[];
      /** Starts renaming the entry in place; the menu decides where Rename goes. */
      rename?: (() => unknown) | undefined;
    },
  ) => MenuItem[];
  availableColumns: readonly ColumnKey[];
  visibleColumns: readonly ColumnKey[];
  folderSizes?: ReadonlyMap<string, FolderSizeEntry> | undefined;
  onVisibleColumnsChange?: ((columns: string[]) => void) | undefined;
  columnWidths: Record<string, number>;
  onColumnWidthsChange?: ((widths: Record<string, number>) => void) | undefined;
  foldersFirst?: boolean | undefined;
  onFoldersFirstChange?: ((foldersFirst: boolean) => unknown) | undefined;
  searchInputRef?: MutableRefObject<FileSearchHandle | null> | null | undefined;
  filterText?: string | undefined;
  onFilterTextChange?: ((filterText: string) => void) | undefined;
  keyboardShortcuts?: ShortcutOverrides | null | undefined;
  fileListScale?: number | undefined;
  dockedTerminalSlot?: ReactNode | undefined;
  terminalSlot?: ReactNode | undefined;
  terminalMode?: 'closed' | 'split' | 'collapsed' | 'maximized' | undefined;
  terminalSplitRatio?: number | undefined;
  onTerminalSplitChange?: ((ratio: number) => void) | undefined;
  onTerminalSplitCommit?: ((ratio: number) => void) | undefined;
  onTerminalSplitReset?: (() => void) | undefined;
  onTerminalModeChange?: ((mode: 'split' | 'collapsed' | 'maximized') => void) | undefined;
}

function FilePane({
  side,
  kind,
  style,
  title,
  titleSlot,
  updatedAt,
  errorMessage,
  errorMessages,
  onDismissError,
  onActivate,
  crumbs,
  entries,
  selectedNames,
  cutNames,
  onCrumbClick,
  onDriveMenuOpen,
  driveMenuOpen,
  onSelectionChange,
  onRowDoubleClick,
  toolbar,
  loading,
  loadFailed,
  emptyMessage,
  emptyScrollable,
  disconnected,
  onDropFiles,
  dragMoveStart,
  outboundDragRef,
  onRename,
  onDeleteSelected,
  onNavigateUp,
  onNavigateBack,
  onNavigateForward,
  onNavigateHome,
  onMoveTo,
  onNewFolder,
  onNewFile,
  onCopyToOtherPane,
  onCopySelection,
  onCutSelection,
  onPaste,
  onPathSubmit,
  getContextMenuItems,
  availableColumns,
  visibleColumns,
  folderSizes,
  onVisibleColumnsChange,
  columnWidths,
  onColumnWidthsChange,
  foldersFirst = true,
  onFoldersFirstChange,
  searchInputRef,
  filterText: controlledFilterText,
  onFilterTextChange,
  keyboardShortcuts,
  fileListScale = FILE_LIST_SCALE_DEFAULT,
  dockedTerminalSlot,
  terminalSlot,
  terminalMode = 'closed',
  terminalSplitRatio = 0.5,
  onTerminalSplitChange,
  onTerminalSplitCommit,
  onTerminalSplitReset,
  onTerminalModeChange,
}: FilePaneProps) {
  const formatLogTime = useLogTimeFormatter();
  const splitAreaRef = useRef<HTMLDivElement | null>(null);
  const [resizingTerminal, setResizingTerminal] = useState(false);
  const latestTerminalRatioRef = useRef(terminalSplitRatio);
  latestTerminalRatioRef.current = terminalSplitRatio;
  const preDragRatioRef = useRef(terminalSplitRatio);
  const dragModeRef = useRef<'split' | 'collapsed' | 'maximized'>('split');
  const dragStartYRef = useRef(0);
  const dragMovedRef = useRef(false);
  const onTerminalSplitChangeRef = useRef(onTerminalSplitChange);
  onTerminalSplitChangeRef.current = onTerminalSplitChange;
  const onTerminalSplitCommitRef = useRef(onTerminalSplitCommit);
  onTerminalSplitCommitRef.current = onTerminalSplitCommit;
  const onTerminalModeChangeRef = useRef(onTerminalModeChange);
  onTerminalModeChangeRef.current = onTerminalModeChange;

  useDragSession({
    active: resizingTerminal,
    cursor: 'row-resize',
    createHandlers: () => ({
      onMove: ({ clientY, scale }) => {
        if (!splitAreaRef.current) return;
        const domRect = splitAreaRef.current.getBoundingClientRect();
        const top = domRect.top / scale;
        const height = domRect.height / scale;
        const errorScaled =
          (splitAreaRef.current
            .querySelector<HTMLElement>('.pane-error-bar')
            ?.getBoundingClientRect().height ?? 0) / scale;
        const usable = height - errorScaled - TERMINAL_RESIZER_HEIGHT;
        if (usable <= 0) return;

        const filesPx = clientY - top - errorScaled - TERMINAL_RESIZER_HEIGHT / 2;
        const terminalPx = top + height - clientY - TERMINAL_RESIZER_HEIGHT / 2;
        const pastDeadzone =
          dragMovedRef.current ||
          Math.abs(clientY - dragStartYRef.current) >= TERMINAL_DRAG_DEADZONE_PX;

        if (dragModeRef.current === 'collapsed') {
          if (!pastDeadzone || terminalPx <= TERMINAL_HEADER_HEIGHT + TERMINAL_EDGE_SNAP_PX) return;
          dragMovedRef.current = true;
          dragModeRef.current = 'split';
          onTerminalModeChangeRef.current?.('split');
        } else if (dragModeRef.current === 'maximized') {
          if (!pastDeadzone || filesPx <= TERMINAL_EDGE_SNAP_PX) return;
          dragMovedRef.current = true;
          dragModeRef.current = 'split';
          onTerminalModeChangeRef.current?.('split');
        } else {
          dragMovedRef.current = true;
        }

        if (filesPx <= TERMINAL_EDGE_SNAP_PX) {
          dragModeRef.current = 'maximized';
          onTerminalModeChangeRef.current?.('maximized');
          return;
        }
        if (terminalPx <= TERMINAL_HEADER_HEIGHT + TERMINAL_EDGE_SNAP_PX) {
          dragModeRef.current = 'collapsed';
          onTerminalModeChangeRef.current?.('collapsed');
          return;
        }

        const nextTerminalRatio = Math.min(0.99, Math.max(0.01, terminalPx / usable));
        latestTerminalRatioRef.current = nextTerminalRatio;
        onTerminalSplitChangeRef.current?.(nextTerminalRatio);
      },
      onEnd: () => {
        setResizingTerminal(false);
        if (dragModeRef.current === 'split') {
          if (dragMovedRef.current) {
            onTerminalSplitCommitRef.current?.(latestTerminalRatioRef.current);
          }
        } else if (latestTerminalRatioRef.current !== preDragRatioRef.current) {
          latestTerminalRatioRef.current = preDragRatioRef.current;
          onTerminalSplitChangeRef.current?.(preDragRatioRef.current);
        }
      },
    }),
    dependencies: [],
  });
  const hasTerminalSlot = Boolean(terminalSlot);
  const terminalSlotRef = useRef<HTMLDivElement | null>(null);
  const prevTerminalMotionRef = useRef({ has: hasTerminalSlot, mode: terminalMode });

  useLayoutEffect(() => {
    const prev = prevTerminalMotionRef.current;
    prevTerminalMotionRef.current = { has: hasTerminalSlot, mode: terminalMode };
    const slot = terminalSlotRef.current;
    const body = slot?.querySelector<HTMLElement>('.terminal-panel-body');
    if (resizingTerminal) {
      cancelElementAnimation(slot);
      cancelElementAnimation(body);
      return;
    }
    if (!prev.has && hasTerminalSlot) {
      animateDockReveal(slot, 160);
    } else if (
      prev.has &&
      hasTerminalSlot &&
      prev.mode === 'collapsed' &&
      terminalMode === 'split'
    ) {
      animateDockReveal(body, 160);
    }
  }, [hasTerminalSlot, terminalMode, resizingTerminal]);

  const { t } = useTranslation();
  const columnLabels = useMemo<Record<ColumnKey, string>>(
    () => ({
      size: t('filePane.columnSize'),
      modifiedAt: t('filePane.columnModifiedAt'),
      addedAt: t('filePane.columnAddedAt'),
      createdAt: t('filePane.columnCreatedAt'),
      type: t('filePane.columnType'),
      permissions: t('filePane.columnPermissions'),
      owner: t('filePane.columnOwner'),
      group: t('filePane.columnGroup'),
    }),
    [t],
  );
  const currentFullPath = crumbs.at(-1)?.path ?? '';
  const search = useFileSearch({
    currentPath: currentFullPath,
    externalRef: searchInputRef,
    value: controlledFilterText,
    onChange: onFilterTextChange,
  });
  const { text: filterText } = search;
  const { sourceRef, paneStyle } = usePaneSourceMinWidth({ disconnected, style });
  const rename = useRenameWorkflow(onRename);
  const onRowDoubleClickRef = useRef(onRowDoubleClick);
  onRowDoubleClickRef.current = onRowDoubleClick;
  const handleRowDoubleClick = useCallback(
    (entry: FileEntry) => onRowDoubleClickRef.current(entry),
    [],
  );
  const paneRef = useRef<HTMLDivElement>(null);
  const hasDockedTerminal = Boolean(dockedTerminalSlot);
  const prevTerminalModeRef = useRef(terminalMode);
  const prevDockedTerminalRef = useRef(hasDockedTerminal);
  // Collapsing, undocking, or closing the terminal hides/unmounts xterm's focused textarea;
  // keep focus inside the pane so `.pane:focus-within` stays active.
  useLayoutEffect(() => {
    const prevMode = prevTerminalModeRef.current;
    const prevDocked = prevDockedTerminalRef.current;
    prevTerminalModeRef.current = terminalMode;
    prevDockedTerminalRef.current = hasDockedTerminal;
    const lostTerminalSurface =
      (prevMode !== 'closed' && terminalMode === 'closed') ||
      ((prevMode === 'split' || prevMode === 'maximized') && terminalMode === 'collapsed') ||
      (prevDocked && !hasDockedTerminal);
    if (!lostTerminalSurface) return;
    const active = document.activeElement;
    const focusedHiddenBody =
      terminalMode === 'collapsed' &&
      active instanceof Element &&
      paneRef.current?.contains(active) &&
      active.closest('.terminal-panel-body') !== null;
    const lostFocusToDocument =
      !active || active === document.body || active === document.documentElement;
    if (focusedHiddenBody || lostFocusToDocument) {
      paneRef.current?.focus({ preventScroll: true });
    }
  }, [terminalMode, hasDockedTerminal]);
  const wasRenamingRef = useRef(false);
  const renameSelectedForRef = useRef<string | null>(null);
  const renameScrollRef = useRef<{ top: number; left: number } | null>(null);
  const snapshotRenameScroll = useCallback(() => {
    if (renameScrollRef.current) return;
    const list = paneRef.current?.querySelector<HTMLElement>('.pane-list');
    if (list) renameScrollRef.current = { top: list.scrollTop, left: list.scrollLeft };
  }, []);
  useLayoutEffect(() => {
    const wasRenaming = wasRenamingRef.current;
    wasRenamingRef.current = !!rename.renamingName;
    if (!rename.renamingName) renameSelectedForRef.current = null;
    if (!wasRenaming || rename.renamingName) return;
    const saved = renameScrollRef.current;
    renameScrollRef.current = null;
    if (document.hasFocus()) paneRef.current?.focus({ preventScroll: true });
    if (!saved) return;
    const restore = () => {
      const list = paneRef.current?.querySelector<HTMLElement>('.pane-list');
      if (!list) return;
      if (list.scrollTop !== saved.top) list.scrollTop = saved.top;
      if (list.scrollLeft !== saved.left) list.scrollLeft = saved.left;
    };
    restore();
    const frame = requestAnimationFrame(restore);
    return () => cancelAnimationFrame(frame);
  }, [rename.renamingName]);
  const {
    nameAscExplicit,
    sortDir,
    sortKey,
    sortedEntries: sorted,
    sortedFolderNames,
    toggleSort,
  } = useFilePaneSorting({ entries, filterText, foldersFirst, folderSizes, t });
  const { iconSize, iconTrackWidth } = fileListIconMetrics(fileListScale);
  const {
    activeColumns,
    widthOf,
    gridTemplateColumns,
    rowGridTemplateColumns,
    draggedColumn,
    getDragHandleProps,
    suppressColumnClickRef,
    registerHeaderRef,
    nameHeaderRef,
    toggleColumn,
    resetColumnWidths,
    autoFitColumn,
    startColumnResize,
  } = useFileColumns({
    availableColumns,
    visibleColumns,
    onVisibleColumnsChange,
    columnWidths,
    onColumnWidthsChange,
    sortKey,
    sortDir,
    nameAscExplicit,
    rows: sorted,
    folderSizes,
    columnLabels,
    iconTrackWidth,
    t,
  });
  const dragDrop = useFileDragDrop({
    side,
    sorted,
    selectedNames,
    dragMoveStart,
    onDropFiles,
    outboundDragRef,
  });
  const { dragOver, dragRejected, dragOverRowName, handleRowMouseDown } = dragDrop;

  const handleToggleFoldersFirst = useMemo(
    () => (onFoldersFirstChange ? () => onFoldersFirstChange(!foldersFirst) : undefined),
    [foldersFirst, onFoldersFirstChange],
  );
  const contextMenu = useFileContextMenu({
    getContextMenuItems,
    folderOrder: sortedFolderNames,
    onRename,
    rename,
    availableColumns,
    visibleColumns,
    columnLabels,
    toggleColumn,
    resetColumnWidths,
    foldersFirst,
    onToggleFoldersFirst: handleToggleFoldersFirst,
    t,
  });
  const { openFiles } = contextMenu;

  const isVirtualized = shouldVirtualize(sorted.length);
  const { viewportRef, rowProbeRef, listRef, viewportSize, rowHeight } =
    useVirtualizedFileList(isVirtualized);
  const {
    activeIndexRef,
    marqueeElRef,
    handleRowClick,
    selectForContextMenu,
    startMarquee,
    moveActive,
    jumpActive,
    toggleActive,
    handleTypeahead,
    clear: clearSelection,
  } = useFileSelection({
    folder: currentFullPath,
    sorted,
    selectedNames,
    onSelectionChange,
    isVirtualized,
    listRef,
    side,
  });

  const prevPathRef = useRef<string>(currentFullPath);
  const returnRevealNameRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const prevPath = prevPathRef.current;
    prevPathRef.current = currentFullPath;
    if (!prevPath || prevPath === currentFullPath) return;
    const normPrev = prevPath.replace(/[\\/]+$/, '');
    const normCurr = currentFullPath.replace(/[\\/]+$/, '');
    const prefix = normCurr ? `${normCurr}/` : '/';
    const winPrefix = normCurr ? `${normCurr}\\` : '';
    let childName: string | null = null;
    if (normPrev.startsWith(prefix)) {
      const rest = normPrev.slice(prefix.length);
      if (rest && !rest.includes('/') && !rest.includes('\\')) childName = rest;
    } else if (winPrefix && normPrev.startsWith(winPrefix)) {
      const rest = normPrev.slice(winPrefix.length);
      if (rest && !rest.includes('/') && !rest.includes('\\')) childName = rest;
    }
    returnRevealNameRef.current = childName;
  }, [currentFullPath]);

  useLayoutEffect(() => {
    const targetName = returnRevealNameRef.current;
    if (!targetName || disconnected || loading) return;
    if (!sorted.some((entry) => entry.name === targetName)) return;
    returnRevealNameRef.current = null;
    const listEl = paneRef.current?.querySelector<HTMLElement>(`.pane-list[data-side="${side}"]`);
    const rowEl = listEl?.querySelector<HTMLElement>(`.row[data-name="${CSS.escape(targetName)}"]`);
    if (rowEl && !rowEl.classList.contains('selected')) {
      animateRowHighlight(rowEl, 500);
    }
  }, [disconnected, loading, side, sorted]);

  // Chromium/WebView2's native `dblclick` pairing can silently fail to fire
  // when both clicks land at the exact same screen coordinates (observed
  // reliably diving through nested folders that share a name and sit at the
  // same on-screen row — moving the mouse a pixel first "unsticks" it, which
  // is the signature of a stale hit-test/click-pairing cache rather than an
  // app bug). Detecting the double-click ourselves from plain `click` timing
  // sidesteps that entirely: it only depends on `click` firing, which it
  // reliably does.
  const lastRowClickRef = useRef<{ name: string; time: number } | null>(null);
  const handleRowClickWithDoubleDetect = useCallback(
    (index: number, e: ReactMouseEvent<HTMLElement>) => {
      handleRowClick(index, e);
      const entry = sorted[index];
      if (!entry || e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey) {
        lastRowClickRef.current = null;
        return;
      }
      const now = performance.now();
      const last = lastRowClickRef.current;
      if (last && last.name === entry.name && now - last.time <= getDoubleClickMs()) {
        lastRowClickRef.current = null;
        handleRowDoubleClick(entry);
      } else {
        lastRowClickRef.current = { name: entry.name, time: now };
      }
    },
    [handleRowClick, sorted, handleRowDoubleClick],
  );
  const handleRowContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, entry: FileEntry, index: number) => {
      selectForContextMenu(index);
      openFiles(e, entry);
    },
    [selectForContextMenu, openFiles],
  );

  const startRename = useCallback(
    (entry: FileEntry) => {
      if (isVirtualized) {
        const index = sorted.findIndex((candidate) => candidate.name === entry.name);
        if (index >= 0) listRef.current?.scrollToRow({ index, align: 'auto' });
      }
      rename.start(entry);
    },
    [isVirtualized, listRef, rename, sorted],
  );

  const handlePaneKeyDown = useFilePaneKeyboard({
    entries,
    sortedEntries: sorted,
    sortedFolderNames,
    selectedNames,
    keyboardShortcuts,
    onSelectionChange,
    onStartRename: onRename ? startRename : undefined,
    onDeleteSelected,
    onNavigateUp,
    onNavigateBack,
    onNavigateForward,
    onNavigateHome,
    onMoveTo,
    onNewFolder,
    onNewFile,
    onCopyToOtherPane,
    onCopySelection,
    onCutSelection,
    onPaste,
    onOpenEntry: handleRowDoubleClick,
    clearSelection,
    moveActive,
    jumpActive,
    toggleActive,
    handleTypeahead,
  });

  const renderRow = (entry: FileEntry, index: number, style?: CSSProperties) => {
    const renameEditor =
      rename.renamingName === entry.name ? (
        <input
          className="rename-input"
          autoFocus
          spellCheck={false}
          autoCapitalize="off"
          value={rename.value}
          // Like Explorer: the name is selected without its extension on initial
          // focus only, so returning from Alt+Tab keeps the user's cursor.
          onFocus={(e) => {
            if (renameSelectedForRef.current === entry.name) return;
            renameSelectedForRef.current = entry.name;
            const dot = entry.isDirectory ? -1 : e.target.value.lastIndexOf('.');
            e.target.setSelectionRange(0, dot > 0 ? dot : e.target.value.length);
          }}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => rename.setValue(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
              e.preventDefault();
              snapshotRenameScroll();
              rename.commit(entry);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              snapshotRenameScroll();
              rename.cancel();
            }
          }}
          onBlur={() => {
            // Switching windows (Alt+Tab) to copy text for the new name must
            // not commit a half-typed rename or return focus to `.pane`.
            if (!document.hasFocus()) return;
            snapshotRenameScroll();
            rename.commit(entry);
          }}
        />
      ) : null;
    return (
      <FileRow
        key={entry.name}
        entry={entry}
        index={index}
        side={side}
        style={style}
        selected={selectedNames.has(entry.name)}
        cut={!!cutNames?.has(entry.name)}
        dragTarget={dragOverRowName === entry.name}
        gridTemplateColumns={rowGridTemplateColumns}
        nameWidth={widthOf('name')}
        fileListScale={fileListScale}
        iconSize={iconSize}
        iconTrackWidth={iconTrackWidth}
        activeColumns={activeColumns}
        folderSize={entry.isDirectory ? folderSizes?.get(entry.name) : undefined}
        t={t}
        onRowMouseDown={handleRowMouseDown}
        onRowClick={handleRowClickWithDoubleDetect}
        onRowContextMenu={handleRowContextMenu}
        rename={renameEditor}
      />
    );
  };

  const paneListClassName = `pane-list ${sorted.length === 0 ? 'pane-list-empty' : ''} ${
    emptyScrollable ? 'pane-list-empty-scrollable' : ''
  } ${dragOver ? (dragRejected ? 'drag-wash-invalid' : 'drag-wash') : ''}`;

  const activeRowId =
    activeIndexRef.current != null ? `file-row-${side}-${activeIndexRef.current}` : undefined;
  const hasAnyError = Boolean((errorMessages && errorMessages.length > 0) || errorMessage);
  const errorVisible = Boolean(hasAnyError && onDismissError);
  const hasLoadError = loadFailed ?? hasAnyError;
  const folderSummary = useMemo(() => summarizeFolderEntries(entries), [entries]);
  const paneSummary = useMemo(
    () =>
      disconnected
        ? null
        : formatPaneSummary({
            folderSummary,
            visibleEntries: sorted,
            selectedNames,
            filterText,
            folderSizes,
            t,
          }),
    [disconnected, folderSummary, sorted, selectedNames, filterText, folderSizes, t],
  );
  const canReplaceSummary = Boolean(paneSummary) && terminalMode !== 'maximized';
  const summaryRef = useRef<HTMLDivElement>(null);
  const [prevErrorVisible, setPrevErrorVisible] = useState(errorVisible);
  const [errorPhase, setErrorPhase] = useState<'idle' | StatusStripTransitionPhase>(() =>
    errorVisible ? 'settled' : 'idle',
  );
  if (errorVisible !== prevErrorVisible) {
    setPrevErrorVisible(errorVisible);
    setErrorPhase(
      errorVisible
        ? canReplaceSummary && !prefersReducedMotion()
          ? 'opening'
          : 'settled'
        : 'idle',
    );
  }
  const showSummary =
    Boolean(paneSummary) &&
    (!errorVisible ||
      ((errorPhase === 'opening' || errorPhase === 'closing') && canReplaceSummary));

  return (
    <div
      ref={paneRef}
      className={`pane ${terminalMode === 'maximized' ? 'has-maximized-terminal-pane' : ''} ${hasDockedTerminal ? 'has-docked-terminal' : ''}`}
      data-side={side}
      data-disconnected={disconnected || undefined}
      onDragOver={hasDockedTerminal ? undefined : dragDrop.handleDragOver}
      onDragLeave={hasDockedTerminal ? undefined : dragDrop.handleDragLeave}
      onDrop={hasDockedTerminal ? undefined : dragDrop.handleDrop}
      data-column-reorder-scope
      style={paneStyle}
      tabIndex={0}
      // The pane a dialog hands focus back to when what opened it is gone.
      onFocusCapture={(event) => {
        if (event.currentTarget.hasAttribute('data-focus-home')) return;
        for (const other of document.querySelectorAll('[data-focus-home]'))
          other.removeAttribute('data-focus-home');
        event.currentTarget.setAttribute('data-focus-home', '');
        onActivate?.();
      }}
      onKeyDown={handlePaneKeyDown}
      onMouseDownCapture={(event) => {
        for (const other of document.querySelectorAll('[data-focus-home]')) {
          if (other !== event.currentTarget) other.removeAttribute('data-focus-home');
        }
        event.currentTarget.setAttribute('data-focus-home', '');
        onActivate?.();
      }}
      aria-activedescendant={activeRowId}
    >
      <div
        ref={dragDrop.ghostRef}
        className={`drag-move-ghost ${dragDrop.showGhost && !dragDrop.dragRejected ? 'active' : ''}`}
      >
        <span className="mode">{t('dragMove.modeCopy')}</span>
      </div>
      {dockedTerminalSlot ? (
        <div className="pane-docked-terminal">{dockedTerminalSlot}</div>
      ) : (
        <>
          <PaneTitleBar
            title={title}
            titleSlot={titleSlot}
            updatedAt={updatedAt}
            disconnected={disconnected}
            side={side}
            search={search}
            toolbar={toolbar}
            sourceRef={sourceRef}
            t={t}
            keyboardShortcuts={keyboardShortcuts}
          />

          {!disconnected && (
            <PathBar
              kind={kind}
              dragOverPath={dragDrop.dragOverPath}
              crumbs={crumbs}
              onCrumbClick={onCrumbClick}
              onDriveMenuOpen={onDriveMenuOpen}
              driveMenuOpen={driveMenuOpen}
              onPathSubmit={onPathSubmit}
            />
          )}

          {/* Wraps the column header + list together as one shrinkable unit —
          .pane's min-height covers only .pane-titlebar + .pane-path, so
          once a pane gets squeezed past that (see theme.css), this whole
          body (header row included) clips away instead of the header
          insisting on its own always-visible slot. */}
          <div
            ref={splitAreaRef}
            className={`pane-split-area ${terminalSlot ? `has-terminal terminal-${terminalMode}` : ''}`}
          >
            <div
              className="pane-body"
              style={
                terminalSlot && terminalMode === 'split'
                  ? { flex: `${1 - terminalSplitRatio} 1 0%` }
                  : undefined
              }
              // Scroll does not bubble; capturing it here serves the plain and the
              // virtualized list alike, and the header follows the rows sideways.
              onScrollCapture={(event) => {
                const list = event.target as HTMLElement;
                if (!list.classList.contains('pane-list')) return;
                const header = event.currentTarget.querySelector<HTMLElement>('.row-header');
                if (header) header.scrollLeft = list.scrollLeft;
              }}
            >
              {!disconnected && (
                <FileColumnHeader
                  activeColumns={activeColumns}
                  autoFitColumn={autoFitColumn}
                  registerHeaderRef={registerHeaderRef}
                  getDragHandleProps={getDragHandleProps}
                  columnLabels={columnLabels}
                  draggedColumn={draggedColumn}
                  gridTemplateColumns={gridTemplateColumns}
                  nameAscExplicit={nameAscExplicit}
                  nameHeaderRef={nameHeaderRef}
                  reorderable={Boolean(onVisibleColumnsChange)}
                  resizable={Boolean(onColumnWidthsChange)}
                  sortDir={sortDir}
                  sortKey={sortKey}
                  startColumnResize={startColumnResize}
                  suppressColumnClickRef={suppressColumnClickRef}
                  t={t}
                  toggleSort={toggleSort}
                  onContextMenu={contextMenu.openColumns}
                />
              )}

              {/* Hidden always-mounted probe, never the empty/loading placeholder
            or a real entry — .row's height comes entirely from padding/font
            (single line, no wrapping), so one throwaway row is exactly as
            tall as any real one, and measuring it directly means the fixed
            itemSize below never has to hardcode a number that'd silently
            drift out of sync with a future CSS tweak. */}
              <div
                ref={rowProbeRef}
                aria-hidden="true"
                className="row"
                style={{
                  position: 'absolute',
                  visibility: 'hidden',
                  pointerEvents: 'none',
                  top: -9999,
                  insetInlineStart: -9999,
                  width: 300,
                  gridTemplateColumns: `${iconTrackWidth}px 1fr`,
                }}
              >
                <span className="icon">
                  <Icon name="file" size={iconSize} />
                </span>
                <span className="name">{t('filePane.rowProbeSample')}</span>
              </div>

              <FileList
                virtualized={isVirtualized}
                listRef={listRef}
                viewportRef={viewportRef}
                viewportSize={viewportSize}
                rowHeight={rowHeight}
                entries={sorted}
                renderRow={renderRow}
                className={paneListClassName}
                listProps={{
                  'data-side': side,
                  role: 'listbox',
                  'aria-multiselectable': 'true',
                  'aria-label': t('filePane.filesAriaLabel'),
                  onPointerDown: startMarquee,
                  onClick: (e) => {
                    if (hostPlatform() === 'macos' && e.ctrlKey && !e.metaKey && e.button === 0) {
                      contextMenu.openFiles(e, null);
                    }
                  },
                  onContextMenu: (e) => contextMenu.openFiles(e, null),
                }}
                loading={loading}
                disconnected={disconnected}
                filterText={filterText}
                hasError={hasLoadError}
                onClearFilter={() => {
                  search.close();
                  paneRef.current?.focus({ preventScroll: true });
                }}
                emptyMessage={emptyMessage}
                gridTemplateColumns={rowGridTemplateColumns}
                t={t}
              />

              {showSummary && paneSummary && (
                <div
                  ref={summaryRef}
                  className="pane-summary"
                  aria-hidden={errorVisible || undefined}
                >
                  <TruncatedText className="pane-summary-text" tooltip={paneSummary}>
                    {paneSummary}
                  </TruncatedText>
                </div>
              )}

              {/* Named over the blurred list while a drag hovers a pane that cannot
            take it — a Server pane with no session. Always mounted and shown
            by CSS off the same class that blurs the list, so a drag from
            Explorer and one between panes answer alike without either path
            knowing this element is here. */}
              <div className="pane-drop-refusal" aria-hidden="true">
                <span>{t('filePane.connectFirst')}</span>
              </div>
            </div>

            {errorVisible && onDismissError && (
              <StatusStripMessage
                className="pane-error-bar"
                tone="error"
                message={errorMessage}
                items={errorMessages}
                formatTime={formatLogTime.clock}
                replacesRef={canReplaceSummary ? summaryRef : undefined}
                onTransitionPhaseChange={setErrorPhase}
                onDismissItem={(errorId) => {
                  const remaining = (errorMessages?.length ?? 1) - 1;
                  const active = document.activeElement;
                  const restorePaneFocus =
                    remaining <= 0 &&
                    active instanceof Element &&
                    paneRef.current?.contains(active) &&
                    active.closest('.pane-error-bar') !== null;
                  onDismissError(errorId);
                  if (restorePaneFocus) paneRef.current?.focus({ preventScroll: true });
                }}
                onDismiss={() => {
                  const active = document.activeElement;
                  const restorePaneFocus =
                    active instanceof Element &&
                    paneRef.current?.contains(active) &&
                    active.closest('.pane-error-bar') !== null;
                  onDismissError();
                  if (restorePaneFocus) paneRef.current?.focus({ preventScroll: true });
                }}
              />
            )}

            {terminalSlot && (
              <>
                <div
                  className={`section-resizer terminal-resizer ${resizingTerminal ? 'dragging' : ''}`}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    paneRef.current?.focus({ preventScroll: true });
                    preDragRatioRef.current = terminalSplitRatio;
                    dragModeRef.current =
                      terminalMode === 'collapsed' || terminalMode === 'maximized'
                        ? terminalMode
                        : 'split';
                    dragStartYRef.current = event.clientY / getInterfaceScale();
                    dragMovedRef.current = false;
                    setResizingTerminal(true);
                  }}
                  onDoubleClick={
                    terminalMode === 'collapsed' || terminalMode === 'maximized'
                      ? () => onTerminalModeChange?.('split')
                      : onTerminalSplitReset
                  }
                  data-tooltip={t('terminal.resize')}
                />
                <div
                  key="terminal-slot"
                  ref={terminalSlotRef}
                  className={`pane-terminal-slot is-${terminalMode}`}
                  style={
                    terminalMode === 'split' ? { flex: `${terminalSplitRatio} 1 0%` } : undefined
                  }
                >
                  {terminalSlot}
                </div>
              </>
            )}
          </div>
        </>
      )}

      {contextMenu.menu && (
        <ContextMenu
          x={contextMenu.menu.x}
          y={contextMenu.menu.y}
          items={contextMenu.menu.items}
          onClose={contextMenu.close}
        />
      )}

      {/* Hidden until startMarquee's own mousemove handler flips it on and
          starts positioning it directly — position:fixed means its
          left/top/width/height can just be raw viewport pixels straight off
          the two corner mouse events, with no scroll-offset math needed
          regardless of which pane-list variant (virtualized or not) the
          drag started in. */}
      <div ref={marqueeElRef} className="marquee-select" />
    </div>
  );
}

export default memo(FilePane);
