import { hostPlatform } from '../../../platform/os.ts';
import { memo } from 'react';
import Icon from '../../../components/Icon.tsx';
import {
  COLUMN_DEFS,
  fileIconName,
  formatFolderSizeText,
  formatFolderSizeTooltip,
  isFolderSizeApproximate,
} from './fileListModel.ts';
import { isolate } from '../../../shared/bidi.ts';
import type { CSSProperties, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { isHiddenEntry } from '../../../shared/paneContracts.ts';
import type { FileEntry } from '../../../shared/paneContracts.ts';
import type { PaneId } from '../panes/paneModel.ts';
import type { ColumnKey, FolderSizeEntry, Translate } from './fileListModel.ts';
import { useTruncated } from '../../../hooks/useTruncated.ts';
import { useDateFormatter } from '../../settings/index.ts';

interface FileColumnCellProps {
  columnKey: ColumnKey;
  entry: FileEntry;
  folderSize?: FolderSizeEntry | undefined;
  fileListScale: number;
  t: Translate;
}

function FileColumnCell({ columnKey, entry, folderSize, fileListScale, t }: FileColumnCellProps) {
  const formatDate = useDateFormatter();
  const isFolderSizeCell = columnKey === 'size' && entry.isDirectory && folderSize !== undefined;
  const content = isFolderSizeCell
    ? formatFolderSizeText(folderSize)
    : COLUMN_DEFS[columnKey].render(entry, t, formatDate);
  const tooltip = isFolderSizeCell ? formatFolderSizeTooltip(folderSize, t) : undefined;
  const [ref, truncated] = useTruncated<HTMLSpanElement>([
    content,
    fileListScale,
    folderSize?.status,
  ]);
  if (isFolderSizeCell && folderSize.status === 'counting') {
    return (
      <span
        ref={ref}
        data-column-cell={columnKey}
        className={`col-${columnKey} is-counting${truncated ? ' truncated' : ''}`}
        data-tooltip={tooltip}
      >
        <span className="folder-size-spinner" aria-hidden="true" />
        <bdi>{content}</bdi>
      </span>
    );
  }
  const extraClass = isFolderSizeCell
    ? folderSize.status === 'error'
      ? ' is-error'
      : folderSize.status === 'done' && isFolderSizeApproximate(folderSize.stats)
        ? ' is-approx'
        : ''
    : '';
  return (
    <span
      ref={ref}
      data-column-cell={columnKey}
      className={`col-${columnKey}${extraClass}${truncated ? ' truncated' : ''}`}
      data-tooltip={tooltip}
    >
      <bdi>{content}</bdi>
    </span>
  );
}

interface FileRowProps {
  entry: FileEntry;
  index: number;
  side: PaneId;
  style?: CSSProperties | undefined;
  selected: boolean;
  cut: boolean;
  dragTarget: boolean;
  gridTemplateColumns: string;
  nameWidth: number;
  fileListScale?: number | undefined;
  iconSize?: number | undefined;
  iconTrackWidth?: number | undefined;
  activeColumns: readonly ColumnKey[];
  folderSize?: FolderSizeEntry | undefined;
  t: Translate;
  onRowMouseDown?: ((entry: FileEntry, event: ReactMouseEvent<HTMLDivElement>) => void) | undefined;
  onRowClick?: ((index: number, event: ReactMouseEvent<HTMLDivElement>) => void) | undefined;
  onRowContextMenu?: (
    event: ReactMouseEvent<HTMLDivElement>,
    entry: FileEntry,
    index: number,
  ) => void;
  rename?: ReactNode | undefined;
}

function FileRow({
  entry,
  index,
  side,
  style,
  selected,
  cut,
  dragTarget,
  gridTemplateColumns,
  nameWidth,
  fileListScale = 100,
  iconSize = 13,
  iconTrackWidth = 20,
  activeColumns,
  folderSize,
  t,
  onRowMouseDown,
  onRowClick,
  onRowContextMenu,
  rename,
}: FileRowProps) {
  const rtl = document.documentElement.dir === 'rtl';
  const [nameRef, nameTruncated] = useTruncated<HTMLSpanElement>([
    Boolean(rename),
    entry.name,
    fileListScale,
  ]);

  return (
    <div
      id={`file-row-${side}-${index}`}
      role="option"
      aria-selected={selected}
      aria-label={`${isolate(entry.name)}, ${t(entry.isDirectory ? 'filePane.fileTypeFolder' : 'filePane.fileTypeGeneric')}`}
      data-name={entry.name}
      data-index={index}
      onMouseDown={(e) => {
        if (hostPlatform() === 'macos' && e.ctrlKey && !e.metaKey && e.button === 0) return;
        onRowMouseDown?.(entry, e);
      }}
      className={`row ${entry.isDirectory ? 'is-dir' : ''} ${selected ? 'selected' : ''} ${isHiddenEntry(entry) ? 'is-hidden' : ''} ${dragTarget ? 'drag-target' : ''} ${cut ? 'is-cut' : ''}`}
      style={
        {
          ...style,
          /* react-window physically anchors every virtual row with left: 0.
             Header columns, however, are anchored to the inline start by
             their trailing filler track, so in RTL the two grids diverged.
             Pin fit-content rows to the same right edge as the header. */
          left: rtl ? 'auto' : style?.left,
          right: rtl ? 0 : style?.right,
          gridTemplateColumns,
          width: 'fit-content',
          '--name-cell-width': `${iconTrackWidth + 8 + nameWidth}px`,
        } as CSSProperties
      }
      onClick={(e) => {
        if (hostPlatform() === 'macos' && e.ctrlKey && !e.metaKey && e.button === 0) {
          onRowContextMenu?.(e, entry, index);
          return;
        }
        onRowClick?.(index, e);
      }}
      onContextMenu={(e) => onRowContextMenu?.(e, entry, index)}
    >
      <span className="icon">
        <Icon name={fileIconName(entry)} size={iconSize} />
      </span>
      <span
        ref={nameRef}
        className={`name${rename ? ' is-renaming' : nameTruncated ? ' truncated' : ''}`}
        dir={rename ? undefined : 'auto'}
      >
        {rename || <bdi>{entry.name}</bdi>}
      </span>
      {activeColumns.map((key) => (
        <FileColumnCell
          key={key}
          columnKey={key}
          entry={entry}
          folderSize={key === 'size' ? folderSize : undefined}
          fileListScale={fileListScale}
          t={t}
        />
      ))}
    </div>
  );
}

export default memo(FileRow);
