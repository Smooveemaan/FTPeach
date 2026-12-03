import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import {
  buildChangelog,
  parseChangelog,
  renderChangelog,
} from '../../../scripts/site/changelog.ts';

test('parseChangelog skips Unreleased and preserves released versions, dates and categories', () => {
  const markdown = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '### Added',
    '',
    '- Secret upcoming feature that must never appear on the site.',
    '',
    '## [1.2.0] - 2026-12-01',
    '',
    '### Added',
    '',
    '- Press `Escape` to close menus and keep `FTPeach.exe` portable.',
    '',
    '### Security',
    '',
    '- Hardened TLS checks.',
    '',
    '## [1.1.0] - 2026-11-10',
    '',
    '### Fixed',
    '',
    '- Fixed reconnect timing.',
    '',
    '[1.2.0]: https://github.com/Smooveemaan/ftpeach/releases/tag/v1.2.0',
  ].join('\n');

  const releases = parseChangelog(markdown);
  assert.deepEqual(
    releases.map((release) => ({
      version: release.version,
      date: release.date,
      groups: release.groups.map((group) => group.kind),
    })),
    [
      { version: '1.2.0', date: '2026-12-01', groups: ['Added', 'Security'] },
      { version: '1.1.0', date: '2026-11-10', groups: ['Fixed'] },
    ],
  );

  const rendered = renderChangelog(markdown);
  assert.equal(rendered.latestVersion, '1.2.0');
  assert.doesNotMatch(rendered.content, /Unreleased|Secret upcoming feature/i);
  assert.equal(
    rendered.meta,
    '2 releases · <a href="https://github.com/Smooveemaan/ftpeach/releases">GitHub Releases</a>',
  );

  const doc = new JSDOM(rendered.content).window.document;
  assert.equal(doc.querySelectorAll('.release').length, 2);
  assert.equal(doc.querySelectorAll('.release-badge').length, 1);
  assert.equal(doc.querySelector('#v1\\.2\\.0 .release-badge')?.textContent, 'Latest');
  assert.equal(doc.querySelector('#v1\\.2\\.0 time')?.getAttribute('datetime'), '2026-12-01');
  assert.equal(doc.querySelector('#v1\\.2\\.0 time')?.textContent, '1 December 2026');
  assert.equal(
    doc.querySelector('#v1\\.2\\.0 .release-link')?.getAttribute('href'),
    'https://github.com/Smooveemaan/ftpeach/releases/tag/v1.2.0',
  );
  assert.equal(doc.querySelector('#v1\\.2\\.0 kbd')?.textContent, 'Escape');
  assert.equal(doc.querySelector('#v1\\.2\\.0 code')?.textContent, 'FTPeach.exe');
});

test('invalid changelog sources fail the build instead of publishing broken or unsafe HTML', () => {
  for (const markdown of [
    '# Changelog\n\n## [Unreleased]\n\n### Added\n\n- Only unreleased.',
    '# Changelog\n\n## [1.0.0]\n\n### Added\n\n- Missing date.',
    '# Changelog\n\n## [1.0.0] - 2026-02-30\n\n### Added\n\n- Invalid calendar date.',
    '# Changelog\n\n## [1.0.0] - 2026-10-01\n\n### Misc\n\n- Unknown category.',
    '# Changelog\n\n## [1.0.0] - 2026-10-01\n\n### Added\n\n- <script>alert(1)</script>',
    '# Changelog\n\n## [1.0.0] - 2026-10-01\n\n### Added\n\n- [bad](javascript:alert(1))',
  ]) {
    assert.throws(() => renderChangelog(markdown));
  }
});

test('buildChangelog generates dist-site/changelog.html from repository CHANGELOG.md', async () => {
  const root = path.resolve(import.meta.dirname, '../../..');
  const out = await mkdtemp(path.join(os.tmpdir(), 'ftpeach-changelog-'));
  try {
    await buildChangelog(root, out);
    const html = await readFile(path.join(out, 'changelog.html'), 'utf8');
    assert.doesNotMatch(html, /\{\{(?:CONTENT|META)\}\}/);
    const doc = new JSDOM(html).window.document;
    assert.equal(doc.querySelectorAll('h1').length, 1);
    assert.equal(doc.querySelector('h1')?.textContent, 'Changelog');
    assert.equal(doc.querySelector('.changelog-sidebar'), null);
    assert.equal(
      doc.querySelector('link[rel="canonical"]')?.getAttribute('href'),
      'https://ftpeach.com/changelog.html',
    );
    assert.equal(
      doc.querySelector('.site-header .nav a[aria-current="page"]')?.getAttribute('href'),
      'changelog.html',
    );
    assert.equal(
      doc.querySelector('.site-header .header-dl')?.getAttribute('href'),
      'index.html#download',
    );
    assert.doesNotMatch(doc.body.textContent ?? '', /\bUnreleased\b/i);
    const releases = [...doc.querySelectorAll('.release')];
    assert.ok(releases.length > 0);
    for (const section of releases) {
      assert.equal(section.querySelector('h2 a')?.getAttribute('href'), `#${section.id}`);
    }
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});
