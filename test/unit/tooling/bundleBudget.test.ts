import assert from 'node:assert/strict';
import test from 'node:test';
import { startupGraphs } from '../../../scripts/checks/check-bundle-budget.ts';
import type { ViteManifest } from '../../../scripts/checks/check-bundle-budget.ts';

const manifest = (): ViteManifest => ({
  'index.html': {
    file: 'main.js',
    isEntry: true,
    imports: ['_react.js', '_client.js', '_shared.js'],
    css: ['index.css'],
    dynamicImports: ['src/features/settings/SettingsDialog.tsx'],
  },
  'confirmation.html': {
    file: 'confirmation.js',
    isEntry: true,
    imports: ['_react.js', '_client.js'],
    css: ['index.css', 'SecurityConfirmation.css'],
  },
  '_react.js': { file: 'react.js' },
  '_client.js': { file: 'client.js', imports: ['_react.js'] },
  '_shared.js': { file: 'shared.js' },
  'src/features/settings/SettingsDialog.tsx': { file: 'Settings.js', imports: ['_shared.js'] },
});

test('each window counts its entry and static import graph once', () => {
  const graphs = startupGraphs(manifest());
  assert.deepEqual([...graphs.main!].sort(), [
    'client.js',
    'index.css',
    'main.js',
    'react.js',
    'shared.js',
  ]);
  assert.deepEqual([...graphs.securityConfirmation!].sort(), [
    'SecurityConfirmation.css',
    'client.js',
    'confirmation.js',
    'index.css',
    'react.js',
  ]);
  // A screen opened later is deferred, even though it shares a chunk.
  assert.ok(![...graphs.main!].includes('Settings.js'));
});

test('a chunk an entry pulls in statically joins the startup graph', () => {
  const grown = manifest();
  grown['index.html']!.imports!.push('_big.js');
  grown['_big.js'] = { file: 'big.js' };
  assert.ok(startupGraphs(grown).main!.has('big.js'));
});

test('an unexpected or missing HTML entry stops the check', () => {
  const extra = manifest();
  extra['other.html'] = { file: 'other.js', isEntry: true };
  assert.throws(() => startupGraphs(extra), /Unexpected manifest entry other\.html/);

  const missing = manifest();
  delete missing['confirmation.html'];
  assert.throws(() => startupGraphs(missing), /Expected manifest entry confirmation\.html/);
});
