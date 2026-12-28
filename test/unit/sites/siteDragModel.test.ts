import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildLayoutFromContainers,
  buildSiteContainers,
  canMoveEntriesToFolder,
  computeRowShifts,
  computeVisibleSiteOrder,
  findEntryContainer,
  FOLDERS,
  moveEntriesIntoFolder,
  moveEntryIntoFolder,
  moveSiteToContainerEnd,
  moveSiteRelative,
  resolveEffectiveDragIds,
  resolveFolderDragOutcome,
  resolveSiteDragOutcome,
  ROOT,
  siteContainersMatch,
} from '../../../src/features/sites/siteDragModel.ts';
import type { ManagedSite } from '../../../src/shared/siteContracts.ts';

const entries: ManagedSite[] = [
  { id: 'folder-a', kind: 'folder', name: 'Folder A' },
  { id: 'folder-b', kind: 'folder', name: 'Folder B' },
  { id: 'inside-a', kind: 'site', name: 'Inside A', parentId: 'folder-a' },
  { id: 'root-a', kind: 'site', name: 'Root A', parentId: null },
  { id: 'root-b', kind: 'site', name: 'Root B', parentId: null },
];

test('buildSiteContainers preserves the order inside each visible group', () => {
  assert.deepEqual(buildSiteContainers(entries), {
    [FOLDERS]: ['folder-a', 'folder-b'],
    [ROOT]: ['root-a', 'root-b'],
    'folder-a': ['inside-a'],
    'folder-b': [],
  });
});

test('visible tree order includes children only for expanded folders', () => {
  const containers = buildSiteContainers(entries);

  assert.deepEqual(computeVisibleSiteOrder(containers, new Set()), [
    { id: 'folder-a', kind: 'folder' },
    { id: 'folder-b', kind: 'folder' },
    { id: 'root-a', kind: 'site' },
    { id: 'root-b', kind: 'site' },
  ]);
  assert.deepEqual(computeVisibleSiteOrder(containers, new Set(['folder-a'])), [
    { id: 'folder-a', kind: 'folder' },
    { id: 'inside-a', kind: 'site' },
    { id: 'folder-b', kind: 'folder' },
    { id: 'root-a', kind: 'site' },
    { id: 'root-b', kind: 'site' },
  ]);
});

test('buildSiteContainers falls back a dangling parentId to root instead of dropping the site', () => {
  const withDanglingParent: ManagedSite[] = [
    ...entries,
    { id: 'orphan', kind: 'site', name: 'Orphan', parentId: 'deleted-folder' },
  ];

  const containers = buildSiteContainers(withDanglingParent);

  assert.deepEqual(containers[ROOT], ['root-a', 'root-b', 'orphan']);
  assert.equal(containers['deleted-folder'], undefined);
});

test('moveSiteToContainerEnd moves a root bookmark to the stable final slot', () => {
  const current = buildSiteContainers(entries);
  const next = moveSiteToContainerEnd(current, 'root-a', ROOT);

  assert.deepEqual(next[ROOT], ['root-b', 'root-a']);
  assert.deepEqual(current[ROOT], ['root-a', 'root-b']);
});

test('moveSiteToContainerEnd moves a folder child to the root end exactly once', () => {
  const current = buildSiteContainers(entries);
  const next = moveSiteToContainerEnd(current, 'inside-a', ROOT);

  assert.deepEqual(next['folder-a'], []);
  assert.deepEqual(next[ROOT], ['root-a', 'root-b', 'inside-a']);
  assert.equal(next[ROOT].filter((id) => id === 'inside-a').length, 1);
});

test('moving the existing last item is a referential no-op', () => {
  const current = buildSiteContainers(entries);
  assert.equal(moveSiteToContainerEnd(current, 'root-b', ROOT), current);
});

test('moveSiteRelative inserts before or after a row in another container', () => {
  const current = buildSiteContainers(entries);

  const before = moveSiteRelative(current, 'inside-a', ROOT, 'root-b', false);
  assert.deepEqual(before[ROOT], ['root-a', 'inside-a', 'root-b']);
  assert.deepEqual(before['folder-a'], []);

  const after = moveSiteRelative(current, 'inside-a', ROOT, 'root-b', true);
  assert.deepEqual(after[ROOT], ['root-a', 'root-b', 'inside-a']);
  assert.deepEqual(current['folder-a'], ['inside-a']);
});

test('moveSiteRelative refines the position after a live container projection', () => {
  const projected = {
    [FOLDERS]: ['folder-a'],
    [ROOT]: ['root-a'],
    'folder-a': ['inside-a', 'root-b'],
  };

  const before = moveSiteRelative(projected, 'root-b', 'folder-a', 'inside-a', false);
  assert.deepEqual(before['folder-a'], ['root-b', 'inside-a']);

  const after = moveSiteRelative(before, 'root-b', 'folder-a', 'inside-a', true);
  assert.deepEqual(after['folder-a'], ['inside-a', 'root-b']);
});

