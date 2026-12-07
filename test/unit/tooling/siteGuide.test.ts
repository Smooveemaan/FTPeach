import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { Marked } from 'marked';
import { getHeadingList, gfmHeadingId } from 'marked-gfm-heading-id';
import { buildGuide, GUIDE_PAGES, renderGuide } from '../../../scripts/site/guide.ts';

test('Markdown keeps tables, code and unique GitHub headings, rewrites links and hides verification comments', () => {
  const rendered = renderGuide(
    '# Guide\n\n## Pause & resume\n\n## Pause & resume\n\n[Passwords](passwords.md#unlocking-with-windows-hello) and [limits](../protocol-support.md#limitations).\n\n| Item | Value |\n| --- | --- |\n| Pause | `yes` |\n\n<!-- verified-by: pr secret.test.ts::test -->',
    'transfers',
  );
  assert.equal(rendered.title, 'Guide');
  const document = new JSDOM(rendered.content).window.document;
  assert.deepEqual(
    [...document.querySelectorAll('h2')].map((heading) => heading.id),
    ['pause--resume', 'pause--resume-1'],
  );
  assert.equal(
    document.querySelector('a')?.getAttribute('href'),
    'passwords.html#unlocking-with-windows-hello',
  );
  assert.equal(
    document.querySelectorAll('a')[1]?.getAttribute('href'),
    'https://github.com/Smooveemaan/ftpeach/blob/master/docs/protocol-support.md#limitations',
  );
  assert.equal(document.querySelector('table code')?.textContent, 'yes');
  assert.doesNotMatch(rendered.content, /verified-by|secret\.test/);
  assert.match(rendered.toc, /href="#pause--resume-1"/);
  assert.match(
    renderGuide('# Guide\n\n## Pause & resume', 'transfers').content,
    /id="pause--resume"/,
  );
  const illustrated = new JSDOM(
    renderGuide(
      '# Guide\n\n[![Connection form](../../site/images/guide/connection.png)](../../site/images/guide/connection.png)',
      'index',
    ).content,
  ).window.document;
  assert.equal(
    illustrated.querySelector('img')?.getAttribute('src'),
    '../images/guide/connection.png',
  );
  assert.equal(
    illustrated.querySelector('a')?.getAttribute('href'),
    '../images/guide/connection.png',
  );
});

test('cross-platform shortcut pairs, standalone keys and shortcut tables are annotated while regular code stays intact', () => {
  const markdown = [
    '# Guide',
    '',
    'Press `Ctrl+T` / `⌘T`, `F2` / `Return`, or `⌘W` on macOS. Install `.deb` or check `FileManager1`.',
    '',
    '```text',
    '`Ctrl+T` / `⌘T` and `⌘W`',
    '```',
    '',
    '| Action | Windows / Linux | macOS |',
    '| --- | --- | --- |',
    '| Search | `Ctrl+F` / `Ctrl+Shift+F` | `⌘F` / `⇧⌘F` |',
    '',
    '| Item | Value |',
    '| --- | --- |',
    '| Mode | `Passive` |',
  ].join('\n');
  const document = new JSDOM(renderGuide(markdown, 'interface').content).window.document;
  assert.deepEqual(
    [...document.querySelectorAll('.shortcut')].map((node) => ({
      pc: node.querySelector('.shortcut-pc')?.textContent,
      mac: node.querySelector('.shortcut-mac')?.textContent,
    })),
    [
      { pc: 'Ctrl+T', mac: '⌘T' },
      { pc: 'F2', mac: 'Return' },
    ],
  );
  assert.deepEqual(
    [...document.querySelectorAll('p kbd')].map((node) => node.textContent),
    ['Ctrl+T', '⌘T', 'F2', 'Return', '⌘W'],
  );
  assert.deepEqual(
    [...document.querySelectorAll('p code')].map((node) => node.textContent),
    ['.deb', 'FileManager1'],
  );
  assert.equal(document.querySelectorAll('table.shortcut-table').length, 1);
  assert.equal(document.querySelectorAll('table').length, 2);
  // Same-platform pairs inside the shortcuts table become individual <kbd> keys without .shortcut pairing.
  assert.equal(document.querySelectorAll('.shortcut-table .shortcut').length, 0);
  assert.deepEqual(
    [...document.querySelectorAll('.shortcut-table kbd')].map((node) => node.textContent),
    ['Ctrl+F', 'Ctrl+Shift+F', '⌘F', '⇧⌘F'],
  );
  assert.equal(document.querySelector('pre')?.textContent?.trim(), '`Ctrl+T` / `⌘T` and `⌘W`');
});

