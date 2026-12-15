// Builds the GitHub Pages site and Markdown guide into dist-site/, with the
// latest release's version and download links and the repository's star and
// download counts filled in, next to the images it shows. The counts are
// fetched here, not by the page, so visitors' browsers never call GitHub's API.
// The Pages workflow runs it on a push, when a release is published and once a
// day; `npm run site:build` runs it locally.
import { copyFile, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildChangelog } from './changelog.ts';
import { buildGuide } from './guide.ts';

const palettes: Array<{ id: string; name: string; color: string }> = JSON.parse(
  await readFile(new URL('../../site/images/palettes/index.json', import.meta.url), 'utf8'),
);

export interface Release {
  tag_name: string;
  assets: { name: string; browser_download_url: string; download_count?: number }[];
}

export interface Stats {
  stars: number;
  downloads: number;
}

/** A download count says something good about the app only from here on. */
export const DOWNLOADS_SHOWN_FROM = 1000;

const GITHUB_API = 'https://api.github.com';
const REPO_API = `${GITHUB_API}/repos/Smooveemaan/ftpeach`;
const SETUP = '_x64-setup.exe';
const PORTABLE = '_x64-portable.zip';
const MACOS = '_universal.dmg';
const LINUX_DEB = '_amd64.deb';
const LINUX_APPIMAGE = '_amd64.AppImage';
const DOWNLOAD_SUFFIXES = [SETUP, PORTABLE, MACOS, LINUX_DEB, LINUX_APPIMAGE];
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const SWATCH_LIGHT: Record<string, string> = { onyx: '#32302d', ash: '#827f7a' };

const SITE_ASSETS = [
  'ftpeach-dark.png',
  'ftpeach-light.png',
  'ftpeach-appstream.png',
  'ftpeach-dark.mp4',
  'ftpeach-dark-poster.webp',
  'ftpeach-light.mp4',
  'ftpeach-light-poster.webp',
  'icon.png',
  'og.jpg',
  'search-thumb.jpg',
  'favicon-192.png',
  'favicon.ico',
] as const;

/** Maps a published site path (relative to dist-site/) to its repository source path. */
export function resolveSiteSource(name: string): string {
  if (name === 'icon.png') return 'src-tauri/icons/128x128.png';
  if (name === 'favicon.ico') return 'public/favicon.ico';
  if (name === 'ftpeach-appstream.png') {
    return 'site/images/gallery/linux/01-main-dark.png';
  }
  if (name === 'og.jpg' || name === 'search-thumb.jpg' || name === 'favicon-192.png') {
    return `site/images/${name}`;
  }
  if (name === 'ftpeach-dark.png' || name === 'ftpeach-light.png') {
    return `assets/screenshots/${name}`;
  }
  if (/^ftpeach-(?:dark|light)(?:\.mp4|-poster\.webp)$/.test(name)) {
    return `site/video/${name}`;
  }
  if (name.startsWith('palettes/')) return `site/images/${name}`;
  if (name.startsWith('platforms/')) return `assets/${name}`;
  return `site/${name}`;
}

