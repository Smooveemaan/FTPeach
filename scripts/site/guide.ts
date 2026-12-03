import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { Marked } from 'marked';
import { getHeadingList, gfmHeadingId } from 'marked-gfm-heading-id';

const repositoryBase = 'https://github.com/Smooveemaan/ftpeach/blob/';
const macKey = /[⌘⌃⌥⇧⌫]/;
const keyCap =
  /^(?:[⌘⌃⌥⇧⌫][\w+[\].,←→↑↓⌫⌘⌃⌥⇧]*|(?:(?:Ctrl|Alt|Shift)\+)+(?:F(?:[1-9]|1[0-2])|Tab|Delete|Home|Enter|Backspace|Esc|Escape|Return|click|[A-Z,←→↑↓])|F(?:[1-9]|1[0-2])|Enter|Backspace|Delete|Esc|Escape|Return|Shift|Tab)$/;

/** Published pages, in reading order; the Markdown supplies each title. */
export const GUIDE_PAGES = [
  {
    slug: 'index',
    description:
      'Learn to connect to a server, transfer and edit files, manage saved connections and solve common problems in FTPeach.',
  },
  {
    slug: 'getting-started',
    description: 'Prepare your connection details, upload your first file and check the result.',
  },
  {
    slug: 'interface',
    description: 'Find folders, select files, use shortcuts and follow transfers in FTPeach.',
  },
  {
    slug: 'connecting',
    description: 'Choose a protocol, connect with a password or SSH key and save a bookmark.',
  },
  {
    slug: 'ftp',
    description:
      'Connect to FTP in FTPeach, understand passive and active mode and troubleshoot listing and transfer failures.',
  },
  {
    slug: 'ftps',
    description:
      'Set up explicit FTPS in FTPeach, verify TLS certificates, choose a trusted CA and resolve connection errors.',
  },
  {
    slug: 'sftp',
    description:
      'Connect to SFTP with a password or SSH key, verify the server fingerprint and resolve key and login errors in FTPeach.',
  },
  {
    slug: 'webdav',
    description:
      'Set up a WebDAV URL in FTPeach, use HTTPS and account credentials, understand upload limits and resolve connection errors.',
  },
  {
    slug: 'transfers',
    description:
      'Pause, stop and resume FTPeach transfers, recover interrupted downloads, and copy, rename or move files.',
  },
  {
    slug: 'editing',
    description: 'Open server files in another program and recover edited copies in FTPeach.',
  },
  {
    slug: 'portable',
    description:
      'Use the portable copy of FTPeach on Windows, carry its settings and passwords, and update it.',
  },
  {
    slug: 'passwords',
    description:
      'Protect saved passwords with your system or a master password, move settings between computers, and unlock with Windows Hello or Touch ID.',
  },
  {
    slug: 'protocol-reference',
    description:
      'Check FTPeach protocol capabilities, authentication, TLS and SSH compatibility, resume checks and transfer limits.',
  },
  {
    slug: 'troubleshooting',
    description: 'Resolve connection and transfer errors, recover edits and check saved passwords.',
  },
];

