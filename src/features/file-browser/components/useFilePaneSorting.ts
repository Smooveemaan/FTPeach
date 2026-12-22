import { useCallback, useMemo, useReducer, useRef } from 'react';
import type { FileEntry } from '../../../shared/paneContracts.ts';
import type { FolderSizeEntry, SortKey, Translate } from './fileListModel.ts';
import { DEFAULT_FILE_SORT, filterAndSortEntries, nextFileSortState } from './fileListModel.ts';

interface UseFilePaneSortingOptions {
  entries: readonly FileEntry[];
  filterText: string;
  foldersFirst?: boolean;
  folderSizes?: ReadonlyMap<string, FolderSizeEntry> | undefined;
  t: Translate;
}

export interface FilePaneSortingModel {
  nameAscExplicit: boolean;
  sortDir: 'desc' | 'asc';
  sortKey: SortKey;
  sortedEntries: FileEntry[];
  sortedFolderNames: string[];
  toggleSort: (key: SortKey) => void;
}

export default function useFilePaneSorting({
  entries,
  filterText,
  foldersFirst = true,
  folderSizes,
  t,
}: UseFilePaneSortingOptions): FilePaneSortingModel {
  const [sort, selectSortKey] = useReducer(nextFileSortState, DEFAULT_FILE_SORT);
  // Keep a stable reference across live counting ticks so sorting by Size only
  // re-runs when a folder's finished byte total actually arrives or clears.
  const settledSizesRef = useRef<{
    key: string;
    map: ReadonlyMap<string, FolderSizeEntry> | undefined;
  }>({ key: '', map: undefined });
  let settledKey = '';
  if (sort.key === 'size' && folderSizes && folderSizes.size > 0) {
    const parts: string[] = [];
    for (const [name, state] of folderSizes) {
      if (state.status === 'done') parts.push(`${name}\0${state.stats.totalBytes}`);
    }
    settledKey = parts.join('\0');
  }
  if (settledSizesRef.current.key !== settledKey) {
    settledSizesRef.current = { key: settledKey, map: settledKey ? folderSizes : undefined };
  }
  const settledFolderSizes = settledSizesRef.current.map;

  const orderedEntries = useMemo(
    () =>
      filterAndSortEntries(entries, {
        filterText: '',
        sortKey: sort.key,
        sortDir: sort.direction,
        foldersFirst,
        folderSizes: settledFolderSizes,
        t,
      }),
    [entries, foldersFirst, settledFolderSizes, sort, t],
  );
  const sortedEntries = useMemo(() => {
    const filter = filterText.toLowerCase();
    return filter
      ? orderedEntries.filter((entry) => entry.name.toLowerCase().includes(filter))
      : orderedEntries;
  }, [orderedEntries, filterText]);
  const sortedFolderNames = useMemo(
    () => orderedEntries.filter((entry) => entry.isDirectory).map((entry) => entry.name),
    [orderedEntries],
  );
  const toggleSort = useCallback((key: SortKey) => selectSortKey(key), []);

  return {
    nameAscExplicit: sort.nameAscendingExplicit,
    sortDir: sort.direction,
    sortKey: sort.key,
    sortedEntries,
    sortedFolderNames,
    toggleSort,
  };
}
