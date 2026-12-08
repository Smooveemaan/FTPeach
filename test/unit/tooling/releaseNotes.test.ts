import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

function runReleaseNotes(version: string, changelog: string, sha?: string) {
  const directory = mkdtempSync(path.join(tmpdir(), 'release-notes-test-'));
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ version }));
  writeFileSync(path.join(directory, 'CHANGELOG.md'), changelog);
  const script = fileURLToPath(
    new URL('../../../scripts/release/build-release-notes.ts', import.meta.url),
  );
  const env: Record<string, string | undefined> = {
    ...process.env,
    GITHUB_REPOSITORY: 'owner/app',
    GITHUB_OUTPUT: path.join(directory, 'output.txt'),
  };
  if (sha === undefined) delete env.GITHUB_SHA;
  else env.GITHUB_SHA = sha;
  const child = spawnSync(process.execPath, ['--experimental-strip-types', script], {
    cwd: directory,
    encoding: 'utf8',
    env,
  });
  assert.equal(child.status, 0, child.stderr);
  return readFileSync(path.join(directory, 'release/release-notes.md'), 'utf8');
}

test('Windows-only release notes pin images to GITHUB_SHA and include only Windows downloads', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const notes = runReleaseNotes(
    '0.6.1',
    '## [0.6.1]\n\nFixed a problem.\n\n## [0.6.0]\nOld notes.',
    sha,
  );
  assert.ok(notes.includes(`owner/app/${sha}/assets/badges/kofi-button-dark.svg`));
  assert.ok(notes.includes(`owner/app/${sha}/assets/badges/patreon-button-dark.svg`));
  assert.ok(notes.includes(`owner/app/${sha}/assets/platforms/windows-dark.png`));
  assert.ok(
    notes.includes(
      '### Feedback\n\nQuestions, bugs, or ideas: [Discord](https://discord.gg/3AXgJH7naW) · [GitHub Issues](https://github.com/owner/app/issues) · [support@ftpeach.com](mailto:support@ftpeach.com)',
    ),
  );
  assert.ok(
    notes.includes(
      '### Donate\n\nFTPeach is free to use with no paid version.<br>\nIf it saves you time, a donation helps keep it going, or [star the repository](https://github.com/owner/app) to help others find it.',
    ),
  );
  assert.ok(notes.indexOf('### Downloads') < notes.indexOf('### Donate'));
  assert.ok(notes.indexOf('### Donate') < notes.indexOf('### Feedback'));
  assert.ok(!notes.includes('### Top contributors'));
  assert.ok(!notes.includes('### Support'));
  assert.ok(notes.includes('FTPeach_0.6.1_x64-setup.exe'));
  assert.ok(!notes.includes('FTPeach_0.6.1_universal.dmg'));
  assert.ok(!notes.includes('Old notes'));
});

test('multi-platform release notes fall back to the release tag and include platform icons', () => {
  const notes = runReleaseNotes(
    '0.7.1',
    '## [0.7.1]\n\n### Added\n\n- Added something (thanks @alice).\n',
  );
  for (const platform of ['windows', 'macos', 'linux']) {
    assert.ok(notes.includes(`owner/app/v0.7.1/assets/platforms/${platform}-dark.png`));
    assert.ok(notes.includes(`owner/app/v0.7.1/assets/platforms/${platform}-light.png`));
  }
  for (const asset of [
    'FTPeach_0.7.1_x64-setup.exe',
    'FTPeach_0.7.1_x64-portable.zip',
    'FTPeach_0.7.1_universal.dmg',
    'FTPeach_0.7.1_amd64.deb',
    'FTPeach_0.7.1_amd64.AppImage',
  ]) {
    assert.ok(notes.includes(`https://github.com/owner/app/releases/download/v0.7.1/${asset}`));
  }
  assert.ok(notes.includes('Fedora'));
  assert.ok(!notes.includes('### Top contributors'));
  assert.ok(!notes.includes('Recommended'));
  assert.ok(!notes.includes('universal.app.tar.gz'));
});

test('release notes include the pinned top contributors leaderboard from 0.9.0 onward', () => {
  const sha = 'fedcba9876543210fedcba9876543210fedcba98';
  const notes = runReleaseNotes(
    '0.9.0',
    '## [0.9.0]\n\n### Fixed\n\n- Fixed startup flash (thanks @FilipePSSouza).\n',
    sha,
  );
  assert.ok(notes.includes('### Top contributors'));
  assert.ok(notes.indexOf('### Feedback') < notes.indexOf('### Top contributors'));
  assert.ok(notes.includes(`owner/app/${sha}/assets/contributors-dark.svg`));
  assert.ok(notes.includes(`owner/app/${sha}/assets/contributors-light.svg`));
  assert.ok(notes.includes('Profiles: [@FilipePSSouza](https://github.com/FilipePSSouza)'));
});
