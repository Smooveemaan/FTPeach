import assert from 'node:assert/strict';
import test from 'node:test';

import i18n from '../../../src/i18n/index.ts';
import {
  COLUMN_DEFS,
  DEFAULT_FILE_SORT,
  filterAndSortEntries,
  fileIconName,
  formatFolderSizeText,
  formatFolderSizeTooltip,
  formatPaneSummary,
  nextFileSortState,
  shouldVirtualize,
  summarizeFolderEntries,
} from '../../../src/features/file-browser/components/fileListModel.ts';
import type { FolderSizeEntry } from '../../../src/features/file-browser/components/fileListModel.ts';
import { isolate } from '../../../src/shared/bidi.ts';

test('file pane model maps known extensions and keeps a neutral fallback', () => {
  assert.equal(fileIconName({ name: 'photo.PNG', isDirectory: false }), 'fileImage');
  assert.equal(fileIconName({ name: 'folder.png', isDirectory: true }), 'fileFolder');
  assert.equal(fileIconName({ name: 'README', isDirectory: false }), 'file');
});

test('file pane model sorts numeric and name columns in both directions', () => {
  const entries = [
    { name: 'b-large', isDirectory: false, size: 2 },
    { name: 'a-small', isDirectory: false, size: 1 },
    { name: 'folder', isDirectory: true },
  ];
  const sorted = (sortKey: 'size' | 'name', sortDir: 'asc' | 'desc') =>
    filterAndSortEntries(entries, { sortKey, sortDir, t: (key) => key }).map((e) => e.name);
  assert.deepEqual(sorted('size', 'asc'), ['folder', 'a-small', 'b-large']);
  assert.deepEqual(sorted('size', 'desc'), ['folder', 'b-large', 'a-small']);
  assert.deepEqual(sorted('name', 'asc'), ['folder', 'a-small', 'b-large']);
  assert.deepEqual(sorted('name', 'desc'), ['folder', 'b-large', 'a-small']);
});

test('file pane model sorts numbers in names naturally, including leading zeros and Cyrillic', async () => {
  const previousLanguage = i18n.language;
  try {
    await i18n.changeLanguage('en');
    const numericEntries = [
      'file10.txt',
      'file2.txt',
      'file1.txt',
      'file01.txt',
      'file001.txt',
      'file02.txt',
      'IMG_100.jpg',
      'IMG_10.jpg',
      'IMG_9.jpg',
    ].map((name) => ({ name, isDirectory: false }));

    assert.deepEqual(
      filterAndSortEntries(numericEntries, { sortKey: 'name', sortDir: 'asc', t: (k) => k }).map(
        (e) => e.name,
      ),
      [
        'file001.txt',
        'file01.txt',
        'file1.txt',
        'file02.txt',
        'file2.txt',
        'file10.txt',
        'IMG_9.jpg',
        'IMG_10.jpg',
        'IMG_100.jpg',
      ],
    );
    assert.deepEqual(
      filterAndSortEntries(numericEntries, { sortKey: 'name', sortDir: 'desc', t: (k) => k }).map(
        (e) => e.name,
      ),
      [
        'IMG_100.jpg',
        'IMG_10.jpg',
        'IMG_9.jpg',
        'file10.txt',
        'file2.txt',
        'file02.txt',
        'file1.txt',
        'file01.txt',
        'file001.txt',
      ],
    );

    // Cyrillic names with multi-digit numbers ("Glava 2", "Glava 10", "Foto_09", "Foto_10")
    // plus a Latin name to verify collator cache invalidation when switching to Russian locale.
    await i18n.changeLanguage('ru');
    const cyrillic = [
      'Alpha 1.txt',
      '\u0413\u043b\u0430\u0432\u0430 10.txt',
      '\u0413\u043b\u0430\u0432\u0430 2.txt',
      '\u0424\u043e\u0442\u043e_10.jpg',
      '\u0424\u043e\u0442\u043e_09.jpg',
    ].map((name) => ({ name, isDirectory: false }));
    assert.deepEqual(
      filterAndSortEntries(cyrillic, { sortKey: 'name', sortDir: 'asc', t: (k) => k }).map(
        (e) => e.name,
      ),
      [
        '\u0413\u043b\u0430\u0432\u0430 2.txt',
        '\u0413\u043b\u0430\u0432\u0430 10.txt',
        '\u0424\u043e\u0442\u043e_09.jpg',
        '\u0424\u043e\u0442\u043e_10.jpg',
        'Alpha 1.txt',
      ],
    );
  } finally {
    await i18n.changeLanguage(previousLanguage);
  }
});

