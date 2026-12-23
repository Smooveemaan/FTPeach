import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildVisibleTreeRows,
  canCreateSubfolder,
  canReparentFolder,
  descendantFolderIds,
  entriesForManager,
  findProbableDuplicate,
  folderBranchStats,
  folderDepth,
  folderPathLabel,
  loadCollapsedFolderIds,
  loadSortMode,
  MAX_FOLDER_DEPTH,
  maxSubtreeDepth,
  orderedFolderOptions,
  saveCollapsedFolderIds,
  saveSortMode,
  sortManagedEntries,
} from '../../../src/features/sites/siteManagerModel.ts';
import { duplicateName } from '../../../src/features/sites/siteForm.ts';
import type { ManagedSite } from '../../../src/shared/siteContracts.ts';

const entries: ManagedSite[] = [
  { id: 'folder', kind: 'folder', name: 'Servers' },
  {
    id: 'z',
    kind: 'site',
    name: 'Zulu',
    protocol: 'sftp',
    host: 'same.test',
    port: 22,
    user: 'me',
    parentId: 'folder',
  },
  {
    id: 'a',
    kind: 'site',
    name: 'Alpha',
    protocol: 'ftp',
    host: 'ftp.test',
    port: 21,
    parentId: null,
  },
  { id: 'local', kind: 'local', name: 'Work', localPath: 'C:\\Work', parentId: null },
];

test('duplicate detection normalizes connection identity but excludes the edited entry', () => {
  assert.equal(
    findProbableDuplicate(entries, {
      id: 'candidate',
      name: 'Candidate',
      protocol: 'sftp',
      host: ' SAME.TEST ',
      port: 22,
      user: 'ME',
    })?.id,
    'z',
  );
  const second = entries[1];
  assert.ok(second);
  assert.equal(findProbableDuplicate(entries, second, 'z'), null);
  // No port is the protocol's default: the same server as port 22.
  assert.equal(
    findProbableDuplicate(entries, { name: 'New', protocol: 'sftp', host: 'same.test', user: 'me' })
      ?.id,
    'z',
  );
});

test('a copy takes the first free number, also when copied again', () => {
  assert.equal(duplicateName('Prod', ['Prod']), 'Prod (2)');
  assert.equal(duplicateName('Prod (2)', ['Prod', 'Prod (2)']), 'Prod (3)');
  assert.equal(duplicateName('Prod', ['Prod', 'Prod (2)', 'Prod (4)']), 'Prod (3)');
});

test('name/protocol sorting preserves folders and their child grouping', () => {
  assert.deepEqual(
    sortManagedEntries(entries, 'name').map(({ id }) => id),
    ['folder', 'z', 'a', 'local'],
  );
  assert.deepEqual(sortManagedEntries(entries, 'manual'), entries);
});

test('manager entries stay in their scope and orphaned items return to the root', () => {
  const scoped: ManagedSite[] = [
    ...entries,
    { id: 'local-folder', kind: 'folder', name: 'Local', managerScope: 'localPaths' },
    {
      id: 'nested-local',
      kind: 'local',
      name: 'Nested local',
      localPath: 'D:\\Work',
      parentId: 'local-folder',
    },
    {
      id: 'orphan',
      kind: 'site',
      name: 'Orphan',
      protocol: 'sftp',
      parentId: 'missing-folder',
    },
  ];

  assert.deepEqual(
    entriesForManager(scoped, 'localPaths').map(({ id }) => id),
    ['local-folder', 'local', 'nested-local'],
  );
  assert.equal(
    entriesForManager(scoped, 'bookmarks').find(({ id }) => id === 'orphan')?.parentId,
    null,
  );
});

test('automatic sorting keeps folder order, stable siblings and root items without mutation', () => {
  const source: ManagedSite[] = [
    { id: 'b', kind: 'folder', name: 'Beta' },
    { id: 'a', kind: 'folder', name: 'Alpha' },
    { id: 'b2', name: 'Zulu', protocol: 'ftp', parentId: 'b' },
    { id: 'a1', name: 'Same', protocol: 'sftp', parentId: 'a' },
    { id: 'b1', name: 'Alpha', protocol: 'sftp', parentId: 'b' },
    { id: 'a2', name: 'Same', protocol: 'sftp', parentId: 'a' },
    { id: 'root', name: 'Root', protocol: 'ftp' },
  ];
  const snapshot = structuredClone(source);
  for (const entry of source) Object.freeze(entry);
  Object.freeze(source);
  assert.deepEqual(
    sortManagedEntries(source, 'name').map(({ id }) => id),
    ['a', 'b', 'a1', 'a2', 'b1', 'b2', 'root'],
  );
  assert.deepEqual(
    sortManagedEntries(source, 'protocol').map(({ id }) => id),
    ['a', 'b', 'a1', 'a2', 'b2', 'b1', 'root'],
  );
  assert.strictEqual(sortManagedEntries(source, 'manual'), source);
  for (const entry of sortManagedEntries(source, 'name')) {
    assert.strictEqual(
      entry,
      source.find(({ id }) => id === entry.id),
    );
  }
  assert.deepEqual(source, snapshot);
});

