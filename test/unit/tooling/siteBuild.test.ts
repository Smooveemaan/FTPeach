import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { renderGuide } from '../../../scripts/site/guide.ts';
import {
  copyWellKnown,
  countDownloads,
  DOWNLOADS_SHOWN_FROM,
  fetchAllReleases,
  fillPage,
  resolveSiteSource,
  type Release,
} from '../../../scripts/site/build.ts';

const html = await readFile(new URL('../../../site/index.html', import.meta.url), 'utf8');
const download = (name: string) => ({
  name,
  browser_download_url: `https://github.com/Smooveemaan/ftpeach/releases/download/v1.2.3/${name}`,
});
const stats = { stars: 10, downloads: 60 };

test('Compare is a separate article reachable from both navigation areas with valid local links', async () => {
  const article = new JSDOM(
    await readFile(new URL('../../../site/compare.html', import.meta.url), 'utf8'),
  ).window.document;
  assert.equal(article.querySelectorAll('h1').length, 1);
  assert.equal(
    article.querySelector('link[rel="canonical"]')?.getAttribute('href'),
    'https://ftpeach.com/compare.html',
  );
  assert.ok(article.querySelector('meta[name="description"]')?.getAttribute('content'));
  assert.equal(article.querySelector('.guide-sidebar'), null);
  assert.ok(article.querySelector('time[datetime]'));
  assert.equal(article.querySelectorAll('thead th[scope="col"]').length, 4);
  for (const source of [html, article.documentElement.outerHTML]) {
    const doc = new JSDOM(source).window.document;
    for (const area of ['.site-header', '.site-footer'])
      assert.equal(doc.querySelector(`${area} a[href="compare.html"]`)?.textContent, 'Compare');
  }
  for (const link of article.querySelectorAll('a[href]')) {
    const href = link.getAttribute('href')!;
    if (href.startsWith('https://')) continue;
    const [file, fragment] = href.split('#');
    let target = article;
    if (file?.startsWith('guide/')) {
      const slug = file.slice(6, -5);
      target = new JSDOM(
        renderGuide(
          await readFile(new URL(`../../../docs/guide/${slug}.md`, import.meta.url), 'utf8'),
          slug,
        ).content,
      ).window.document;
    } else if (file && file !== 'compare.html') {
      target = new JSDOM(await readFile(new URL(`../../../site/${file}`, import.meta.url), 'utf8'))
        .window.document;
    }
    if (fragment) assert.ok(target.getElementById(fragment), href);
  }
});

test('a release with a portable copy offers both downloads', () => {
  const release: Release = {
    tag_name: 'v1.2.3',
    assets: [
      download('latest.json'),
      download('FTPeach_1.2.3_x64-setup.exe'),
      download('FTPeach_1.2.3_x64-portable.zip'),
    ],
  };
  const page = fillPage(html, release, stats);
  assert.match(page, /href="[^"]+\/FTPeach_1\.2\.3_x64-setup\.exe"/);
  assert.match(page, /href="[^"]+\/FTPeach_1\.2\.3_x64-portable\.zip"/);
  assert.match(page, /Version 1\.2\.3 for Windows, macOS and Linux\./);
  assert.match(page, /"downloadUrl": "[^"]+\/FTPeach_1\.2\.3_x64-setup\.exe"/);
});

test('a multi-platform release offers downloads for Windows, macOS and Linux', () => {
  const release: Release = {
    tag_name: 'v1.2.3',
    assets: [
      download('latest.json'),
      download('FTPeach_1.2.3_x64-setup.exe'),
      download('FTPeach_1.2.3_x64-portable.zip'),
      download('FTPeach_1.2.3_universal.dmg'),
      download('FTPeach_1.2.3_amd64.deb'),
      download('FTPeach_1.2.3_amd64.AppImage'),
    ],
  };
  const page = fillPage(html, release, stats);
  assert.match(page, /href="[^"]+\/FTPeach_1\.2\.3_x64-setup\.exe"/);
  assert.match(page, /href="[^"]+\/FTPeach_1\.2\.3_x64-portable\.zip"/);
  assert.match(page, /href="[^"]+\/FTPeach_1\.2\.3_universal\.dmg"/);
  assert.match(page, /href="[^"]+\/FTPeach_1\.2\.3_amd64\.deb"/);
  assert.match(page, /href="[^"]+\/FTPeach_1\.2\.3_amd64\.AppImage"/);
  assert.doesNotMatch(page, /Coming in the next release/);
});