test('equal dates, sizes, and types tie-break by natural name ascending in both sort directions', () => {
  const sameDate = '2026-10-16T14:04:00Z';
  const newerDate = '2026-10-17T09:00:00Z';
  const entries = [
    { name: 'dir10', isDirectory: true, modifiedAt: sameDate, size: 0 },
    { name: 'dir2', isDirectory: true, modifiedAt: sameDate, size: 0 },
    { name: 'IMG_10.jpg', isDirectory: false, modifiedAt: sameDate, size: 500 },
    { name: 'IMG_2.jpg', isDirectory: false, modifiedAt: sameDate, size: 500 },
    { name: 'IMG_1.jpg', isDirectory: false, modifiedAt: sameDate, size: 500 },
    { name: 'latest.txt', isDirectory: false, modifiedAt: newerDate, size: 900 },
    { name: 'bad-date-b.txt', isDirectory: false, modifiedAt: 'not-a-date', size: 500 },
    { name: 'bad-date-a.txt', isDirectory: false, modifiedAt: 'not-a-date', size: 500 },
  ];
  const sort = (sortKey: 'modifiedAt' | 'size' | 'type', sortDir: 'asc' | 'desc') =>
    filterAndSortEntries(entries, {
      sortKey,
      sortDir,
      t: (k, p?: Record<string, unknown>) => (p?.ext ? String(p.ext) : k),
    }).map((e) => e.name);

  // Date tie-breaks (including malformed dates normalized to 0) sort by natural name ascending
  // regardless of primary direction.
  assert.deepEqual(sort('modifiedAt', 'asc'), [
    'dir2',
    'dir10',
    'bad-date-a.txt',
    'bad-date-b.txt',
    'IMG_1.jpg',
    'IMG_2.jpg',
    'IMG_10.jpg',
    'latest.txt',
  ]);
  assert.deepEqual(sort('modifiedAt', 'desc'), [
    'dir2',
    'dir10',
    'latest.txt',
    'IMG_1.jpg',
    'IMG_2.jpg',
    'IMG_10.jpg',
    'bad-date-a.txt',
    'bad-date-b.txt',
  ]);

  // Size tie-breaks (including folders whose sortValue is -1) stay ascending by natural name.
  assert.deepEqual(sort('size', 'asc'), [
    'dir2',
    'dir10',
    'bad-date-a.txt',
    'bad-date-b.txt',
    'IMG_1.jpg',
    'IMG_2.jpg',
    'IMG_10.jpg',
    'latest.txt',
  ]);
  assert.deepEqual(sort('size', 'desc'), [
    'dir2',
    'dir10',
    'latest.txt',
    'bad-date-a.txt',
    'bad-date-b.txt',
    'IMG_1.jpg',
    'IMG_2.jpg',
    'IMG_10.jpg',
  ]);

  // Type tie-breaks keep equal extensions in ascending natural name order in both directions.
  assert.deepEqual(sort('type', 'asc'), [
    'dir2',
    'dir10',
    'IMG_1.jpg',
    'IMG_2.jpg',
    'IMG_10.jpg',
    'bad-date-a.txt',
    'bad-date-b.txt',
    'latest.txt',
  ]);
  assert.deepEqual(sort('type', 'desc'), [
    'dir2',
    'dir10',
    'bad-date-a.txt',
    'bad-date-b.txt',
    'latest.txt',
    'IMG_1.jpg',
    'IMG_2.jpg',
    'IMG_10.jpg',
  ]);
});