test('siteContainersMatch treats absent and empty folder buckets equally', () => {
  assert.equal(
    siteContainersMatch(
      { [FOLDERS]: ['folder-a'], [ROOT]: [], 'folder-a': [] },
      { [FOLDERS]: ['folder-a'], [ROOT]: [] },
    ),
    true,
  );
});

test('nested folder containers preserve subfolder order, visible traversal and layout parentIds', () => {
  const nested: ManagedSite[] = [
    { id: 'f1', kind: 'folder', name: 'Clients', parentId: null },
    { id: 'f2', kind: 'folder', name: 'EU', parentId: 'f1' },
    { id: 'f3', kind: 'folder', name: 'Other', parentId: null },
    { id: 's1', kind: 'site', name: 'Direct', parentId: 'f1' },
    { id: 's2', kind: 'site', name: 'Deep', parentId: 'f2' },
    { id: 'r1', kind: 'site', name: 'Root', parentId: null },
  ];
  const byId = new Map(nested.map((e) => [e.id, e]));
  const containers = buildSiteContainers(nested);
  assert.deepEqual(containers, {
    [FOLDERS]: ['f1', 'f3'],
    [ROOT]: ['r1'],
    f1: ['f2', 's1'],
    f2: ['s2'],
    f3: [],
  });
  assert.equal(findEntryContainer('f2', 'folder', containers), 'f1');
  assert.equal(findEntryContainer('f1', 'folder', containers), FOLDERS);
  assert.equal(findEntryContainer('s2', 'site', containers), 'f2');

  // Expanding f1 shows f2 + s1, but hides s2 until f2 is also expanded.
  assert.deepEqual(
    computeVisibleSiteOrder(containers, new Set(['f1'])).map((row) => row.id),
    ['f1', 'f2', 's1', 'f3', 'r1'],
  );
  assert.deepEqual(
    computeVisibleSiteOrder(containers, new Set(['f1', 'f2'])).map((row) => row.id),
    ['f1', 'f2', 's2', 's1', 'f3', 'r1'],
  );

  // Move nested folder f2 to root, then move f3 into f1; layout persists both folder & site parentIds.
  const movedToRoot = moveEntryIntoFolder(containers, 'f2', 'folder', null);
  assert.deepEqual(movedToRoot[FOLDERS], ['f1', 'f3', 'f2']);
  assert.deepEqual(movedToRoot.f1, ['s1']);

  const nestedOther = moveEntryIntoFolder(movedToRoot, 'f3', 'folder', 'f1');
  const { layout } = buildLayoutFromContainers(nestedOther, byId);
  assert.deepEqual(layout, [
    { id: 'f1', parentId: null },
    { id: 'f2', parentId: null },
    { id: 'r1', parentId: null },
    { id: 'f3', parentId: 'f1' },
    { id: 's1', parentId: 'f1' },
    { id: 's2', parentId: 'f2' },
  ]);
});

test('multi-item drag helpers deduplicate descendants, reject pairwise duplicate folder names, and move blocks atomically', () => {
  const tree: ManagedSite[] = [
    { id: 'f1', kind: 'folder', name: 'Work', parentId: null },
    { id: 'f1-dup', kind: 'folder', name: 'Docs', parentId: 'f1' },
    { id: 'f2', kind: 'folder', name: 'Personal', parentId: null },
    { id: 'f2-dup', kind: 'folder', name: 'docs', parentId: 'f2' },
    { id: 'f3', kind: 'folder', name: 'Archive', parentId: null },
    { id: 's1', kind: 'site', name: 'One', parentId: 'f1' },
    { id: 's2', kind: 'site', name: 'Two', parentId: 'f1' },
    { id: 'r1', kind: 'site', name: 'Root 1', parentId: null },
    { id: 'r2', kind: 'site', name: 'Root 2', parentId: null },
  ];
  const byId = new Map(tree.map((e) => [e.id, e]));
  const containers = buildSiteContainers(tree);
  const visible = computeVisibleSiteOrder(containers, new Set(['f1', 'f2'])).map((e) => e.id);

  // Selecting a folder along with its children keeps only the folder root so children move intact.
  assert.deepEqual(
    resolveEffectiveDragIds(new Set(['f1', 'f1-dup', 's1', 'r2']), 'f1', byId, visible),
    ['f1', 'r2'],
  );
  // Dragging an unselected row ignores the existing multi-selection.
  assert.deepEqual(resolveEffectiveDragIds(new Set(['s1', 's2']), 'r1', byId, visible), ['r1']);

  // Two folders with the same normalized name cannot be moved together into the same target.
  assert.equal(canMoveEntriesToFolder(['f1-dup', 'f2-dup'], 'f3', tree, byId, containers), false);
  assert.equal(canMoveEntriesToFolder(['f1-dup', 's1'], 'f3', tree, byId, containers), true);
  // Moving items that are already in the target folder is rejected as a no-op.
  assert.equal(canMoveEntriesToFolder(['s1', 's2'], 'f1', tree, byId, containers), false);

  // Move mixed group [f1-dup, s1, s2] into f3 keeping subfolder ahead of child sites.
  const movedIntoF3 = moveEntriesIntoFolder(containers, ['s1', 'f1-dup', 's2'], 'f3');
  assert.deepEqual(movedIntoF3.f3, ['f1-dup', 's1', 's2']);
  assert.deepEqual(movedIntoF3.f1, []);
});