test('a Windows-only release keeps coming notes for missing packages', () => {
  const release: Release = {
    tag_name: 'v1.2.3',
    assets: [download('FTPeach_1.2.3_x64-setup.exe')],
  };
  const page = fillPage(html, release, stats);
  assert.match(page, /Coming in the next release/);
  assert.doesNotMatch(page, /Download portable|portable\.zip"|Download \.dmg|Download \.deb/);
});

test('search metadata describes the released app and the FTPeach project', () => {
  assert.equal(resolveSiteSource('search-thumb.jpg'), 'site/images/search-thumb.jpg');
  assert.equal(
    resolveSiteSource('ftpeach-appstream.png'),
    'site/images/gallery/linux/01-main-dark.png',
  );
  for (const tag of ['v1.2.3', '1.2.3']) {
    const page = fillPage(
      html,
      { tag_name: tag, assets: [download('FTPeach_1.2.3_x64-setup.exe')] },
      stats,
    );
    const script = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(page);
    assert.ok(script?.[1]);
    const data = JSON.parse(script[1]) as Record<string, unknown>[];
    const webPage = data.find((entry) => entry['@type'] === 'WebPage');
    assert.ok(webPage);
    assert.deepEqual(webPage.primaryImageOfPage, {
      '@type': 'ImageObject',
      url: 'https://ftpeach.com/search-thumb.jpg',
      width: 1200,
      height: 1200,
    });
    const app = data.find((entry) => entry['@type'] === 'SoftwareApplication');
    assert.ok(app);
    assert.equal(app.softwareVersion, '1.2.3');
    assert.equal(app.operatingSystem, 'Windows 10, Windows 11, macOS 13.3+, Linux');
    assert.equal(app.screenshot, 'https://ftpeach.com/ftpeach-dark.png');
    assert.equal(app.image, 'https://ftpeach.com/search-thumb.jpg');
    const project = data.find((entry) => entry['@type'] === 'Organization');
    assert.ok(project);
    assert.equal(project.name, 'FTPeach');
    assert.equal(project.url, 'https://ftpeach.com/');
    assert.equal(project.logo, 'https://ftpeach.com/icon.png');
  }
});

test('a release without an installer stops the build', () => {
  assert.throws(() => fillPage(html, { tag_name: 'v1.2.3', assets: [] }, stats), /no installer/);
});

test('the star count is filled in, shortened once it is large', () => {
  const release: Release = {
    tag_name: 'v1.2.3',
    assets: [download('FTPeach_1.2.3_x64-setup.exe')],
  };
  const page = fillPage(html, release, { stars: 1234, downloads: 0 });
  assert.match(page, /aria-label="1,234 stars on GitHub"/);
  assert.match(page, /<\/svg>1\.2K<\/span>/);
});

test('the download count appears only once it is large enough', () => {
  const release: Release = {
    tag_name: 'v1.2.3',
    assets: [download('FTPeach_1.2.3_x64-setup.exe')],
  };
  const few = fillPage(html, release, { stars: 10, downloads: DOWNLOADS_SHOWN_FROM - 1 });
  assert.doesNotMatch(few, /Downloaded/);
  assert.match(few, /Linux\.<br \/><a /);
  const many = fillPage(html, release, { stars: 10, downloads: 12_345 });
  assert.match(many, /Linux\.<br \/>Downloaded 12\.3K times\. <a /);
});

test('downloads count installers and platform packages, not updater checks', () => {
  const asset = (name: string, download_count: number) => ({ ...download(name), download_count });
  const releases: Release[] = [
    {
      tag_name: 'v1.2.3',
      assets: [
        asset('FTPeach_1.2.3_x64-setup.exe', 20),
        asset('FTPeach_1.2.3_x64-portable.zip', 5),
        asset('FTPeach_1.2.3_universal.dmg', 12),
        asset('FTPeach_1.2.3_amd64.deb', 7),
        asset('FTPeach_1.2.3_amd64.AppImage', 3),
        asset('FTPeach_1.2.3_universal.app.tar.gz', 400),
        asset('latest.json', 900),
      ],
    },
    { tag_name: 'v1.2.2', assets: [asset('FTPeach_1.2.2_x64-setup.exe', 10)] },
  ];
  assert.equal(countDownloads(releases), 57);
});

test('fetchAllReleases follows Link rel="next" across every page', async () => {
  const page1 = 'https://api.github.com/repos/Smooveemaan/ftpeach/releases?per_page=100';
  const page2 = 'https://api.github.com/repositories/1/releases?per_page=100&page=2';
  const page3 = 'https://api.github.com/repositories/1/releases?per_page=100&page=3';
  const pages = new Map<string, { body: Release[]; link?: string }>([
    [
      page1,
      {
        body: [{ tag_name: 'v3', assets: [] }],
        link: `<${page2}>; rel="next", <${page3}>; rel="last"`,
      },
    ],
    [
      page2,
      {
        body: [{ tag_name: 'v2', assets: [] }],
        link: `<${page1}>; rel="prev", <${page3}>; rel="next", <${page3}>; rel="last", <${page1}>; rel="first"`,
      },
    ],
    [
      page3,
      {
        body: [{ tag_name: 'v1', assets: [] }],
        link: `<${page2}>; rel="prev", <${page1}>; rel="first"`,
      },
    ],
  ]);
  const visited: string[] = [];
  const releases = await fetchAllReleases(async (url) => {
    visited.push(url);
    const entry = pages.get(url);
    assert.ok(entry, `unexpected url ${url}`);
    return new Response(JSON.stringify(entry.body), {
      headers: entry.link ? { link: entry.link } : {},
    });
  });
  assert.deepEqual(visited, [page1, page2, page3]);
  assert.deepEqual(
    releases.map((r) => r.tag_name),
    ['v3', 'v2', 'v1'],
  );
});

test('palette swatches are generated from palettes/index.json in the same order as palette-data', () => {
  const page = fillPage(
    html,
    { tag_name: 'v1.2.3', assets: [download('FTPeach_1.2.3_x64-setup.exe')] },
    stats,
  );
  const doc = new JSDOM(page).window.document;
  const data = JSON.parse(doc.getElementById('palette-data')!.textContent!) as Array<{
    id: string;
    name: string;
  }>;
  const swatches = [...doc.querySelectorAll('.swatch')];
  assert.equal(swatches.length, data.length);
  assert.deepEqual(
    swatches.map((node) => ({
      id: node.getAttribute('data-palette'),
      name: node.getAttribute('aria-label'),
    })),
    data.map(({ id, name }) => ({ id, name })),
  );
  assert.equal(swatches[0]?.getAttribute('aria-pressed'), 'true');
  assert.ok(swatches.slice(1).every((node) => node.getAttribute('aria-pressed') === 'false'));
});

test('copyWellKnown copies site/.well-known into dist-site when present and skips when absent', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ftpeach-well-known-'));
  try {
    const out = path.join(dir, 'dist-site');
    await mkdir(out, { recursive: true });
    assert.equal(await copyWellKnown(dir, out), false);

    const wellKnown = path.join(dir, 'site', '.well-known');
    await mkdir(wellKnown, { recursive: true });
    await writeFile(path.join(wellKnown, 'org.flathub.VerifiedApps.txt'), 'token-123\n', 'utf8');
    assert.equal(await copyWellKnown(dir, out), true);
    assert.equal(
      await readFile(path.join(out, '.well-known', 'org.flathub.VerifiedApps.txt'), 'utf8'),
      'token-123\n',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
