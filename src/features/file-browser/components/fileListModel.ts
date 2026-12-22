import { isolate } from '../../../shared/bidi.ts';
import { formatBytes } from '../../../shared/format.ts';
import { compareNaturalNames, naturalCollator } from '../../../shared/naturalSort.ts';
import type { FolderStats } from '../../../platform/ipcContracts.ts';
import type { DateFormatter } from '../../settings/index.ts';
import type { FileEntry } from '../../../shared/paneContracts.ts';
import type { Translate } from '../../../shared/translate.ts';

export type { Translate } from '../../../shared/translate.ts';

export type FolderSizeEntry =
  | { status: 'counting'; bytes: number; hasProgress: boolean }
  | { status: 'done'; stats: FolderStats }
  | { status: 'error'; message: string };

export function isFolderSizeApproximate(stats: FolderStats): boolean {
  return stats.skippedLinks > 0 || stats.skippedUnreadable > 0 || stats.truncated;
}

export function formatFolderSizeText(state: FolderSizeEntry | undefined): string {
  if (!state) return '';
  if (state.status === 'counting') {
    return state.hasProgress && state.bytes > 0 ? formatBytes(state.bytes) : '…';
  }
  if (state.status === 'error') return '—';
  const formatted = formatBytes(state.stats.totalBytes);
  return isFolderSizeApproximate(state.stats) ? `~${formatted}` : formatted;
}

export function formatFolderSizeTooltip(
  state: FolderSizeEntry | undefined,
  t: Translate,
): string | undefined {
  if (!state) return undefined;
  if (state.status === 'counting') return t('folderProperties.counting');
  if (state.status === 'error') return state.message || t('errors.internal');
  const { stats } = state;
  const contains = t('filePane.summaryFoldersAndFiles', {
    folders: t('filePane.summaryFolders', { count: stats.folders }),
    files: t('filePane.summaryFiles', { count: stats.files }),
  });
  const lines = [
    t('filePane.summaryWithSize', {
      items: contains,
      size: isolate(formatBytes(stats.totalBytes)),
    }),
  ];
  if (stats.skippedLinks > 0) {
    lines.push(t('folderProperties.skippedLinks', { count: stats.skippedLinks }));
  }
  if (stats.skippedUnreadable > 0) {
    lines.push(t('folderProperties.skippedUnreadable', { count: stats.skippedUnreadable }));
  }
  if (stats.truncated) {
    lines.push(t('folderProperties.truncated'));
  }
  return lines.join(' · ');
}
/**
 * The optional columns this build knows how to render and sort — the literal
 * keys of {@link COLUMN_DEFS}, not `string`.
 *
 * Column names are persisted in settings, so a settings file written by another
 * build can name a column that does not exist here. That is what
 * {@link isColumnKey} is for: the narrowing happens once, where the persisted
 * value enters, instead of every `COLUMN_DEFS[key]` lookup having to hope.
 */
export type ColumnKey = keyof typeof COLUMN_DEFS;

/** A column plus `name`, which is always shown and so is not a COLUMN_DEFS entry. */
export type SortKey = ColumnKey | 'name';

export interface FileSortState {
  key: SortKey;
  direction: 'asc' | 'desc';
  nameAscendingExplicit: boolean;
}

export const DEFAULT_FILE_SORT: FileSortState = {
  key: 'name',
  direction: 'asc',
  nameAscendingExplicit: false,
};

export function nextFileSortState(state: FileSortState, key: SortKey): FileSortState {
  if (key === 'name') {
    if (state.key !== 'name') {
      return { key: 'name', direction: 'asc', nameAscendingExplicit: true };
    }
    if (state.direction === 'asc' && !state.nameAscendingExplicit) {
      return { ...state, nameAscendingExplicit: true };
    }
    if (state.direction === 'asc') {
      return { key: 'name', direction: 'desc', nameAscendingExplicit: true };
    }
    return DEFAULT_FILE_SORT;
  }

  if (state.key !== key) {
    return { key, direction: 'asc', nameAscendingExplicit: false };
  }
  if (state.direction === 'asc') {
    return { ...state, direction: 'desc' };
  }
  return DEFAULT_FILE_SORT;
}

export const MIN_COLUMN_WIDTH = 50;
export const NAME_DEFAULT_WIDTH = 200;
export const DRAG_THRESHOLD_PX = 4;
export const VIRTUALIZE_THRESHOLD = 200;
export const shouldVirtualize = (entryCount: number): boolean => entryCount > VIRTUALIZE_THRESHOLD;