test('technical links follow the built revision while policies and changelog stay current', () => {
  const revision = '1234567890abcdef1234567890abcdef12345678';
  const document = new JSDOM(
    renderGuide(
      '# Guide\n\n[Safety](../transfer-safety.md#guarantee-matrix) [Changelog](../../CHANGELOG.md) [Security](../../.github/SECURITY.md) [Next](transfers.md) [External](https://example.com/)',
      'index',
      revision,
    ).content,
  ).window.document;
  assert.deepEqual(
    [...document.querySelectorAll('a')].map((a) => a.href),
    [
      `https://github.com/Smooveemaan/ftpeach/blob/${revision}/docs/transfer-safety.md#guarantee-matrix`,
      'https://github.com/Smooveemaan/ftpeach/blob/master/CHANGELOG.md',
      'https://github.com/Smooveemaan/ftpeach/blob/master/.github/SECURITY.md',
      'transfers.html',
      'https://example.com/',
    ],
  );
});

test('invalid guide sources fail the build instead of publishing unsafe or broken content', () => {
  for (const markdown of [
    'No title',
    '# One\n\n# Two',
    '# Guide\n\n<script>alert(1)</script>',
    '# Guide\n\n[bad](javascript:alert)',
    '# Guide\n\n[missing](missing.md)',
    '# Guide\n\n[outside](../../../outside.md)',
  ]) {
    assert.throws(() => renderGuide(markdown, 'index'));
  }
});

test('guide alerts keep their label, paragraphs and safe Markdown links', () => {
  const document = new JSDOM(
    renderGuide(
      '# Guide\n\n> [!WARNING]\n> Keep **a backup**.\n>\n> [Help](passwords.md).\n\n> [!NOTE]\n>\n> Read this first.\n\n> An ordinary quotation.',
      'index',
    ).content,
  ).window.document;
  assert.equal(document.querySelector('.guide-warning')?.getAttribute('aria-label'), 'Warning');
  assert.equal(document.querySelector('.guide-warning strong')?.textContent, 'a backup');
  assert.equal(document.querySelector('.guide-warning a')?.getAttribute('href'), 'passwords.html');
  assert.equal(document.querySelector('.guide-warning')?.querySelectorAll('p').length, 2);
  assert.equal(document.querySelector('.guide-callout-title'), null);
  assert.equal(document.querySelector('.guide-note p:last-child')?.textContent, 'Read this first.');
  assert.equal(document.querySelector('blockquote')?.textContent?.trim(), 'An ordinary quotation.');
  assert.throws(() => renderGuide('# Guide\n\n> [!WARNING]\n> [bad](javascript:alert)', 'index'));
});