test('foldersFirst=false mixes folders and files across name, date, size, and type sorting', () => {
  const entries = [
    { name: 'z-folder', isDirectory: true, modifiedAt: '2026-10-01T10:00:00Z' },
    { name: 'a-file.txt', isDirectory: false, modifiedAt: '2026-10-02T10:00:00Z', size: 100 },
    { name: 'm-folder', isDirectory: true, modifiedAt: '2026-10-03T10:00:00Z' },
    { name: 'b-file.txt', isDirectory: false, modifiedAt: '2026-10-03T10:00:00Z', size: 50 },
    { name: 'plain', isDirectory: false, modifiedAt: '2026-10-01T09:00:00Z', size: 0 },
  ];
  const typeT = (key: string, params?: Record<string, unknown>) => {
    if (key === 'filePane.fileTypeFolder') return 'File folder';
    if (key === 'filePane.fileTypeGeneric') return 'File';
    if (key === 'filePane.fileTypeWithExt') return `${String(params?.ext)} File`;
    return key;
  };
  const sort = (
    sortKey: 'name' | 'modifiedAt' | 'size' | 'type',
    sortDir: 'asc' | 'desc',
    foldersFirst: boolean,
  ) =>
    filterAndSortEntries(entries, { sortKey, sortDir, foldersFirst, t: typeT }).map((e) => e.name);

  // Default (foldersFirst=true) keeps folders above files.
  assert.deepEqual(sort('name', 'asc', true), [
    'm-folder',
    'z-folder',
    'a-file.txt',
    'b-file.txt',
    'plain',
  ]);
  assert.deepEqual(sort('modifiedAt', 'desc', true), [
    'm-folder',
    'z-folder',
    'b-file.txt',
    'a-file.txt',
    'plain',
  ]);

  // Mixed (foldersFirst=false) orders folders and files together by the active column.
  assert.deepEqual(sort('name', 'asc', false), [
    'a-file.txt',
    'b-file.txt',
    'm-folder',
    'plain',
    'z-folder',
  ]);
  assert.deepEqual(sort('name', 'desc', false), [
    'z-folder',
    'plain',
    'm-folder',
    'b-file.txt',
    'a-file.txt',
  ]);
  // Equal modifiedAt between b-file.txt and m-folder tie-breaks by name ascending.
  assert.deepEqual(sort('modifiedAt', 'desc', false), [
    'b-file.txt',
    'm-folder',
    'a-file.txt',
    'z-folder',
    'plain',
  ]);
  assert.deepEqual(sort('modifiedAt', 'asc', false), [
    'plain',
    'z-folder',
    'a-file.txt',
    'b-file.txt',
    'm-folder',
  ]);
  // Size sorts folders (-1) before 0 B files in asc and at the bottom in desc when not pinned.
  assert.deepEqual(sort('size', 'asc', false), [
    'm-folder',
    'z-folder',
    'plain',
    'b-file.txt',
    'a-file.txt',
  ]);
  assert.deepEqual(sort('size', 'desc', false), [
    'a-file.txt',
    'b-file.txt',
    'plain',
    'm-folder',
    'z-folder',
  ]);
  // String column ("File" < "File folder" < "TXT File") mixes folders and files in both directions.
  assert.deepEqual(sort('type', 'asc', false), [
    'plain',
    'm-folder',
    'z-folder',
    'a-file.txt',
    'b-file.txt',
  ]);
  assert.deepEqual(sort('type', 'desc', false), [
    'a-file.txt',
    'b-file.txt',
    'm-folder',
    'z-folder',
    'plain',
  ]);
});

test('addedAt column renders formatted dates and sorts both with and without folders pinned', () => {
  const entries = [
    {
      name: 'old-archive',
      isDirectory: true,
      modifiedAt: '2025-10-01T10:00:00Z',
      addedAt: '2026-12-20T01:00:00Z',
    },
    {
      name: 'recent.txt',
      isDirectory: false,
      modifiedAt: '2026-12-19T12:00:00Z',
      addedAt: '2026-12-19T12:00:00Z',
    },
    {
      name: 'unpacked-today.jpg',
      isDirectory: false,
      modifiedAt: '2025-10-01T10:00:00Z',
      addedAt: '2026-12-20T01:00:00Z',
    },
    {
      name: 'no-added-date.txt',
      isDirectory: false,
      modifiedAt: '2026-12-21T00:00:00Z',
    },
  ];
  assert.equal(
    COLUMN_DEFS.addedAt.render(
      entries[0]!,
      (k) => k,
      (d) => (d ? `fmt:${String(d)}` : '—'),
    ),
    'fmt:2026-12-20T01:00:00Z',
  );
  assert.equal(
    COLUMN_DEFS.addedAt.render(
      entries[3]!,
      (k) => k,
      (d) => (d ? `fmt:${String(d)}` : '—'),
    ),
    '—',
  );
  // Pinned mode keeps folders above files even when their addedAt is newer or older.
  assert.deepEqual(
    filterAndSortEntries(entries, {
      sortKey: 'addedAt',
      sortDir: 'asc',
      foldersFirst: true,
      t: (k) => k,
    }).map((e) => e.name),
    ['old-archive', 'no-added-date.txt', 'recent.txt', 'unpacked-today.jpg'],
  );
  assert.deepEqual(
    filterAndSortEntries(entries, {
      sortKey: 'addedAt',
      sortDir: 'desc',
      foldersFirst: true,
      t: (k) => k,
    }).map((e) => e.name),
    ['old-archive', 'unpacked-today.jpg', 'recent.txt', 'no-added-date.txt'],
  );
  // Mixed mode puts both freshly-added items first (tie-broken by name ascending) even though
  // their modifiedAt is from October 2025, and missing addedAt stays at the bottom in desc.
  assert.deepEqual(
    filterAndSortEntries(entries, {
      sortKey: 'addedAt',
      sortDir: 'desc',
      foldersFirst: false,
      t: (k) => k,
    }).map((e) => e.name),
    ['old-archive', 'unpacked-today.jpg', 'recent.txt', 'no-added-date.txt'],
  );
  assert.deepEqual(
    filterAndSortEntries(entries, {
      sortKey: 'addedAt',
      sortDir: 'asc',
      foldersFirst: false,
      t: (k) => k,
    }).map((e) => e.name),
    ['no-added-date.txt', 'recent.txt', 'old-archive', 'unpacked-today.jpg'],
  );
});

