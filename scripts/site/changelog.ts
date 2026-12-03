import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Marked } from 'marked';

const RELEASES_BASE = 'https://github.com/Smooveemaan/ftpeach/releases';
const KNOWN_GROUPS = new Set(['Added', 'Changed', 'Deprecated', 'Removed', 'Fixed', 'Security']);
const RELEASE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const RELEASE_DATE = /^\s*-\s*(\d{4}-\d{2}-\d{2})\s*$/;
const KEY_CAP =
  /^(?:(?:Ctrl|Cmd|Alt|Shift)(?:\+(?:Ctrl|Cmd|Alt|Shift))*(?:\+(?:F(?:[1-9]|1[0-2])|Tab|Delete|Home|Enter|Backspace|Esc|Escape|Return|[A-Z,←→↑↓]))?|F(?:[1-9]|1[0-2])|Enter|Backspace|Delete|Esc|Escape|Return|Shift|Tab)$/;

const LONG_DATE = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

export interface ChangelogGroup {
  kind: string;
  markdown: string;
}

export interface ChangelogRelease {
  version: string;
  date: string;
  groups: ChangelogGroup[];
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function parseIsoDate(iso: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) throw new Error(`Invalid changelog date: ${iso}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date in changelog: ${iso}`);
  }
  return date;
}

function annotateKeyCaps(html: string): string {
  return html.replace(/<code>([^<]+)<\/code>/g, (match, text: string) =>
    KEY_CAP.test(text) ? `<kbd>${text}</kbd>` : match,
  );
}

/** Parse released versions from Keep a Changelog Markdown, skipping [Unreleased]. */
export function parseChangelog(markdown: string): ChangelogRelease[] {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const headingPattern = /^## \[([^\]]+)\](.*)$/gm;
  const matches = [...normalized.matchAll(headingPattern)];
  const releases: ChangelogRelease[] = [];

  for (let i = 0; i < matches.length; i++) {
    const current = matches[i]!;
    const label = current[1]!.trim();
    if (label.toLowerCase() === 'unreleased') continue;

    if (!RELEASE_VERSION.test(label)) {
      throw new Error(`Unsupported changelog release heading: ## [${label}]${current[2] ?? ''}`);
    }
    const dateMatch = RELEASE_DATE.exec(current[2] ?? '');
    if (!dateMatch?.[1]) {
      throw new Error(`Missing release date for version ${label}`);
    }
    parseIsoDate(dateMatch[1]);

    const bodyStart = current.index! + current[0].length;
    const bodyEnd = matches[i + 1]?.index ?? normalized.length;
    const rawBody = normalized
      .slice(bodyStart, bodyEnd)
      // Drop Keep a Changelog reference links if a release section sits at the end of the file.
      .replace(/^\[[^\]]+\]:\s+\S+.*$/gm, '')
      .trim();

    const groupPattern = /^### (.+)$/gm;
    const groupMatches = [...rawBody.matchAll(groupPattern)];
    if (groupMatches.length === 0) {
      throw new Error(`Release ${label} has no change categories`);
    }

    const groups: ChangelogGroup[] = [];
    for (let g = 0; g < groupMatches.length; g++) {
      const group = groupMatches[g]!;
      const kind = group[1]!.trim();
      if (!KNOWN_GROUPS.has(kind)) {
        throw new Error(`Unsupported changelog category "${kind}" in release ${label}`);
      }
      const start = group.index! + group[0].length;
      const end = groupMatches[g + 1]?.index ?? rawBody.length;
      const groupMarkdown = rawBody.slice(start, end).trim();
      if (!groupMarkdown) continue;
      groups.push({ kind, markdown: groupMarkdown });
    }
    if (groups.length === 0) {
      throw new Error(`Release ${label} has no changelog entries`);
    }
    releases.push({ version: label, date: dateMatch[1], groups });
  }

  if (releases.length === 0) {
    throw new Error('CHANGELOG.md contains no released versions');
  }
  return releases;
}

/** Render released changelog entries into static HTML release sections. */
export function renderChangelog(markdown: string) {
  const releases = parseChangelog(markdown);
  const parser = new Marked({
    walkTokens(token) {
      if (token.type !== 'link' && token.type !== 'image') return;
      const url = new URL(token.href, 'https://ftpeach.com/');
      if (!['https:', 'http:', 'mailto:'].includes(url.protocol)) {
        throw new Error(`Unsupported changelog link: ${token.href}`);
      }
    },
    renderer: {
      html({ text }) {
        if (/^\s*<!--[\s\S]*?-->\s*$/.test(text)) return '';
        throw new Error('Changelog Markdown must not contain raw HTML');
      },
    },
  });

  const content = releases
    .map((release, index) => {
      const id = `v${release.version}`;
      const longDate = LONG_DATE.format(parseIsoDate(release.date));
      const badge = index === 0 ? '<span class="release-badge">Latest</span>' : '';
      const groupsHtml = release.groups
        .map((group) => {
          const slug = group.kind.toLowerCase();
          const bodyHtml = annotateKeyCaps(parser.parse(group.markdown, { async: false }));
          return `<div class="release-group release-group--${escapeHtml(slug)}"><h3>${escapeHtml(group.kind)}</h3>${bodyHtml}</div>`;
        })
        .join('\n');
      return [
        `<section class="release" id="${escapeHtml(id)}" aria-labelledby="release-${escapeHtml(id)}">`,
        '  <header class="release-head">',
        '    <div class="release-title">',
        `      <h2 id="release-${escapeHtml(id)}"><a href="#${escapeHtml(id)}">v${escapeHtml(release.version)}</a></h2>`,
        badge ? `      ${badge}` : '',
        '    </div>',
        '    <div class="release-meta">',
        `      <time datetime="${escapeHtml(release.date)}">${escapeHtml(longDate)}</time>`,
        '      <span class="release-sep" aria-hidden="true">·</span>',
        `      <a class="release-link" href="${RELEASES_BASE}/tag/v${escapeHtml(release.version)}">GitHub release</a>`,
        '    </div>',
        '  </header>',
        `  <div class="release-body">\n${groupsHtml}\n  </div>`,
        '</section>',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');

  const latest = releases[0]!;
  const releaseLabel = releases.length === 1 ? '1 release' : `${releases.length} releases`;
  const meta = `${releaseLabel} · <a href="${RELEASES_BASE}">GitHub Releases</a>`;

  return {
    releases,
    content,
    meta,
    latestVersion: latest.version,
  };
}

/** Build dist-site/changelog.html from CHANGELOG.md and site/changelog.html. */
export async function buildChangelog(root: string, out: string): Promise<void> {
  const [markdown, template] = await Promise.all([
    readFile(path.join(root, 'CHANGELOG.md'), 'utf8'),
    readFile(path.join(root, 'site/changelog.html'), 'utf8'),
  ]);
  const rendered = renderChangelog(markdown);
  const values: Record<string, string> = {
    CONTENT: rendered.content,
    META: rendered.meta,
  };
  const html = template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    if (!(key in values)) throw new Error(`Unknown changelog placeholder: ${key}`);
    return values[key]!;
  });
  await writeFile(path.join(out, 'changelog.html'), html);
}
