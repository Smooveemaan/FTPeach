import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { clean, cleanTargets, formatBytes } from '../../../scripts/clean.ts';

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'ftpeach-clean-'));
  for (const dir of [
    'src-tauri/target/debug',
    '.tools/release-acceptance/portable',
    'release-candidate',
    '.tmp',
    'dist',
    'coverage/rust',
    '.local',
    'node_modules',
  ]) {
    mkdirSync(path.join(root, dir), { recursive: true });
  }
  writeFileSync(path.join(root, 'dist', 'app.js'), 'x'.repeat(2048));
  writeFileSync(path.join(root, '.tmp', 'tsconfig.tsbuildinfo'), 'cache');
  writeFileSync(path.join(root, 'release-candidate', 'candidate.json'), '{}');
  return root;
}

test('clean removes output, prunes empty wrappers, and keeps .local and node_modules', () => {
  const root = workspace();
  try {
    const freed = clean(cleanTargets(root, path.join(root, 'local-app-data')), {
      artifactsOnly: false,
      dryRun: false,
    });
    assert.ok(freed >= 2048);
    assert.equal(existsSync(path.join(root, 'src-tauri/target')), false);
    assert.equal(existsSync(path.join(root, '.tools')), false);
    assert.equal(existsSync(path.join(root, '.tmp')), false);
    assert.equal(existsSync(path.join(root, 'release-candidate')), false);
    assert.equal(existsSync(path.join(root, 'dist')), false);
    assert.equal(existsSync(path.join(root, 'coverage')), false);
    assert.equal(existsSync(path.join(root, '.local')), true);
    assert.equal(existsSync(path.join(root, 'node_modules')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('clean keeps .tools when it contains non-cleanup files', () => {
  const root = workspace();
  try {
    writeFileSync(path.join(root, '.tools', 'custom-sdk.txt'), 'keep');
    clean(cleanTargets(root, path.join(root, 'local-app-data')), {
      artifactsOnly: false,
      dryRun: false,
    });
    assert.equal(existsSync(path.join(root, '.tools/release-acceptance')), false);
    assert.equal(existsSync(path.join(root, '.tools/custom-sdk.txt')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--artifacts-only keeps the Cargo caches and --dry-run removes nothing', () => {
  const root = workspace();
  try {
    const preview = clean(cleanTargets(root, path.join(root, 'local-app-data')), {
      artifactsOnly: false,
      dryRun: true,
    });
    assert.ok(preview >= 2048);
    assert.equal(existsSync(path.join(root, 'dist')), true);
    clean(cleanTargets(root, path.join(root, 'local-app-data')), {
      artifactsOnly: true,
      dryRun: false,
    });
    assert.equal(existsSync(path.join(root, 'src-tauri/target/debug')), true);
    assert.equal(existsSync(path.join(root, 'dist')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('contentsOnly clears directory entries while keeping the directory itself', () => {
  const root = workspace();
  try {
    const dir = path.join(root, 'scratch');
    mkdirSync(path.join(dir, 'nested'), { recursive: true });
    writeFileSync(path.join(dir, 'nested', 'log.txt'), 'hello');
    const freed = clean([{ label: 'scratch', path: dir, contentsOnly: true }], {
      artifactsOnly: false,
      dryRun: false,
    });
    assert.equal(freed, 5);
    assert.equal(existsSync(dir), true);
    assert.equal(existsSync(path.join(dir, 'nested')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('clean refuses a target that is a link', () => {
  const root = workspace();
  const outside = mkdtempSync(path.join(tmpdir(), 'ftpeach-clean-outside-'));
  try {
    rmSync(path.join(root, 'dist'), { recursive: true });
    symlinkSync(outside, path.join(root, 'dist'), 'junction');
    assert.throws(
      () =>
        clean(cleanTargets(root, path.join(root, 'local-app-data')), {
          artifactsOnly: true,
          dryRun: false,
        }),
      /symbolic link or junction/,
    );
    assert.equal(existsSync(outside), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('formatBytes formats byte sizes cleanly', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(2048), '2.00 KB');
  assert.equal(formatBytes(15 * 1024 * 1024), '15.0 MB');
});