function escapeAttr(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

function renderPaletteSwatches(items: typeof palettes): string {
  return items
    .map((p, index) => {
      const swatch = SWATCH_LIGHT[p.id] ? `light-dark(${SWATCH_LIGHT[p.id]}, ${p.color})` : p.color;
      return `<button class="swatch" type="button" data-palette="${escapeAttr(p.id)}" style="--swatch: ${escapeAttr(swatch)}" aria-label="${escapeAttr(p.name)}" aria-pressed="${index === 0 ? 'true' : 'false'}"></button>`;
    })
    .join('');
}

function toggleBlock(html: string, name: string, available: boolean): string {
  const [keep, drop] = available ? ['available', 'missing'] : ['missing', 'available'];
  return html
    .replace(
      new RegExp(`[ \\t]*<!-- ${name}:${drop} -->[\\s\\S]*?<!-- /${name}:${drop} -->\\n`),
      '',
    )
    .replace(new RegExp(`[ \\t]*<!-- /?${name}:${keep} -->\\n`, 'g'), '');
}

/**
 * Fills the release and count placeholders. Optional packages (portable ZIP,
 * macOS DMG, Linux .deb and .AppImage) are offered only when the release has
 * them; otherwise the page keeps its "coming" note. The download count is left
 * out until it reaches DOWNLOADS_SHOWN_FROM.
 */
export function fillPage(html: string, release: Release, stats: Stats): string {
  const asset = (suffix: string) => release.assets.find((a) => a.name.endsWith(suffix));
  const setup = asset(SETUP);
  if (!setup) throw new Error(`${release.tag_name} has no installer`);
  const portable = asset(PORTABLE);
  const macos = asset(MACOS);
  const linuxDeb = asset(LINUX_DEB);
  const linuxAppImage = asset(LINUX_APPIMAGE);
  const hasLinux = Boolean(linuxDeb || linuxAppImage);
  let filled = toggleBlock(html, 'portable', Boolean(portable));
  filled = toggleBlock(filled, 'macos', Boolean(macos));
  filled = toggleBlock(filled, 'linux', hasLinux);
  filled = toggleBlock(filled, 'linux-deb', Boolean(linuxDeb));
  filled = toggleBlock(filled, 'linux-appimage', Boolean(linuxAppImage));
  filled = filled
    .replace(/<!-- downloads -->([\s\S]*?)<!-- \/downloads -->/, (_, shown: string) =>
      stats.downloads >= DOWNLOADS_SHOWN_FROM ? shown : '',
    )
    .replaceAll('{{PALETTE_SWATCHES}}', renderPaletteSwatches(palettes))
    .replaceAll('{{PALETTE_DATA}}', JSON.stringify(palettes).replaceAll('<', '\\u003c'))
    .replaceAll('{{VERSION}}', release.tag_name)
    .replaceAll('{{SOFTWARE_VERSION}}', release.tag_name.replace(/^v/, ''))
    .replaceAll('{{SETUP_URL}}', setup.browser_download_url)
    .replaceAll('{{SETUP_NAME}}', setup.name)
    .replaceAll('{{PORTABLE_URL}}', portable?.browser_download_url ?? '')
    .replaceAll('{{PORTABLE_NAME}}', portable?.name ?? '')
    .replaceAll('{{MACOS_URL}}', macos?.browser_download_url ?? '')
    .replaceAll('{{MACOS_NAME}}', macos?.name ?? '')
    .replaceAll('{{LINUX_DEB_URL}}', linuxDeb?.browser_download_url ?? '')
    .replaceAll('{{LINUX_DEB_NAME}}', linuxDeb?.name ?? '')
    .replaceAll('{{LINUX_APPIMAGE_URL}}', linuxAppImage?.browser_download_url ?? '')
    .replaceAll('{{LINUX_APPIMAGE_NAME}}', linuxAppImage?.name ?? '')
    .replaceAll('{{STARS}}', compact.format(stats.stars))
    .replaceAll('{{STARS_LABEL}}', `${stats.stars.toLocaleString('en')} stars on GitHub`)
    .replaceAll('{{DOWNLOADS}}', compact.format(stats.downloads));
  const left = /\{\{\w+\}\}|<!-- \/?(?:portable|macos|linux(?:-deb|-appimage)?|downloads)/.exec(
    filled,
  );
  if (left) throw new Error(`site/index.html still has ${left[0]}`);
  return filled;
}

/** People's downloads of the app: installers and packages, not updater checks. */
export function countDownloads(releases: Release[]): number {
  return releases
    .flatMap((r) => r.assets)
    .filter((a) => DOWNLOAD_SUFFIXES.some((suffix) => a.name.endsWith(suffix)))
    .reduce((sum, a) => sum + (a.download_count ?? 0), 0);
}

async function githubFetch(url: string): Promise<Response> {
  if (new URL(url).origin !== GITHUB_API) throw new Error(`Refusing non-GitHub URL: ${url}`);
  const headers: Record<string, string> = { accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}

async function github<T>(endpoint: string): Promise<T> {
  return (await (await githubFetch(`${REPO_API}${endpoint}`)).json()) as T;
}

/** Fetches every page of GitHub releases so download totals keep older versions. */
export async function fetchAllReleases(
  fetchPage: typeof githubFetch = githubFetch,
): Promise<Release[]> {
  const releases: Release[] = [];
  let url: string | null = `${REPO_API}/releases?per_page=100`;
  while (url) {
    const response = await fetchPage(url);
    releases.push(...((await response.json()) as Release[]));
    url = response.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null;
  }
  return releases;
}

/** Copies `site/.well-known/` into `dist-site/.well-known/` when present (e.g. Flathub verification). */
export async function copyWellKnown(root: string, out: string): Promise<boolean> {
  const source = path.join(root, 'site/.well-known');
  try {
    if (!(await stat(source)).isDirectory()) return false;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
  await cp(source, path.join(out, '.well-known'), { recursive: true });
  return true;
}

async function main() {
  const root = path.resolve(import.meta.dirname, '../..');
  const out = path.join(root, 'dist-site');
  const html = await readFile(path.join(root, 'site/index.html'), 'utf8');
  const [release, releases, repo] = await Promise.all([
    github<Release>('/releases/latest'),
    fetchAllReleases(),
    github<{ stargazers_count: number }>(''),
  ]);
  const stats = { stars: repo.stargazers_count, downloads: countDownloads(releases) };
  await rm(out, { recursive: true, force: true });
  await mkdir(out);
  await writeFile(path.join(out, 'index.html'), fillPage(html, release, stats));
  const compare = await readFile(path.join(root, 'site/compare.html'), 'utf8');
  await writeFile(path.join(out, 'compare.html'), fillPage(compare, release, stats));
  await buildChangelog(root, out);
  await buildGuide(root, out);
  for (const name of SITE_ASSETS) {
    await copyFile(path.join(root, resolveSiteSource(name)), path.join(out, name));
  }
  await cp(path.join(root, 'site/images/palettes'), path.join(out, 'palettes'), {
    recursive: true,
  });
  await cp(path.join(root, 'site/images/gallery'), path.join(out, 'gallery'), {
    recursive: true,
  });
  await cp(path.join(root, 'assets/platforms'), path.join(out, 'platforms'), {
    recursive: true,
  });
  await cp(path.join(root, 'site/fonts'), path.join(out, 'fonts'), { recursive: true });
  await copyWellKnown(root, out);
  for (const file of ['robots.txt', 'palettes.js', 'guide.css', 'theme-init.js', 'guide.js']) {
    await copyFile(path.join(root, 'site', file), path.join(out, file));
  }
  // The main font rides inside the stylesheet, so no reload ever draws the page in a stand-in font first.
  const font = "url('fonts/albert-sans-latin.woff2')";
  const styles = await readFile(path.join(root, 'site/styles.css'), 'utf8');
  if (!styles.includes(font)) throw new Error(`site/styles.css no longer loads ${font}`);
  const data = (await readFile(path.join(root, 'site/fonts/albert-sans-latin.woff2'))).toString(
    'base64',
  );
  await writeFile(
    path.join(out, 'styles.css'),
    styles.replace(font, `url(data:font/woff2;base64,${data})`),
  );
  console.log(
    `Built dist-site for ${release.tag_name}: ${stats.stars} stars, ${stats.downloads} downloads`,
  );
}

if (import.meta.filename === process.argv[1]) await main();