test('file pane model filters case-insensitively and keeps folders first while sorting', () => {
  const entries = [
    { name: 'beta.txt', isDirectory: false },
    { name: 'Alpha folder', isDirectory: true },
    { name: 'alpha.txt', isDirectory: false },
    { name: 'ignored.txt', isDirectory: false },
  ];

  const result = filterAndSortEntries(entries, {
    filterText: 'ALPHA',
    sortKey: 'name',
    sortDir: 'desc',
    t: (key) => key,
  });

  assert.deepEqual(
    result.map((entry) => entry.name),
    ['Alpha folder', 'alpha.txt'],
  );
  assert.equal(entries.length, 4);
});

test('large directories keep the virtualized list boundary', () => {
  assert.equal(shouldVirtualize(200), false);
  assert.equal(shouldVirtualize(201), true);
});

test('name sorting cycles through default, explicit ascending and descending states', () => {
  const explicitAscending = nextFileSortState(DEFAULT_FILE_SORT, 'name');
  assert.deepEqual(explicitAscending, {
    key: 'name',
    direction: 'asc',
    nameAscendingExplicit: true,
  });

  const descending = nextFileSortState(explicitAscending, 'name');
  assert.deepEqual(descending, {
    key: 'name',
    direction: 'desc',
    nameAscendingExplicit: true,
  });
  assert.equal(nextFileSortState(descending, 'name'), DEFAULT_FILE_SORT);
});

test('secondary column sorting returns to the implicit name order after descending', () => {
  const ascending = nextFileSortState(DEFAULT_FILE_SORT, 'size');
  assert.deepEqual(ascending, {
    key: 'size',
    direction: 'asc',
    nameAscendingExplicit: false,
  });

  const descending = nextFileSortState(ascending, 'size');
  assert.equal(descending.direction, 'desc');
  assert.equal(nextFileSortState(descending, 'size'), DEFAULT_FILE_SORT);
});

const summaryT = (key: string, params?: Record<string, unknown>) =>
  params
    ? `${key}(${Object.entries(params)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(',')})`
    : key;