test('computeRowShifts offsets only siblings between active and target index', () => {
  const list = ['a', 'b', 'c', 'd'];
  assert.deepEqual(
    [...computeRowShifts(list, 'a', 'c', 28)],
    [
      ['b', -28],
      ['c', -28],
    ],
  );
  assert.deepEqual(
    [...computeRowShifts(list, 'd', 'b', 28)],
    [
      ['b', 28],
      ['c', 28],
    ],
  );
  assert.deepEqual([...computeRowShifts(list, 'b', 'b', 28)], []);
});

test('resolveSiteDragOutcome and resolveFolderDragOutcome pick folder headers, midpoints, and edge swaps cleanly', () => {
  const cs = buildSiteContainers([
    { id: 'f1', kind: 'folder', name: 'F1', parentId: null },
    { id: 'f2', kind: 'folder', name: 'F2', parentId: null },
    { id: 's1', kind: 'site', name: 'S1', parentId: null },
    { id: 's2', kind: 'site', name: 'S2', parentId: null },
  ]);
  const rects = {
    folders: new Map([
      [
        'f1',
        {
          group: { top: 0, bottom: 28, height: 28 },
          header: { top: 0, bottom: 28, height: 28 },
        },
      ],
      [
        'f2',
        {
          group: { top: 28, bottom: 56, height: 28 },
          header: { top: 28, bottom: 56, height: 28 },
        },
      ],
    ]),
    sites: new Map([
      ['s1', { top: 56, bottom: 84, height: 28 }],
      ['s2', { top: 84, bottom: 112, height: 28 }],
    ]),
    rootZone: { top: 56, bottom: 140, height: 84 },
  };

  // Site dragging over f2 header wins over nearby site rows.
  assert.deepEqual(
    resolveSiteDragOutcome({
      dragId: 's1',
      pointerY: 42,
      containers: cs,
      rects,
      reorderEnabled: true,
      canTargetFolder: () => true,
      canTargetRoot: false,
      pointerAtRootEnd: false,
    }),
    { kind: 'folder', folderId: 'f2' },
  );

  // Same-container site drag stays on s1 until crossing s2's midpoint (98).
  assert.deepEqual(
    resolveSiteDragOutcome({
      dragId: 's1',
      pointerY: 92,
      containers: cs,
      rects,
      reorderEnabled: true,
      canTargetFolder: () => true,
      canTargetRoot: false,
      pointerAtRootEnd: false,
    }),
    { kind: 'site', siteId: 's1', container: ROOT, insertAfter: false },
  );
  assert.deepEqual(
    resolveSiteDragOutcome({
      dragId: 's1',
      pointerY: 100,
      containers: cs,
      rects,
      reorderEnabled: true,
      canTargetFolder: () => true,
      canTargetRoot: false,
      pointerAtRootEnd: false,
    }),
    { kind: 'site', siteId: 's2', container: ROOT, insertAfter: false },
  );

  // Folder dragging over f1's middle nests; crossing f1's top 6px edge swaps.
  assert.deepEqual(
    resolveFolderDragOutcome({
      dragId: 'f2',
      pointerY: 14,
      containers: cs,
      rects,
      reorderEnabled: true,
      canTargetFolder: (id) => id === 'f1',
      canTargetRoot: false,
      pointerAtRootEnd: false,
    }),
    { kind: 'nest', folderId: 'f1' },
  );
  assert.deepEqual(
    resolveFolderDragOutcome({
      dragId: 'f2',
      pointerY: 4,
      containers: cs,
      rects,
      reorderEnabled: true,
      canTargetFolder: (id) => id === 'f1',
      canTargetRoot: false,
      pointerAtRootEnd: false,
    }),
    { kind: 'swap', siblingId: 'f1' },
  );
});