test('legacy guide links still reach their topic headings', async () => {
  const docs = path.resolve(import.meta.dirname, '../../../docs');
  const legacy = await readFile(path.join(docs, 'user-guide.md'), 'utf8');
  const links = [...legacy.matchAll(/\]\((guide\/[\w-]+\.md)#([^)]*)\)/g)];
  assert.ok(links.length > 0);
  for (const [, target, fragment] of links) {
    await new Marked(gfmHeadingId()).parse(await readFile(path.join(docs, target!), 'utf8'));
    assert.ok(
      getHeadingList().some((heading) => heading.id === fragment),
      `${target}#${fragment}`,
    );
  }
});

test('every built guide page has metadata, working navigation and matching sitemap entries', async () => {
  const root = path.resolve(import.meta.dirname, '../../..');
  const out = await mkdtemp(path.join(os.tmpdir(), 'ftpeach-guide-'));
  try {
    await buildGuide(root, out);
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    const home = new JSDOM(await readFile(path.join(root, 'site/index.html'), 'utf8')).window
      .document;
    const headerLinks = (document: Document) =>
      [...document.querySelectorAll('.site-header a')].map((link) => ({
        label: link.textContent?.trim() || link.getAttribute('aria-label') || '',
        href: link.getAttribute('href'),
      }));
    // The guide has the home page's page links, not its section links, and a menu for narrow screens.
    assert.deepEqual(
      [...home.querySelectorAll('.site-header .nav a')].map((link) => link.getAttribute('href')),
      ['guide/index.html', 'compare.html', 'changelog.html'],
    );
    const expectedHeader = [
      { label: 'FTPeach', href: '../index.html' },
      { label: 'User guide', href: '../guide/index.html' },
      { label: 'Compare', href: '../compare.html' },
      { label: 'Changelog', href: '../changelog.html' },
      { label: 'Discord', href: 'https://discord.gg/3AXgJH7naW' },
      { label: 'Donate', href: '../index.html#support' },
      { label: 'Download', href: '../index.html#download' },
      { label: 'Home', href: '../index.html' },
      { label: 'Download', href: '../index.html#download' },
      { label: 'User guide', href: '../guide/index.html' },
      { label: 'Compare', href: '../compare.html' },
      { label: 'Changelog', href: '../changelog.html' },
      { label: 'Discord', href: 'https://discord.gg/3AXgJH7naW' },
    ];
    const sitemap = new JSDOM(await readFile(path.join(out, 'sitemap.xml'), 'utf8'), {
      contentType: 'text/xml',
    }).window.document;
    const urls = [...sitemap.querySelectorAll('loc')].map((node) => node.textContent);
    assert.equal(urls.length, GUIDE_PAGES.length + 3);
    assert.ok(urls.includes('https://ftpeach.com/compare.html'));
    assert.ok(urls.includes('https://ftpeach.com/changelog.html'));
    const documents = new Map<string, Document>();
    for (const page of GUIDE_PAGES) {
      const html = await readFile(path.join(out, `guide/${page.slug}.html`), 'utf8');
      const document = new JSDOM(html).window.document;
      documents.set(`${page.slug}.html`, document);
      assert.deepEqual(headerLinks(document), expectedHeader);
      assert.ok(document.title.endsWith(' · FTPeach Guide'));
      assert.equal(
        document.querySelector('meta[name="description"]')?.getAttribute('content'),
        page.description,
      );
      assert.ok(
        urls.includes(document.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? ''),
      );
      assert.equal(document.querySelectorAll('h1').length, 1);
      assert.equal(
        document.querySelector('.guide-source a')?.getAttribute('href'),
        `https://github.com/Smooveemaan/ftpeach/blob/${revision}/docs/guide/${page.slug}.md`,
      );
      // No release number on the page: it would only fall out of date.
      assert.doesNotMatch(document.querySelector('.guide-source')?.textContent ?? '', /\d+\.\d+/);
      const article = document.querySelector('article')!;
      const intro = article.querySelector('p')!;
      const toc = article.querySelector('.guide-toc');
      if (page.slug === 'index') assert.equal(toc, null);
      else {
        assert.ok(toc);
        assert.ok(intro.compareDocumentPosition(toc) & 4, 'Introduction comes before navigation');
      }
      assert.equal(
        document.querySelector('nav[aria-label="User guide"] a[href="index.html"]')?.textContent,
        'Overview',
      );
      assert.equal(
        document.querySelector('.guide-sidebar a[aria-current="page"]')?.getAttribute('href'),
        `${page.slug}.html`,
      );
      assert.equal(
        document.querySelector('link[rel="stylesheet"]')?.getAttribute('href'),
        '../styles.css',
      );
      assert.doesNotMatch(html, /\{\{\w+\}\}|verified-by|data:font/);
    }
    assert.equal(
      new Set([...documents.values()].map((document) => document.title)).size,
      GUIDE_PAGES.length,
    );
    const legacyReference = await readFile(path.join(root, 'docs/protocol-support.md'), 'utf8');
    const reference = documents.get('protocol-reference.html')!;
    assert.ok(reference);
    for (const match of legacyReference.matchAll(/guide\/protocol-reference\.md#([\w-]+)/g)) {
      assert.ok(match[1]);
      assert.ok(reference.getElementById(match[1]), `Legacy reference: missing ${match[1]}`);
    }
    assert.doesNotMatch(legacyReference, /^\|/m, 'Keep compatibility tables in one document');
    for (const [file, document] of documents) {
      for (const link of document.querySelectorAll('a[href]')) {
        const href = link.getAttribute('href')!;
        if (href.startsWith('../images/guide/')) {
          assert.deepEqual(
            await readFile(path.join(out, 'guide', href)),
            await readFile(path.join(root, 'site/guide', href)),
          );
          continue;
        }
        if (/^(?:https?:|\.\.\/)/.test(href)) continue;
        const [target, fragment] = href.split('#');
        const destination = documents.get(target || file);
        assert.ok(destination, `${file}: missing ${href}`);
        if (fragment)
          assert.ok(destination.getElementById(fragment), `${file}: missing anchor ${href}`);
      }
    }
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});