test('pane summary formats folder, file and byte breakdowns without inventing folder sizes', () => {
  assert.equal(
    formatPaneSummary({
      folderSummary: summarizeFolderEntries([]),
      visibleEntries: [],
      selectedNames: new Set(),
      filterText: '',
      t: summaryT,
    }),
    null,
  );

  const mixed = [
    { name: 'docs', isDirectory: true },
    { name: 'a.txt', isDirectory: false, size: 1024 },
    { name: 'b.txt', isDirectory: false, size: 2048 },
  ];
  assert.equal(
    formatPaneSummary({
      folderSummary: summarizeFolderEntries(mixed),
      visibleEntries: mixed,
      selectedNames: new Set(),
      filterText: '',
      t: summaryT,
    }),
    `filePane.summaryWithSize(items=filePane.summaryFoldersAndFiles(folders=filePane.summaryFolders(count=1),files=filePane.summaryFiles(count=2)),size=${isolate('3.0 KB')})`,
  );

  const foldersOnly = [{ name: 'docs', isDirectory: true, size: 0 }];
  assert.equal(
    formatPaneSummary({
      folderSummary: summarizeFolderEntries(foldersOnly),
      visibleEntries: foldersOnly,
      selectedNames: new Set(),
      filterText: '',
      t: summaryT,
    }),
    'filePane.summaryFolders(count=1)',
  );

  const unknownSizeFiles = [{ name: 'remote.bin', isDirectory: false }];
  assert.equal(
    formatPaneSummary({
      folderSummary: summarizeFolderEntries(unknownSizeFiles),
      visibleEntries: unknownSizeFiles,
      selectedNames: new Set(),
      filterText: '',
      t: summaryT,
    }),
    'filePane.summaryFiles(count=1)',
  );

  const emptyFile = [{ name: 'empty.txt', isDirectory: false, size: 0 }];
  assert.equal(
    formatPaneSummary({
      folderSummary: summarizeFolderEntries(emptyFile),
      visibleEntries: emptyFile,
      selectedNames: new Set(),
      filterText: '',
      t: summaryT,
    }),
    `filePane.summaryWithSize(items=filePane.summaryFiles(count=1),size=${isolate('0 B')})`,
  );
});

test('pane summary reflects selection, folder-only selection and active filters', () => {
  const entries = [
    { name: 'Program Files', isDirectory: true },
    { name: 'note.txt', isDirectory: false, size: 512 },
    { name: 'photo.jpg', isDirectory: false, size: 1536 },
  ];
  const folderSummary = summarizeFolderEntries(entries);

  assert.equal(
    formatPaneSummary({
      folderSummary,
      visibleEntries: entries,
      selectedNames: new Set(['Program Files']),
      filterText: '',
      t: summaryT,
    }),
    'filePane.summarySelected(selected=1,total=3)',
  );

  assert.equal(
    formatPaneSummary({
      folderSummary,
      visibleEntries: entries,
      selectedNames: new Set(['Program Files', 'note.txt']),
      filterText: '',
      t: summaryT,
    }),
    `filePane.summarySelectedWithSize(selected=2,total=3,size=${isolate('512 B')})`,
  );

  // Whitespace filter matches fileListModel's filtering rule (e.g. names with spaces).
  assert.equal(
    formatPaneSummary({
      folderSummary,
      visibleEntries: [entries[0]!],
      selectedNames: new Set(),
      filterText: ' ',
      t: summaryT,
    }),
    'filePane.summaryFiltered(shown=1,total=3)',
  );

  assert.equal(
    formatPaneSummary({
      folderSummary,
      visibleEntries: [],
      selectedNames: new Set(),
      filterText: 'missing',
      t: summaryT,
    }),
    'filePane.summaryFiltered(shown=0,total=3)',
  );

  // Selecting inside a filtered list counts against the filtered matches.
  assert.equal(
    formatPaneSummary({
      folderSummary,
      visibleEntries: [entries[1]!, entries[2]!],
      selectedNames: new Set(['photo.jpg']),
      filterText: '.',
      t: summaryT,
    }),
    `filePane.summarySelectedWithSize(selected=1,total=2,size=${isolate('1.5 KB')})`,
  );
});