export { fileIconName } from '../../../shared/fileIcons.ts';

export function fileTypeLabel(entry: FileEntry, t: Translate): string {
  if (entry.isDirectory) return t('filePane.fileTypeFolder');
  const dot = entry.name.lastIndexOf('.');
  if (dot <= 0 || dot === entry.name.length - 1) return t('filePane.fileTypeGeneric');
  return t('filePane.fileTypeWithExt', { ext: entry.name.slice(dot + 1).toUpperCase() });
}

interface ColumnDefinition {
  defaultWidth: number;
  render: (entry: FileEntry, t: Translate, formatDate: DateFormatter) => string;
  sortValue: (entry: FileEntry, t: Translate) => string | number;
}

function dateSortValue(value: string | number | null | undefined): number {
  if (value === null || value === undefined || value === '') return 0;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

export const COLUMN_DEFS = {
  size: {
    defaultWidth: 84,
    render: (e) => (e.isDirectory ? '' : formatBytes(e.size)),
    sortValue: (e) => (e.isDirectory ? -1 : (e.size ?? 0)),
  },
  modifiedAt: {
    defaultWidth: 140,
    render: (e, _t, formatDate) => formatDate(e.modifiedAt),
    sortValue: (e) => dateSortValue(e.modifiedAt),
  },
  addedAt: {
    defaultWidth: 140,
    render: (e, _t, formatDate) => formatDate(e.addedAt),
    sortValue: (e) => dateSortValue(e.addedAt),
  },
  createdAt: {
    defaultWidth: 140,
    render: (e, _t, formatDate) => formatDate(e.createdAt),
    sortValue: (e) => dateSortValue(e.createdAt),
  },
  type: {
    defaultWidth: 130,
    render: (e, t) => fileTypeLabel(e, t),
    sortValue: (e, t) => fileTypeLabel(e, t),
  },
  permissions: {
    defaultWidth: 90,
    render: (e) => e.permissions || '—',
    sortValue: (e) => e.permissions || '',
  },
  owner: { defaultWidth: 100, render: (e) => e.owner || '—', sortValue: (e) => e.owner || '' },
  group: { defaultWidth: 100, render: (e) => e.group || '—', sortValue: (e) => e.group || '' },
} satisfies Record<string, ColumnDefinition>;

/** Narrows a column name that came from persisted settings. */
export function isColumnKey(value: unknown): value is ColumnKey {
  return typeof value === 'string' && Object.hasOwn(COLUMN_DEFS, value);
}

function compareSortValues(
  aValue: string | number,
  bValue: string | number,
  collator: Intl.Collator,
): number {
  if (typeof aValue === 'string' || typeof bValue === 'string') {
    return compareNaturalNames(String(aValue), String(bValue), collator);
  }
  return aValue - bValue;
}

export function filterAndSortEntries(
  entries: readonly FileEntry[],
  {
    filterText = '',
    sortKey = 'name',
    sortDir = 'asc',
    foldersFirst = true,
    folderSizes,
    t,
  }: {
    filterText?: string;
    sortKey?: SortKey;
    sortDir?: 'asc' | 'desc';
    foldersFirst?: boolean;
    folderSizes?: ReadonlyMap<string, FolderSizeEntry> | undefined;
    t: Translate;
  },
): FileEntry[] {
  const normalizedFilter = filterText.toLowerCase();
  const filtered = normalizedFilter
    ? entries.filter((entry) => entry.name.toLowerCase().includes(normalizedFilter))
    : entries;
  const direction = sortDir === 'desc' ? -1 : 1;

  if (sortKey === 'name') {
    const collator = naturalCollator();
    return [...filtered].sort((a, b) => {
      if (foldersFirst && a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return compareNaturalNames(a.name, b.name, collator) * direction;
    });
  }

  // Column renderers can parse dates or translate labels. Cache their sort key once per entry
  // instead of recomputing it for every comparison performed by Array.sort.
  const { sortValue } = COLUMN_DEFS[sortKey];
  const decorated = filtered.map((entry) => {
    if (sortKey === 'size' && entry.isDirectory) {
      const calculated = folderSizes?.get(entry.name);
      return {
        entry,
        value: calculated?.status === 'done' ? calculated.stats.totalBytes : -1,
      };
    }
    return { entry, value: sortValue(entry, t) };
  });
  const collator = naturalCollator();

  decorated.sort((a, b) => {
    if (foldersFirst && a.entry.isDirectory !== b.entry.isDirectory) {
      return a.entry.isDirectory ? -1 : 1;
    }
    const primary = compareSortValues(a.value, b.value, collator) * direction;
    return primary !== 0 ? primary : compareNaturalNames(a.entry.name, b.entry.name, collator);
  });
  return decorated.map(({ entry }) => entry);
}

export interface FolderEntriesSummary {
  folders: number;
  files: number;
  totalBytes: number;
  hasFileSize: boolean;
}

export function summarizeFolderEntries(entries: readonly FileEntry[]): FolderEntriesSummary {
  let folders = 0;
  let files = 0;
  let totalBytes = 0;
  let hasFileSize = false;
  for (const entry of entries) {
    if (entry.isDirectory) {
      folders += 1;
    } else {
      files += 1;
      if (entry.size != null && Number.isFinite(entry.size)) {
        totalBytes += entry.size;
        hasFileSize = true;
      }
    }
  }
  return { folders, files, totalBytes, hasFileSize };
}

export function formatPaneSummary({
  folderSummary,
  visibleEntries,
  selectedNames,
  filterText,
  folderSizes,
  t,
}: {
  folderSummary: FolderEntriesSummary;
  visibleEntries: readonly FileEntry[];
  selectedNames: ReadonlySet<string>;
  filterText: string;
  folderSizes?: ReadonlyMap<string, FolderSizeEntry> | undefined;
  t: Translate;
}): string | null {
  const totalCount = folderSummary.folders + folderSummary.files;
  if (totalCount === 0) return null;
  const isFiltered = filterText.length > 0;
  if (selectedNames.size > 0) {
    let selectedCount = 0;
    let selectedFiles = 0;
    let selectedFileBytes = 0;
    let hasSelectedFileSize = false;
    let selectedCalculatedFolders = 0;
    let selectedUncalculatedFolders = 0;
    let selectedFolderBytes = 0;
    let hasApproximateFolder = false;
    for (const entry of visibleEntries) {
      if (!selectedNames.has(entry.name)) continue;
      selectedCount += 1;
      if (!entry.isDirectory) {
        selectedFiles += 1;
        if (entry.size != null && Number.isFinite(entry.size)) {
          selectedFileBytes += entry.size;
          hasSelectedFileSize = true;
        }
      } else {
        const calculated = folderSizes?.get(entry.name);
        if (calculated?.status === 'done') {
          selectedCalculatedFolders += 1;
          selectedFolderBytes += calculated.stats.totalBytes;
          if (isFolderSizeApproximate(calculated.stats)) hasApproximateFolder = true;
        } else {
          selectedUncalculatedFolders += 1;
        }
      }
    }
    if (selectedCount > 0) {
      const total = isFiltered ? visibleEntries.length : totalCount;
      // Include calculated folder bytes only when every selected folder is known,
      // avoiding a partial folder sum that would understate the selection.
      const allSelectedFoldersKnown =
        selectedCalculatedFolders > 0 && selectedUncalculatedFolders === 0;
      const showSize = (selectedFiles > 0 && hasSelectedFileSize) || allSelectedFoldersKnown;
      const selectedBytes = selectedFileBytes + (allSelectedFoldersKnown ? selectedFolderBytes : 0);
      const formattedSelectedSize = `${allSelectedFoldersKnown && hasApproximateFolder ? '~' : ''}${formatBytes(selectedBytes)}`;
      return showSize
        ? t('filePane.summarySelectedWithSize', {
            selected: selectedCount,
            total,
            size: isolate(formattedSelectedSize),
          })
        : t('filePane.summarySelected', { selected: selectedCount, total });
    }
  }
  if (isFiltered) {
    return t('filePane.summaryFiltered', { shown: visibleEntries.length, total: totalCount });
  }
  const foldersPart =
    folderSummary.folders > 0 ? t('filePane.summaryFolders', { count: folderSummary.folders }) : '';
  const filesPart =
    folderSummary.files > 0 ? t('filePane.summaryFiles', { count: folderSummary.files }) : '';
  const countsPart =
    foldersPart && filesPart
      ? t('filePane.summaryFoldersAndFiles', { folders: foldersPart, files: filesPart })
      : foldersPart || filesPart;
  return folderSummary.files > 0 && folderSummary.hasFileSize
    ? t('filePane.summaryWithSize', {
        items: countsPart,
        size: isolate(formatBytes(folderSummary.totalBytes)),
      })
    : countsPart;
}