test('automatic sorting handles a folder larger than the argument limit', () => {
  const folder: ManagedSite = { id: 'folder', kind: 'folder', name: 'Folder' };
  const children: ManagedSite[] = Array.from({ length: 150_000 }, (_, index) => ({
    id: String(index),
    name: 'Site',
    parentId: folder.id,
  }));
  assert.deepEqual(sortManagedEntries([folder, ...children], 'name'), [folder, ...children]);
});

test('bookmark manager sorts numbered folders and sites in natural numeric order', () => {
  const numbered: ManagedSite[] = [
    { id: 'f10', kind: 'folder', name: 'Cluster 10' },
    { id: 'f2', kind: 'folder', name: 'Cluster 2' },
    { id: 's10', name: 'Node 10', protocol: 'sftp', parentId: 'f2' },
    { id: 's2', name: 'Node 2', protocol: 'sftp', parentId: 'f2' },
    { id: 's01', name: 'Node 01', protocol: 'sftp', parentId: 'f2' },
    { id: 'r10', name: 'Server 10', protocol: 'ftp' },
    { id: 'r2', name: 'Server 2', protocol: 'ftp' },
  ];
  assert.deepEqual(
    sortManagedEntries(numbered, 'name').map(({ id }) => id),
    ['f2', 'f10', 's01', 's2', 's10', 'r2', 'r10'],
  );
  assert.deepEqual(
    sortManagedEntries(numbered, 'protocol').map(({ id }) => id),
    ['f2', 'f10', 's01', 's2', 's10', 'r2', 'r10'],
  );
});

test('nested folder depth, subtree bounds, cycle rejection and sibling uniqueness rules', () => {
  const tree: ManagedSite[] = [
    { id: 'f1', kind: 'folder', name: 'Clients', parentId: null },
    { id: 'f2', kind: 'folder', name: 'EU', parentId: 'f1' },
    { id: 'f3', kind: 'folder', name: 'Prod', parentId: 'f2' },
    { id: 'f4', kind: 'folder', name: 'Edge', parentId: 'f3' },
    { id: 'other', kind: 'folder', name: 'Other', parentId: null },
    { id: 'dup', kind: 'folder', name: 'eu', parentId: 'other' },
    { id: 's1', kind: 'site', name: 'Alpha', host: 'a.test', parentId: 'f1' },
    { id: 's2', kind: 'site', name: 'Beta', host: 'b.test', parentId: 'f4' },
  ];
  const byId = new Map(tree.map((e) => [e.id, e]));

  assert.equal(MAX_FOLDER_DEPTH, 4);
  assert.equal(folderDepth('f1', byId), 1);
  assert.equal(folderDepth('f4', byId), 4);
  assert.equal(maxSubtreeDepth('f1', tree), 4);
  assert.equal(maxSubtreeDepth('f3', tree), 2);
  assert.deepEqual([...descendantFolderIds('f1', tree)].sort(), ['f2', 'f3', 'f4']);

  assert.equal(canCreateSubfolder('f3', byId), true);
  assert.equal(canCreateSubfolder('f4', byId), false);

  // Self-parenting and descendant cycles are rejected.
  assert.equal(canReparentFolder('f1', 'f1', tree, byId), false);
  assert.equal(canReparentFolder('f1', 'f3', tree, byId), false);
  // Moving a 2-level subtree (f3 -> f4) into a depth-3 folder would reach depth 5 -> rejected.
  assert.equal(canReparentFolder('f3', 'f2', tree, byId), true);
  // Moving a 3-level subtree (f2 -> f3 -> f4) into depth-2 folder `dup` would reach depth 5 -> rejected.
  assert.equal(canReparentFolder('f2', 'dup', tree, byId), false);
  // Sibling name collision (`EU` vs `eu` under `other`) -> rejected.
  assert.equal(canReparentFolder('f2', 'other', tree, byId), false);
  // Moving `f3` (`Prod`) into `other` (depth 1 + subtree 2 = 3, no name collision) -> allowed.
  assert.equal(canReparentFolder('f3', 'other', tree, byId), true);

  assert.equal(folderPathLabel('f4', byId), 'Clients / EU / Prod / Edge');
  assert.deepEqual(folderBranchStats('f1', tree), {
    subfolders: 3,
    directItems: 1,
    totalItems: 2,
    hasDirectChildren: true,
  });

  // orderedFolderOptions excludes self, descendants and targets exceeding maxAllowedDepth.
  assert.deepEqual(
    orderedFolderOptions(tree, { excludeFolderId: 'f2', maxAllowedDepth: 2 }).map((o) => ({
      id: o.id,
      label: o.label,
    })),
    [
      { id: 'f1', label: 'Clients' },
      { id: 'other', label: 'Other' },
      { id: 'dup', label: 'Other / eu' },
    ],
  );
});

