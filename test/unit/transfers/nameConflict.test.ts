import assert from 'node:assert/strict';
import test from 'node:test';
import {
  availableCopyName,
  availableCopyNameFromKeys,
  compareConflictFiles,
  evaluateOverwritePolicy,
  namesMatchForTransfer,
  transferNameKey,
} from '../../../src/features/transfers/nameConflict.ts';

const entries = (...names: string[]) => names.map((name) => ({ name }));

test('copy names preserve extensions and advance an existing copy marker', () => {
  assert.equal(availableCopyName('file.txt', [], 'local'), 'file (copy).txt');
  assert.equal(availableCopyName('file.tar.gz', [], 'local'), 'file.tar (copy).gz');
  assert.equal(availableCopyName('README', [], 'local'), 'README (copy)');
  assert.equal(availableCopyName('.env', [], 'local'), '.env (copy)');
  assert.equal(availableCopyName('file (copy).txt', [], 'local'), 'file (copy 2).txt');
  assert.equal(availableCopyName('file (copy 2).txt', [], 'local'), 'file (copy 3).txt');
});

test('folder copy names keep dots in the folder name and advance an existing copy marker', () => {
  assert.equal(availableCopyName('v1.2', [], 'remote', 'windows', true), 'v1.2 (copy)');
  assert.equal(
    availableCopyName('v1.2', entries('v1.2 (copy)'), 'remote', 'windows', true),
    'v1.2 (copy 2)',
  );
  assert.equal(availableCopyName('v1.2 (copy)', [], 'local', 'windows', true), 'v1.2 (copy 2)');
  assert.equal(availableCopyName('.config', [], 'local', 'windows', true), '.config (copy)');
});

test('copy names skip occupied candidates and reserve names already chosen in the batch', () => {
  const occupied = entries('FILE (COPY).txt', 'file (copy 2).txt');
  assert.equal(availableCopyName('file.txt', occupied, 'local'), 'file (copy 3).txt');
  assert.equal(availableCopyName('file.txt', occupied, 'remote'), 'file (copy).txt');
  occupied.push({ name: availableCopyName('file.txt', occupied, 'local') });
  assert.equal(availableCopyName('file.txt', occupied, 'local'), 'file (copy 4).txt');
});

test('macOS local name matching treats NFC and NFD forms as equivalent while remote stays exact', () => {
  const nfc = 'caf\u00e9.txt';
  const nfd = 'cafe\u0301.txt';
  assert.notEqual(nfc, nfd);
  assert.equal(namesMatchForTransfer('local', nfc, nfd, 'macos'), true);
  assert.equal(namesMatchForTransfer('remote', nfc, nfd, 'macos'), false);
  const occupied = entries('caf\u00e9 (copy).txt');
  assert.equal(availableCopyName(nfd, occupied, 'local', 'macos'), 'cafe\u0301 (copy 2).txt');
});

test('availableCopyNameFromKeys reserves generated copy names in O(1) per probe across 10k entries', () => {
  const occupiedKeys = new Set<string>();
  for (let i = 0; i < 10_000; i++) {
    occupiedKeys.add(transferNameKey('local', `doc-${i}.txt`, 'windows'));
  }
  const first = availableCopyNameFromKeys('doc-0.txt', occupiedKeys, 'local', 'windows');
  assert.equal(first, 'doc-0 (copy).txt');
  occupiedKeys.add(transferNameKey('local', first, 'windows'));
  const second = availableCopyNameFromKeys('DOC-0.TXT', occupiedKeys, 'local', 'windows');
  assert.equal(second, 'DOC-0 (copy 2).TXT');
});

test('evaluateOverwritePolicy enforces exact precision and the 1-second boundary for overwriteIfNewer', () => {
  const base = Date.parse('2026-06-01T12:00:00Z');
  const exact = (offsetSec: number, size = 100) => ({
    size,
    modifiedAt: new Date(base + offsetSec * 1000).toISOString(),
    modifiedAtPrecision: 'exact' as const,
  });

  // Strictly newer (> 1s) overwrites; strictly older (< -1s) skips.
  assert.deepEqual(evaluateOverwritePolicy('overwriteIfNewer', exact(2), exact(0)), {
    decision: 'overwrite',
  });
  assert.deepEqual(evaluateOverwritePolicy('overwriteIfNewer', exact(-2), exact(0)), {
    decision: 'skip',
  });

  // Within the 1-second boundary (+1s, 0s, -1s): fail closed by asking.
  for (const delta of [1, 0, -1]) {
    assert.deepEqual(evaluateOverwritePolicy('overwriteIfNewer', exact(delta), exact(0)), {
      decision: 'ask',
      uncertainTimestamp: true,
    });
  }

  // Coarse FTP LIST date or missing mtime on either side never overwrites silently.
  assert.deepEqual(
    evaluateOverwritePolicy(
      'overwriteIfNewer',
      { size: 100, modifiedAt: '2026-06-02T12:00:00Z', modifiedAtPrecision: 'coarse' },
      exact(0),
    ),
    { decision: 'ask', uncertainTimestamp: true },
  );
  assert.deepEqual(
    evaluateOverwritePolicy('overwriteIfNewer', exact(3600), {
      size: 100,
      modifiedAt: '2026-06-01T12:00:00Z',
      modifiedAtPrecision: 'coarse',
    }),
    { decision: 'ask', uncertainTimestamp: true },
  );
  assert.deepEqual(
    evaluateOverwritePolicy('overwriteIfNewer', exact(3600), { size: 100, modifiedAt: null }),
    { decision: 'ask', uncertainTimestamp: true },
  );
});

test('evaluateOverwritePolicy handles overwriteIfNewerOrDifferentSize across sizes, precision and boundaries', () => {
  const base = Date.parse('2026-06-01T12:00:00Z');
  const exact = (offsetSec: number, size: number) => ({
    size,
    modifiedAt: new Date(base + offsetSec * 1000).toISOString(),
    modifiedAtPrecision: 'exact' as const,
  });

  // Different known sizes overwrite even when timestamps are coarse or older.
  assert.deepEqual(
    evaluateOverwritePolicy(
      'overwriteIfNewerOrDifferentSize',
      { size: 250, modifiedAt: null },
      { size: 100, modifiedAt: null },
    ),
    { decision: 'overwrite' },
  );
  assert.deepEqual(
    evaluateOverwritePolicy('overwriteIfNewerOrDifferentSize', exact(-60, 50), exact(0, 100)),
    { decision: 'overwrite' },
  );

  // Equal sizes fall back to strict overwriteIfNewer semantics (including fail-closed on 1s/coarse).
  assert.deepEqual(
    evaluateOverwritePolicy('overwriteIfNewerOrDifferentSize', exact(5, 100), exact(0, 100)),
    { decision: 'overwrite' },
  );
  assert.deepEqual(
    evaluateOverwritePolicy('overwriteIfNewerOrDifferentSize', exact(-5, 100), exact(0, 100)),
    { decision: 'skip' },
  );
  assert.deepEqual(
    evaluateOverwritePolicy('overwriteIfNewerOrDifferentSize', exact(1, 100), exact(0, 100)),
    { decision: 'ask', uncertainTimestamp: true },
  );
  assert.deepEqual(
    compareConflictFiles(
      { size: 2048, modifiedAt: '2026-06-01T12:00:10Z', modifiedAtPrecision: 'exact' },
      { size: 1024, modifiedAt: '2026-06-01T12:00:00Z', modifiedAtPrecision: 'exact' },
    ),
    { timeRelation: 'sourceNewer', sizeRelation: 'sourceLarger' },
  );
});