test('calculated folder sizes format, sort in Size column, and aggregate honestly in pane summary', () => {
  const exactStats = {
    folders: 2,
    files: 5,
    totalBytes: 2048,
    skippedLinks: 0,
    skippedUnreadable: 0,
    truncated: false,
  };
  const approxStats = {
    folders: 1,
    files: 3,
    totalBytes: 1024,
    skippedLinks: 1,
    skippedUnreadable: 2,
    truncated: true,
  };

  assert.equal(formatFolderSizeText(undefined), '');
  assert.equal(formatFolderSizeText({ status: 'counting', bytes: 0, hasProgress: false }), '…');
  assert.equal(
    formatFolderSizeText({ status: 'counting', bytes: 512, hasProgress: true }),
    '512 B',
  );
  assert.equal(formatFolderSizeText({ status: 'done', stats: exactStats }), '2.0 KB');
  assert.equal(formatFolderSizeText({ status: 'done', stats: approxStats }), '~1.0 KB');
  assert.equal(formatFolderSizeText({ status: 'error', message: 'Access denied' }), '—');

  assert.equal(
    formatFolderSizeTooltip({ status: 'counting', bytes: 0, hasProgress: false }, summaryT),
    'folderProperties.counting',
  );
  assert.equal(
    formatFolderSizeTooltip({ status: 'error', message: 'Access denied' }, summaryT),
    'Access denied',
  );
  const approxTooltip = formatFolderSizeTooltip({ status: 'done', stats: approxStats }, summaryT);
  assert.ok(approxTooltip?.includes(' · folderProperties.skippedLinks(count=1)'));
  assert.ok(approxTooltip?.includes(' · folderProperties.skippedUnreadable(count=2)'));
  assert.ok(approxTooltip?.includes(' · folderProperties.truncated'));

  const emptyDirStats = {
    folders: 0,
    files: 0,
    totalBytes: 0,
    skippedLinks: 0,
    skippedUnreadable: 0,
    truncated: false,
  };
  const entries = [
    { name: 'small-dir', isDirectory: true },
    { name: 'big-dir', isDirectory: true },
    { name: 'empty-dir', isDirectory: true },
    { name: 'counting-dir', isDirectory: true },
    { name: 'unknown-dir', isDirectory: true },
    { name: 'mid.bin', isDirectory: false, size: 1500 },
  ];
  const folderSizes = new Map<string, FolderSizeEntry>([
    ['small-dir', { status: 'done', stats: approxStats }],
    ['big-dir', { status: 'done', stats: exactStats }],
    ['empty-dir', { status: 'done', stats: emptyDirStats }],
    ['counting-dir', { status: 'counting', bytes: 99999, hasProgress: true }],
  ]);

  // foldersFirst=true keeps folders above files and sorts finished folders by size (counting stays at -1).
  assert.deepEqual(
    filterAndSortEntries(entries, {
      sortKey: 'size',
      sortDir: 'desc',
      foldersFirst: true,
      folderSizes,
      t: summaryT,
    }).map((e) => e.name),
    ['big-dir', 'small-dir', 'empty-dir', 'counting-dir', 'unknown-dir', 'mid.bin'],
  );
  // Ascending places uncalculated (-1) before calculated 0 B folders and larger finished folders.
  assert.deepEqual(
    filterAndSortEntries(entries, {
      sortKey: 'size',
      sortDir: 'asc',
      foldersFirst: true,
      folderSizes,
      t: summaryT,
    }).map((e) => e.name),
    ['counting-dir', 'unknown-dir', 'empty-dir', 'small-dir', 'big-dir', 'mid.bin'],
  );
  // foldersFirst=false interleaves finished folders with files by byte size.
  assert.deepEqual(
    filterAndSortEntries(entries, {
      sortKey: 'size',
      sortDir: 'desc',
      foldersFirst: false,
      folderSizes,
      t: summaryT,
    }).map((e) => e.name),
    ['big-dir', 'mid.bin', 'small-dir', 'empty-dir', 'counting-dir', 'unknown-dir'],
  );

  // Selection summary prefixes ~ when any selected finished folder is approximate,
  // omits ~ for exact totals, and withholds folder bytes when any selected folder is unknown.
  const folderSummary = summarizeFolderEntries(entries);
  assert.equal(
    formatPaneSummary({
      folderSummary,
      visibleEntries: entries,
      selectedNames: new Set(['small-dir', 'big-dir']),
      filterText: '',
      folderSizes,
      t: summaryT,
    }),
    `filePane.summarySelectedWithSize(selected=2,total=6,size=${isolate('~3.0 KB')})`,
  );
  assert.equal(
    formatPaneSummary({
      folderSummary,
      visibleEntries: entries,
      selectedNames: new Set(['big-dir', 'empty-dir']),
      filterText: '',
      folderSizes,
      t: summaryT,
    }),
    `filePane.summarySelectedWithSize(selected=2,total=6,size=${isolate('2.0 KB')})`,
  );
  assert.equal(
    formatPaneSummary({
      folderSummary,
      visibleEntries: entries,
      selectedNames: new Set(['big-dir', 'unknown-dir']),
      filterText: '',
      folderSizes,
      t: summaryT,
    }),
    'filePane.summarySelected(selected=2,total=6)',
  );
  assert.equal(
    formatPaneSummary({
      folderSummary,
      visibleEntries: entries,
      selectedNames: new Set(['big-dir', 'mid.bin']),
      filterText: '',
      folderSizes,
      t: summaryT,
    }),
    `filePane.summarySelectedWithSize(selected=2,total=6,size=${isolate('3.5 KB')})`,
  );
});
