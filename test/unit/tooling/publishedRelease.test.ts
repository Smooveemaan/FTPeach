import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { sha256 } from '../../../scripts/release/candidate.ts';
import {
  resolvePublishedTarget,
  validatePublicFeed,
  verifyUpdaterSignature,
} from '../../../scripts/release/check-published.ts';

test('public feed must offer the accepted platform files and signatures for 0.6.x and 0.7.0+', () => {
  const files = {
    'FTPeach_0.6.1_x64-setup.exe.sig': sha256('installed\n'),
    'FTPeach_0.6.1_x64-portable.zip.sig': sha256('portable\r\n'),
  };
  const candidate = { readiness: { version: '0.6.1' }, files };
  const assets = [
    { name: 'FTPeach_0.6.1_x64-setup.exe', url: 'https://api.github.com/installed' },
    { name: 'FTPeach_0.6.1_x64-portable.zip', url: 'https://api.github.com/portable' },
  ];
  const feed = {
    version: '0.6.1',
    platforms: {
      'windows-x86_64': { url: assets[0]!.url, signature: 'installed' },
      'windows-x86_64-portable': { url: assets[1]!.url, signature: 'portable' },
    },
  };
  validatePublicFeed(feed, candidate, assets);
  for (const bad of [
    { ...feed, version: '0.6.0' },
    {
      ...feed,
      platforms: {
        ...feed.platforms,
        'windows-x86_64': { url: 'https://attacker.example/setup', signature: 'installed' },
      },
    },
    {
      ...feed,
      platforms: {
        ...feed.platforms,
        'windows-x86_64-portable': { url: assets[1]!.url, signature: 'tampered' },
      },
    },
    { ...feed, platforms: { 'windows-x86_64': feed.platforms['windows-x86_64'] } },
  ])
    assert.throws(() => validatePublicFeed(bad, candidate, assets));

  const multiFiles = {
    'FTPeach_0.7.0_x64-setup.exe.sig': sha256('win\n'),
    'FTPeach_0.7.0_x64-portable.zip.sig': sha256('port\n'),
    'FTPeach_0.7.0_universal.app.tar.gz.sig': sha256('mac\n'),
    'FTPeach_0.7.0_amd64.AppImage.sig': sha256('appimage\n'),
    'FTPeach_0.7.0_amd64.deb.sig': sha256('deb\n'),
  };
  const multiAssets = [
    {
      name: 'FTPeach_0.7.0_x64-setup.exe',
      url: 'https://api.github.com/win',
      browser_download_url:
        'https://github.com/owner/app/releases/download/v0.7.0/FTPeach_0.7.0_x64-setup.exe',
    },
    {
      name: 'FTPeach_0.7.0_x64-portable.zip',
      url: 'https://api.github.com/port',
      browser_download_url:
        'https://github.com/owner/app/releases/download/v0.7.0/FTPeach_0.7.0_x64-portable.zip',
    },
    {
      name: 'FTPeach_0.7.0_universal.app.tar.gz',
      url: 'https://api.github.com/mac',
      browser_download_url:
        'https://github.com/owner/app/releases/download/v0.7.0/FTPeach_0.7.0_universal.app.tar.gz',
    },
    {
      name: 'FTPeach_0.7.0_amd64.AppImage',
      url: 'https://api.github.com/appimage',
      browser_download_url:
        'https://github.com/owner/app/releases/download/v0.7.0/FTPeach_0.7.0_amd64.AppImage',
    },
    {
      name: 'FTPeach_0.7.0_amd64.deb',
      url: 'https://api.github.com/deb',
      browser_download_url:
        'https://github.com/owner/app/releases/download/v0.7.0/FTPeach_0.7.0_amd64.deb',
    },
  ];
  const multiFeed = {
    version: '0.7.0',
    platforms: {
      'windows-x86_64': { url: multiAssets[0]!.browser_download_url, signature: 'win' },
      'windows-x86_64-portable': { url: multiAssets[1]!.browser_download_url, signature: 'port' },
      'darwin-aarch64': { url: multiAssets[2]!.browser_download_url, signature: 'mac' },
      'darwin-x86_64': { url: multiAssets[2]!.browser_download_url, signature: 'mac' },
      'linux-x86_64': { url: multiAssets[3]!.browser_download_url, signature: 'appimage' },
      'linux-x86_64-deb': { url: multiAssets[4]!.browser_download_url, signature: 'deb' },
    },
  };
  validatePublicFeed(
    multiFeed,
    { readiness: { version: '0.7.0' }, files: multiFiles },
    multiAssets,
  );
});