/** A PNG's pixel size, from its header. */
function pngSize(file: URL): { width: number; height: number } {
  const header = readFileSync(file).subarray(0, 24);
  if (header.toString('latin1', 12, 16) !== 'IHDR') throw new Error(`Not a PNG: ${file.pathname}`);
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Wrap keyboard shortcuts in <kbd>, pair PC / macOS bindings, and tag the shortcuts table. */
function annotateShortcuts(html: string): string {
  return html
    .replace(
      /(<pre[\s\S]*?<\/pre>)|<code>([^<]+)<\/code>\s*\/\s*<code>([^<]+)<\/code>/g,
      (match, pre: string | undefined, pc: string, mac: string) => {
        if (pre) return pre;
        const isPair =
          (!macKey.test(pc) && macKey.test(mac)) ||
          ((pc === 'F2' || pc === 'Enter') && mac === 'Return');
        if (!isPair) return match;
        return `<span class="shortcut"><kbd class="shortcut-pc">${pc}</kbd><span class="shortcut-sep" aria-hidden="true"> / </span><kbd class="shortcut-mac">${mac}</kbd></span>`;
      },
    )
    .replace(
      /(<pre[\s\S]*?<\/pre>)|<code>([^<]+)<\/code>/g,
      (match, pre: string | undefined, text: string) => {
        if (pre || !keyCap.test(text)) return match;
        return `<kbd>${text}</kbd>`;
      },
    )
    .replace(
      /<table>(\s*<thead>\s*<tr>\s*<th>[^<]+<\/th>\s*<th>Windows \/ Linux<\/th>\s*<th>macOS<\/th>)/g,
      '<table class="shortcut-table">$1',
    );
}

/** Render repository Markdown with GitHub-compatible anchors and website links. */
export function renderGuide(markdown: string, slug: string, revision = 'master') {
  const repository = `${repositoryBase}${revision}/`;
  const parser = new Marked(gfmHeadingId(), {
    walkTokens(token) {
      if (token.type !== 'link' && token.type !== 'image') return;
      const href = token.href;
      if (href.startsWith('#')) return;
      const url = new URL(href, `${repository}docs/guide/${slug}.md`);
      if (!['https:', 'http:', 'mailto:'].includes(url.protocol)) {
        throw new Error(`Unsupported guide link: ${href}`);
      }
      if (!/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) {
        if (!url.href.startsWith(repository))
          throw new Error(`Link leaves the repository: ${href}`);
        const asset = /^site\/(images\/guide\/[a-z0-9-]+\.png)$/.exec(
          url.pathname.slice(new URL(repository).pathname.length),
        );
        if (asset) {
          token.href = `../${asset[1]}`;
          return;
        }
        const guide = /^docs\/guide\/([^/]+)\.md$/.exec(
          url.pathname.slice(new URL(repository).pathname.length),
        );
        if (guide) {
          if (!GUIDE_PAGES.some((page) => page.slug === guide[1]))
            throw new Error(`Unpublished guide page: ${href}`);
          token.href = `${guide[1]}.html${url.search}${url.hash}`;
          return;
        }
      }
      // Policies and the changelog remain current; technical explanations match this edition.
      const relativePath = url.href.startsWith(repository)
        ? url.pathname.slice(new URL(repository).pathname.length)
        : '';
      token.href = ['CHANGELOG.md', '.github/SECURITY.md'].includes(relativePath)
        ? url.href.replace(repository, `${repositoryBase}master/`)
        : url.href;
    },
    renderer: {
      // The screenshot's own size, so its space is kept while it loads and the text below never jumps.
      // A guide screenshot comes in both themes (name.png dark, name-light.png light); both load with
      // the page and CSS shows the reader's, so a theme switch never waits for a download.
      image({ href, text, title }) {
        const img = (src: string, extra = '', size?: { width: number; height: number }) =>
          `<img${extra} src="${escapeHtml(src)}" alt="${escapeHtml(text)}"${size ? ` width="${size.width}" height="${size.height}"` : ''}${title ? ` title="${escapeHtml(title)}"` : ''}>`;
        if (!/^\.\.\/images\/guide\/[a-z0-9-]+\.png$/.test(href)) return img(href);
        const file = (src: string) => new URL(`../../site/${src.slice(3)}`, import.meta.url);
        const light = href.replace(/\.png$/, '-light.png');
        if (!existsSync(file(light))) throw new Error(`${href} has no light screenshot ${light}`);
        return (
          img(href, ' class="shot-dark"', pngSize(file(href))) +
          img(light, ' class="shot-light"', pngSize(file(light)))
        );
      },
      blockquote({ tokens }) {
        const body = this.parser.parse(tokens);
        const alert = /^<p>\[!(NOTE|WARNING)\](?:\n|<\/p>\n)/.exec(body);
        if (!alert) return `<blockquote>\n${body}</blockquote>\n`;
        const kind = alert[1]!.toLowerCase();
        const content = (alert[0].includes('</p>') ? '' : '<p>') + body.slice(alert[0].length);
        return `<aside class="guide-callout guide-${kind}" aria-label="${kind === 'note' ? 'Note' : 'Warning'}">${content}</aside>\n`;
      },
      html({ text }) {
        // Verification comments stay in the source, not in the published page.
        if (/^\s*<!--[\s\S]*?-->\s*$/.test(text)) return '';
        throw new Error('Guide Markdown must not contain raw HTML');
      },
    },
  });
  const content = annotateShortcuts(parser.parse(markdown, { async: false }));
  const headings = [...getHeadingList()];
  const titles = headings.filter((heading) => heading.level === 1);
  if (titles.length !== 1) throw new Error(`${slug}.md must have exactly one level-one heading`);
  const title = titles[0]!.raw;
  const toc = headings
    .filter((heading) => heading.level === 2)
    .map(
      (heading) => `<li><a href="#${escapeHtml(heading.id)}">${escapeHtml(heading.raw)}</a></li>`,
    )
    .join('\n');
  return { title, content, toc };
}

/** Build every guide page and the sitemap from the same page list. */
export async function buildGuide(root: string, out: string): Promise<void> {
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  const template = await readFile(path.join(root, 'site/guide.html'), 'utf8');
  const pages = [];
  for (const page of GUIDE_PAGES) {
    const markdown = await readFile(path.join(root, `docs/guide/${page.slug}.md`), 'utf8');
    pages.push({ ...page, ...renderGuide(markdown, page.slug, revision) });
  }
  await mkdir(path.join(out, 'guide'), { recursive: true });
  await cp(path.join(root, 'site/images/guide'), path.join(out, 'images/guide'), {
    recursive: true,
  });
  for (const page of pages) {
    const canonical = `https://ftpeach.com/guide/${page.slug === 'index' ? '' : `${page.slug}.html`}`;
    const navigation = pages
      .map(
        (entry) =>
          `<li><a href="${entry.slug}.html"${entry.slug === page.slug ? ' aria-current="page"' : ''}>${escapeHtml(entry.slug === 'index' ? 'Overview' : entry.title)}</a></li>`,
      )
      .join('\n');
    const toc =
      page.toc && page.slug !== 'index'
        ? // Open from the first paint on wide screens; the script after it closes it on narrow ones before it shows.
          `<details class="guide-toc" open><summary>On this page</summary><nav aria-label="On this page"><ul>${page.toc}</ul></nav></details><script>matchMedia('(min-width: 901px)').matches || (document.currentScript.previousElementSibling.open = false);</script>`
        : '';
    const values: Record<string, string> = {
      TITLE: escapeHtml(page.title),
      DESCRIPTION: escapeHtml(page.description),
      CANONICAL: canonical,
      CONTENT: page.content.replace('<h2', () => `${toc}<h2`),
      NAVIGATION: navigation,
      SOURCE: `${repositoryBase}${revision}/docs/guide/${page.slug}.md`,
    };
    const html = template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
      if (!(key in values)) throw new Error(`Unknown guide placeholder: ${key}`);
      return values[key]!;
    });
    await writeFile(path.join(out, `guide/${page.slug}.html`), html);
  }
  const urls = [
    'https://ftpeach.com/',
    'https://ftpeach.com/compare.html',
    'https://ftpeach.com/changelog.html',
    ...pages.map(
      (page) => `https://ftpeach.com/guide/${page.slug === 'index' ? '' : `${page.slug}.html`}`,
    ),
  ];
  await writeFile(
    path.join(out, 'sitemap.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((url) => `  <url><loc>${url}</loc></url>`).join('\n')}\n</urlset>\n`,
  );
}