test('entriesForManager breaks malformed folder cycles so tree walks stay acyclic', () => {
  const cyclic: ManagedSite[] = [
    { id: 'a', kind: 'folder', name: 'A', parentId: 'b' },
    { id: 'b', kind: 'folder', name: 'B', parentId: 'a' },
    { id: 'self', kind: 'folder', name: 'Self', parentId: 'self' },
  ];
  const cleaned = entriesForManager(cyclic, 'bookmarks');
  assert.deepEqual(
    cleaned.map((e) => [e.id, e.parentId]),
    [
      ['a', null],
      ['b', null],
      ['self', null],
    ],
  );
});

test('buildVisibleTreeRows renders nested hierarchy, matchDetail only outside name, and divider', () => {
  const tree: ManagedSite[] = [
    { id: 'clients', kind: 'folder', name: 'Clients', parentId: null },
    { id: 'eu', kind: 'folder', name: 'EU', parentId: 'clients' },
    {
      id: 'prod',
      kind: 'site',
      name: 'Main App',
      protocol: 'sftp',
      host: 'eu-prod.example.test',
      port: 22,
      user: 'deploy',
      parentId: 'eu',
    },
    {
      id: 'root',
      kind: 'site',
      name: 'Sandbox',
      protocol: 'ftp',
      host: 'sandbox.test',
      port: 21,
      parentId: null,
    },
  ];

  // Collapsed root folder hides nested folder and child bookmark.
  const collapsed = buildVisibleTreeRows(tree, new Set());
  assert.deepEqual(
    collapsed.map((r) => ({ id: r.id, depth: r.depth })),
    [
      { id: 'clients', depth: 0 },
      { id: 'root', depth: 0 },
    ],
  );

  // Search by host keeps full ancestor chain expanded and sets matchDetail.
  const byHost = buildVisibleTreeRows(tree, new Set(), 'eu-prod');
  assert.deepEqual(
    byHost.map((r) => ({ id: r.id, depth: r.depth, hasDetail: Boolean(r.matchDetail) })),
    [
      { id: 'clients', depth: 0, hasDetail: false },
      { id: 'eu', depth: 1, hasDetail: false },
      { id: 'prod', depth: 2, hasDetail: true },
    ],
  );

  // Search by bookmark name omits matchDetail so the row stays single-line.
  const byName = buildVisibleTreeRows(tree, new Set(), 'Main App');
  assert.equal(byName.find((r) => r.id === 'prod')?.matchDetail, undefined);

  // Search by ancestor folder name surfaces its nested bookmarks.
  const byAncestor = buildVisibleTreeRows(tree, new Set(), 'Clients');
  assert.deepEqual(
    byAncestor.map((r) => r.id),
    ['clients', 'eu', 'prod'],
  );
});

test('sortMode and collapsedFolderIds persist via localStorage and reject invalid values', () => {
  const store = new Map<string, string>();
  const orig = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
  });
  try {
    assert.equal(loadSortMode('bookmarks'), 'manual');
    saveSortMode('bookmarks', 'protocol');
    assert.equal(loadSortMode('bookmarks'), 'protocol');

    // Local Paths never permits protocol sorting even if written directly.
    saveSortMode('localPaths', 'protocol');
    assert.equal(loadSortMode('localPaths'), 'manual');
    store.set('bookmarkSortMode:localPaths', 'protocol');
    assert.equal(loadSortMode('localPaths'), 'manual');
    saveSortMode('localPaths', 'name');
    assert.equal(loadSortMode('localPaths'), 'name');

    saveCollapsedFolderIds(new Set(['f1', 'f2']));
    assert.deepEqual([...loadCollapsedFolderIds()].sort(), ['f1', 'f2']);

    store.set('collapsedBookmarkFolders', '{not-json');
    assert.deepEqual([...loadCollapsedFolderIds()], []);
  } finally {
    if (orig) Object.defineProperty(globalThis, 'localStorage', orig);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