test('resolvePublishedTarget keeps release: published strict and gates workflow_dispatch dry-run', () => {
  assert.deepEqual(
    resolvePublishedTarget(
      { action: 'published', release: { id: 42, draft: false } },
      { GITHUB_EVENT_NAME: 'release' },
    ),
    { dryRun: false, route: 'releases/42' },
  );
  assert.throws(() =>
    resolvePublishedTarget(
      { action: 'published', release: { id: 42, draft: true } },
      { GITHUB_EVENT_NAME: 'release' },
    ),
  );
  assert.throws(() =>
    resolvePublishedTarget(
      { action: 'created', release: { id: 42, draft: false } },
      { GITHUB_EVENT_NAME: 'release' },
    ),
  );
  assert.deepEqual(
    resolvePublishedTarget({}, { GITHUB_EVENT_NAME: 'workflow_dispatch', FTPEACH_DRY_RUN: 'true' }),
    { dryRun: true, route: 'releases/latest' },
  );
  assert.deepEqual(
    resolvePublishedTarget(
      {},
      {
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        FTPEACH_DRY_RUN: 'true',
        FTPEACH_RELEASE_TAG: 'v0.7.0',
      },
    ),
    { dryRun: true, route: 'releases/tags/v0.7.0' },
  );
  assert.throws(
    () =>
      resolvePublishedTarget(
        {},
        { GITHUB_EVENT_NAME: 'workflow_dispatch', FTPEACH_DRY_RUN: 'false' },
      ),
    /requires dry-run=true/,
  );
  assert.throws(
    () =>
      resolvePublishedTarget(
        {},
        {
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          FTPEACH_DRY_RUN: 'true',
          FTPEACH_RELEASE_TAG: '../bad',
        },
      ),
    /Invalid release-tag/,
  );
});

test('node:crypto minisign verifier accepts valid prehashed signatures and rejects legacy, tampered payloads or comments', () => {
  const pubKey = readFileSync('test/fixtures/updater/spike.key.pub', 'utf8');
  const signature = readFileSync('test/fixtures/updater/dummy-update.bin.sig', 'utf8');
  const payload = readFileSync('test/fixtures/updater/dummy-update.bin');
  verifyUpdaterSignature(pubKey, payload, signature);
  assert.throws(
    () => verifyUpdaterSignature(pubKey, Buffer.concat([payload, Buffer.from('x')]), signature),
    /Updater signature verification failed/,
  );
  const sigLines = Buffer.from(signature.trim(), 'base64').toString('utf8').trim().split(/\r?\n/);
  const legacySigBin = Buffer.from(sigLines[1]!, 'base64');
  legacySigBin.write('Ed', 0, 'ascii');
  const legacySig = Buffer.from(
    [sigLines[0], legacySigBin.toString('base64'), sigLines[2], sigLines[3]].join('\n'),
    'utf8',
  ).toString('base64');
  assert.throws(
    () => verifyUpdaterSignature(pubKey, payload, legacySig),
    /Unsupported minisign signature algorithm: Ed/,
  );
  const tamperedComment = Buffer.from(
    Buffer.from(signature.trim(), 'base64')
      .toString('utf8')
      .replace('file:dummy-update.bin', 'file:evil.bin'),
    'utf8',
  ).toString('base64');
  assert.throws(
    () => verifyUpdaterSignature(pubKey, payload, tamperedComment),
    /Updater trusted comment signature verification failed/,
  );
});
