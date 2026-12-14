import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeAppTreeHash,
  hashTreeEntries,
  isAppInputPath,
  parseGitLsTree,
  type TreeEntry,
} from '../../../scripts/release/app-inputs-hash.ts';

test('isAppInputPath includes product runtime, config, legal and packaging inputs', () => {
  for (const included of [
    'src/App.tsx',
    'src/i18n/locales/en.json',
    'src-tauri/src/lib.rs',
    'src-tauri/Cargo.toml',
    'src-tauri/tauri.conf.json',
    'src-tauri/installer/hooks.nsh',
    'public/favicon.ico',
    'docs/legal/THIRD_PARTY_NOTICES.txt',
    '.cargo/config.toml',
    'index.html',
    'confirmation.html',
    'package.json',
    'package-lock.json',
    'Cargo.lock',
    'rust-toolchain.toml',
    'vite.config.ts',
    'tsconfig.json',
    'tsconfig.node.json',
    'LICENSE',
    'NOTICE',
    'scripts/cargo.ts',
    'scripts/release/portable.ts',
    'scripts/release/msix.ts',
    'scripts/release/generate-sbom.ts',
    'scripts/release/generate-third-party-notices.ts',
  ]) {
    assert.equal(isAppInputPath(included), true, `Expected included: ${included}`);
  }
});

test('isAppInputPath excludes tests, CI workflows, release notes, post-release scripts, guide and site', () => {
  for (const excluded of [
    'test/unit/tooling/privateCheck.test.ts',
    'test/e2e/release.final.ts',
    'scripts/checks/preflight.ts',
    'scripts/coverage/coverage.ts',
    'scripts/release/acceptance/orchestrator.ts',
    'scripts/release/acceptance/notification-vm.ps1',
    'scripts/release/build-release-notes.ts',
    'scripts/release/check-published.ts',
    'scripts/release/published-update.ts',
    'scripts/release/published-update-unix.ts',
    'scripts/release/private-check.ts',
    'CHANGELOG.md',
    'README.md',
    'assets/images/hero.png',
    '.github/workflows/checks.yml',
    '.github/workflows/installer.yml',
    '.github/workflows/release-published.yml',
    '.github/workflows/release.yml',
    'docs/guide/getting-started.md',
    'docs/release-trust.md',
    'site/index.html',
  ]) {
    assert.equal(isAppInputPath(excluded), false, `Expected excluded: ${excluded}`);
  }
});

test('hashTreeEntries is deterministic, ignores excluded files and changes on included edits', () => {
  const base: TreeEntry[] = [
    { mode: '100644', hash: 'a'.repeat(40), path: 'src/App.tsx' },
    { mode: '100644', hash: 'b'.repeat(40), path: 'package.json' },
    { mode: '100644', hash: 'c'.repeat(40), path: 'CHANGELOG.md' },
  ];
  const h1 = hashTreeEntries(base);
  assert.match(h1, /^[0-9a-f]{64}$/);
  // Reordering and changing excluded files must keep the exact same hash.
  const h2 = hashTreeEntries([
    { mode: '100644', hash: 'd'.repeat(40), path: 'CHANGELOG.md' },
    { mode: '100644', hash: 'e'.repeat(40), path: '.github/workflows/checks.yml' },
    { mode: '100644', hash: 'b'.repeat(40), path: 'package.json' },
    { mode: '100644', hash: 'a'.repeat(40), path: 'src/App.tsx' },
  ]);
  assert.equal(h2, h1);
  // Changing an included file's blob hash or file mode must change the hash.
  assert.notEqual(
    hashTreeEntries([
      { mode: '100644', hash: 'f'.repeat(40), path: 'src/App.tsx' },
      { mode: '100644', hash: 'b'.repeat(40), path: 'package.json' },
    ]),
    h1,
  );
  assert.notEqual(
    hashTreeEntries([
      { mode: '100755', hash: 'a'.repeat(40), path: 'src/App.tsx' },
      { mode: '100644', hash: 'b'.repeat(40), path: 'package.json' },
    ]),
    h1,
  );
});

test('parseGitLsTree parses null-delimited entries and computeAppTreeHash hashes HEAD', () => {
  const parsed = parseGitLsTree(
    `100644 blob ${'1'.repeat(40)}\tsrc/main.tsx\u0000160000 commit ${'2'.repeat(40)}\tsub\u0000100755 blob ${'3'.repeat(40)}\tscripts/cargo.ts\u0000`,
  );
  assert.deepEqual(parsed, [
    { mode: '100644', hash: '1'.repeat(40), path: 'src/main.tsx' },
    { mode: '100755', hash: '3'.repeat(40), path: 'scripts/cargo.ts' },
  ]);
  const headHash = computeAppTreeHash();
  assert.match(headHash, /^[0-9a-f]{64}$/);
  assert.equal(computeAppTreeHash({ ref: 'HEAD' }), headHash);
});
