import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export interface TreeEntry {
  mode: string;
  hash: string;
  path: string;
}

const INCLUDED_PREFIXES = ['src/', 'src-tauri/', 'public/', 'docs/legal/', '.cargo/'] as const;

const INCLUDED_FILES = new Set([
  'index.html',
  'confirmation.html',
  'package.json',
  'package-lock.json',
  'Cargo.lock',
  'rust-toolchain.toml',
  'vite.config.ts',
  'LICENSE',
  'NOTICE',
  'scripts/cargo.ts',
  'scripts/release/portable.ts',
  'scripts/release/msix.ts',
  'scripts/release/generate-sbom.ts',
  'scripts/release/generate-third-party-notices.ts',
]);

/**
 * Return true when a repository path can affect compiled application binaries,
 * bundled assets, or packaged installers/archives.
 */
export function isAppInputPath(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized) return false;
  if (INCLUDED_FILES.has(normalized)) return true;
  if (/^tsconfig[^/]*\.json$/.test(normalized)) return true;
  return INCLUDED_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function parseGitLsTree(raw: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const record of raw.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    assert.ok(tab > 0, `Malformed git ls-tree entry: ${record}`);
    const header = record.slice(0, tab).split(' ');
    assert.equal(header.length, 3, `Malformed git ls-tree header: ${record.slice(0, tab)}`);
    const [mode, type, hash] = header as [string, string, string];
    if (type !== 'blob') continue;
    entries.push({ mode, hash, path: record.slice(tab + 1) });
  }
  return entries;
}

export function hashTreeEntries(entries: readonly TreeEntry[]): string {
  const included = entries
    .filter((entry) => isAppInputPath(entry.path))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  assert.ok(included.length > 0, 'No application input files matched for appTreeHash');
  const hash = createHash('sha256');
  hash.update('ftpeach-app-inputs-v1\n');
  for (const entry of included) {
    hash.update(`${entry.mode} ${entry.hash} ${entry.path}\n`);
  }
  return hash.digest('hex');
}

export function computeAppTreeHash(
  options: { ref?: string; cwd?: string | undefined } = {},
): string {
  const ref = options.ref ?? 'HEAD';
  const raw = execFileSync('git', ['ls-tree', '-r', '-z', ref], {
    cwd: options.cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return hashTreeEntries(parseGitLsTree(raw));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let ref = 'HEAD';
  let cwd: string | undefined;
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === '--ref') {
      ref = process.argv[++i] ?? '';
      assert.ok(ref, '--ref requires a value');
    } else if (arg === '--cwd') {
      cwd = process.argv[++i];
      assert.ok(cwd, '--cwd requires a value');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  process.stdout.write(`${computeAppTreeHash(cwd ? { ref, cwd } : { ref })}\n`);
}
