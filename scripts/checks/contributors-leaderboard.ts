export interface ContributorStats {
  handle: string;
  bugs: number;
  ideas: number;
  total: number;
}

export type LeaderboardTheme = 'dark' | 'light';
export type AvatarMap = Readonly<Record<string, string>>;

export interface RenderContributorsMarkdownOptions {
  assetsBaseUrl?: string;
  changelogUrl?: string;
}

export const LEADERBOARD_LIMIT = 5;
export const CONTRIBUTORS_DARK_SVG = 'assets/contributors-dark.svg';
export const CONTRIBUTORS_LIGHT_SVG = 'assets/contributors-light.svg';
export const CONTRIBUTORS_AVATARS_DIR = 'assets/avatars';

interface MetalStops {
  light: string;
  mid: string;
  dark: string;
  edge: string;
}

interface Palette {
  bg: string;
  headerBg: string;
  border: string;
  monogramBg: string;
  avatarRing: string;
  medals: readonly [MetalStops, MetalStops, MetalStops];
  medalInner: string;
  ribbonLight: string;
  ribbonDark: string;
  trophy: readonly [string, string, string];
  textPrimary: string;
  textSecondary: string;
  textFaint: string;
  bugs: string;
  ideas: string;
}

// Native GitHub Primer dark/light surfaces paired with crisp coral (bugs) and
// GitHub blue (ideas) fills so the plaque sits naturally inside README and release notes.
const PALETTES: Record<LeaderboardTheme, Palette> = {
  dark: {
    bg: '#0d1117',
    headerBg: '#161b22',
    border: '#30363d',
    monogramBg: '#161b22',
    avatarRing: '#30363d',
    medals: [
      { light: '#fce397', mid: '#dfa538', dark: '#946214', edge: '#6d470d' },
      { light: '#eef2f6', mid: '#aeb7c4', dark: '#6d7785', edge: '#4f5763' },
      { light: '#ebb38a', mid: '#c4784d', dark: '#7c4324', edge: '#5a2f18' },
    ],
    medalInner: '#0d1117',
    ribbonLight: '#3b6ea5',
    ribbonDark: '#274d78',
    trophy: ['#ffe79e', '#e6ad39', '#b27718'],
    textPrimary: '#e6edf3',
    textSecondary: '#9198a1',
    textFaint: '#8b949e',
    bugs: '#f78166',
    ideas: '#58a6ff',
  },
  light: {
    bg: '#ffffff',
    headerBg: '#f6f8fa',
    border: '#d0d7de',
    monogramBg: '#f6f8fa',
    avatarRing: '#d0d7de',
    medals: [
      { light: '#f4ce6a', mid: '#c88e22', dark: '#87590c', edge: '#6e4708' },
      { light: '#dde3ea', mid: '#97a1ae', dark: '#5e6875', edge: '#4d5661' },
      { light: '#dfa076', mid: '#b0643b', dark: '#723a1c', edge: '#592c14' },
    ],
    medalInner: '#ffffff',
    ribbonLight: '#3b6ea5',
    ribbonDark: '#274d78',
    trophy: ['#f1c04d', '#ca8f1e', '#92600b'],
    textPrimary: '#1f2328',
    textSecondary: '#59636e',
    textFaint: '#656d76',
    bugs: '#cf4a2b',
    ideas: '#0969da',
  },
};

const FONT_FAMILY = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";
const ATTRIBUTION_PATTERN = /(?:\bthanks\b|\breported\s+by\b)([^).;]+)/gi;
const HANDLE_PATTERN =
  /(?<![A-Za-z0-9_-])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)(?![A-Za-z0-9-])/g;

function extractHandles(bullet: string): string[] {
  const withoutCode = bullet.replace(/`[^`]*`/g, '');
  const seen = new Set<string>();
  const handles: string[] = [];

  for (const attribution of withoutCode.matchAll(ATTRIBUTION_PATTERN)) {
    const segment = attribution[1] ?? '';
    for (const match of segment.matchAll(HANDLE_PATTERN)) {
      const handle = match[1];
      if (!handle) continue;
      const key = handle.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      handles.push(handle);
    }
  }

  return handles;
}

export function parseChangelogContributors(changelog: string): ContributorStats[] {
  const lines = changelog.replaceAll('\r\n', '\n').split('\n');
  const totals = new Map<string, ContributorStats>();
  let section: string | null = null;
  let currentBullet: string | null = null;

  const flushBullet = () => {
    if (!currentBullet || !section) {
      currentBullet = null;
      return;
    }
    const kind = section === 'fixed' ? 'bugs' : 'ideas';
    for (const handle of extractHandles(currentBullet)) {
      const key = handle.toLowerCase();
      const entry = totals.get(key) ?? { handle, bugs: 0, ideas: 0, total: 0 };
      entry[kind] += 1;
      entry.total += 1;
      totals.set(key, entry);
    }
    currentBullet = null;
  };

  for (const line of lines) {
    if (line.startsWith('## ')) {
      flushBullet();
      section = null;
      continue;
    }
    const sectionMatch = /^###\s+(.+)$/.exec(line);
    if (sectionMatch) {
      flushBullet();
      section = sectionMatch[1]!.trim().toLowerCase();
      continue;
    }
    if (line.startsWith('- ')) {
      flushBullet();
      currentBullet = line.slice(2).trim();
      continue;
    }
    if (currentBullet !== null && /^\s+\S/.test(line)) {
      currentBullet = `${currentBullet} ${line.trim()}`;
      continue;
    }
    flushBullet();
  }
  flushBullet();

  return [...totals.values()].sort((left, right) => {
    if (right.total !== left.total) return right.total - left.total;
    if (right.bugs !== left.bugs) return right.bugs - left.bugs;
    const leftKey = left.handle.toLowerCase();
    const rightKey = right.handle.toLowerCase();
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
}

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatBreakdown(entry: ContributorStats): string {
  const parts: string[] = [];
  if (entry.bugs > 0) parts.push(pluralize(entry.bugs, 'bug', 'bugs'));
  if (entry.ideas > 0) parts.push(pluralize(entry.ideas, 'idea', 'ideas'));
  return parts.join(', ');
}

function truncateHandle(handle: string, maxLength = 22): string {
  return handle.length > maxLength ? `${handle.slice(0, maxLength - 1)}…` : handle;
}

function renderStackedBar(
  entry: ContributorStats,
  index: number,
  maxTotal: number,
  palette: Palette,
  barX: number,
  barY: number,
  barWidth: number,
  barHeight: number,
  defs: string[],
): string[] {
  const totalWidth = Math.max(barHeight, Math.round((entry.total / maxTotal) * barWidth));
  const clipId = `bar-clip-${index}`;
  defs.push(
    `    <clipPath id="${clipId}"><rect x="${barX}" y="${barY}" width="${totalWidth}" height="${barHeight}" rx="2"/></clipPath>`,
  );

  const segments: string[] = [];
  if (entry.bugs > 0 && entry.ideas > 0) {
    let bugsWidth = Math.max(4, Math.round((entry.bugs / entry.total) * totalWidth));
    if (totalWidth - bugsWidth < 4) bugsWidth = Math.max(4, totalWidth - 4);
    const ideasWidth = totalWidth - bugsWidth;
    segments.push(
      `      <rect x="${barX}" y="${barY}" width="${bugsWidth}" height="${barHeight}" fill="${palette.bugs}"/>`,
      `      <rect x="${barX + bugsWidth}" y="${barY}" width="${ideasWidth}" height="${barHeight}" fill="${palette.ideas}"/>`,
    );
  } else if (entry.bugs > 0) {
    segments.push(
      `      <rect x="${barX}" y="${barY}" width="${totalWidth}" height="${barHeight}" fill="${palette.bugs}"/>`,
    );
  } else {
    segments.push(
      `      <rect x="${barX}" y="${barY}" width="${totalWidth}" height="${barHeight}" fill="${palette.ideas}"/>`,
    );
  }

  return [`    <g clip-path="url(#${clipId})">`, ...segments, `    </g>`];
}

function renderTrophyIcon(x: number, y: number, gradientId: string): string {
  return [
    `  <g transform="translate(${x} ${y})">`,
    `    <path d="M4.2 3.3H2.4a1.6 1.6 0 0 0 0 3.2c.6 0 1.4-.3 2.1-.9" fill="none" stroke="url(#${gradientId})" stroke-width="1.4" stroke-linecap="round"/>`,
    `    <path d="M11.8 3.3h1.8a1.6 1.6 0 0 1 0 3.2c-.6 0-1.4-.3-2.1-.9" fill="none" stroke="url(#${gradientId})" stroke-width="1.4" stroke-linecap="round"/>`,
    `    <path d="M4 2h8v3.7c0 2.3-1.7 4-4 4s-4-1.7-4-4V2Z" fill="url(#${gradientId})"/>`,
    `    <path d="M5.6 3.4v2c0 .9.4 1.6 1 2.1" fill="none" stroke="#ffffff" stroke-width="0.9" stroke-linecap="round" opacity="0.35"/>`,
    `    <rect x="7" y="9.4" width="2" height="2.6" fill="url(#${gradientId})"/>`,
    `    <path d="M5 13.4c0-.8.7-1.4 1.5-1.4h3c.8 0 1.5.6 1.5 1.4v.5H5v-.5Z" fill="url(#${gradientId})"/>`,
    `  </g>`,
  ].join('\n');
}

function renderMedalAvatar(
  entry: ContributorStats,
  index: number,
  cx: number,
  cy: number,
  avatarSize: number,
  palette: Palette,
  avatarDataUri: string | undefined,
  defs: string[],
): string[] {
  const radius = avatarSize / 2;
  const medal = palette.medals[index];
  const avatarX = cx - radius;
  const avatarY = cy - radius;
  const avatarClipId = `avatar-clip-${index}`;
  const elements: string[] = [];

  if (medal) {
    const gradId = `medal-grad-${index}`;
    defs.push(
      `    <linearGradient id="${gradId}" x1="15%" y1="10%" x2="85%" y2="90%"><stop offset="0%" stop-color="${medal.light}"/><stop offset="52%" stop-color="${medal.mid}"/><stop offset="100%" stop-color="${medal.dark}"/></linearGradient>`,
      `    <clipPath id="${avatarClipId}"><circle cx="${cx}" cy="${cy}" r="${radius - 1.4}"/></clipPath>`,
    );

    elements.push(
      `    <polygon points="${cx - 7.5},${cy - 20.5} ${cx - 2.3},${cy - 20.5} ${cx + 0.7},${cy - 14.2} ${cx - 3.6},${cy - 14.2}" fill="${palette.ribbonLight}"/>`,
      `    <polygon points="${cx + 7.5},${cy - 20.5} ${cx + 2.3},${cy - 20.5} ${cx - 0.7},${cy - 14.2} ${cx + 3.6},${cy - 14.2}" fill="${palette.ribbonDark}"/>`,
      `    <rect x="${cx - 3.2}" y="${cy - 16.7}" width="6.4" height="3.1" rx="1.2" fill="url(#${gradId})" stroke="${medal.edge}" stroke-width="0.6"/>`,
    );

    if (avatarDataUri) {
      elements.push(
        `    <image x="${avatarX}" y="${avatarY}" width="${avatarSize}" height="${avatarSize}" href="${avatarDataUri}" preserveAspectRatio="xMidYMid slice" clip-path="url(#${avatarClipId})"/>`,
      );
    } else {
      const initial = escapeXml(entry.handle.slice(0, 1).toUpperCase());
      elements.push(
        `    <circle cx="${cx}" cy="${cy}" r="${radius - 1.3}" fill="${palette.monogramBg}"/>`,
        `    <text x="${cx}" y="${cy + 4.5}" text-anchor="middle" fill="${palette.textSecondary}" font-size="12" font-weight="600">${initial}</text>`,
      );
    }

    elements.push(
      `    <circle cx="${cx}" cy="${cy}" r="${radius + 1.2}" fill="none" stroke="${medal.edge}" stroke-width="0.7" opacity="0.6"/>`,
      `    <circle cx="${cx}" cy="${cy}" r="${radius - 0.1}" fill="none" stroke="url(#${gradId})" stroke-width="2.5"/>`,
      `    <circle cx="${cx}" cy="${cy}" r="${radius - 1.45}" fill="none" stroke="${palette.medalInner}" stroke-width="0.7" opacity="0.75"/>`,
    );
    return elements;
  }

  defs.push(
    `    <clipPath id="${avatarClipId}"><circle cx="${cx}" cy="${cy}" r="${radius}"/></clipPath>`,
  );
  if (avatarDataUri) {
    elements.push(
      `    <image x="${avatarX}" y="${avatarY}" width="${avatarSize}" height="${avatarSize}" href="${avatarDataUri}" preserveAspectRatio="xMidYMid slice" clip-path="url(#${avatarClipId})"/>`,
      `    <circle cx="${cx}" cy="${cy}" r="${radius}" fill="none" stroke="${palette.avatarRing}" stroke-width="1"/>`,
    );
  } else {
    const initial = escapeXml(entry.handle.slice(0, 1).toUpperCase());
    elements.push(
      `    <circle cx="${cx}" cy="${cy}" r="${radius}" fill="${palette.monogramBg}" stroke="${palette.avatarRing}" stroke-width="1"/>`,
      `    <text x="${cx}" y="${cy + 4.5}" text-anchor="middle" fill="${palette.textSecondary}" font-size="12" font-weight="600">${initial}</text>`,
    );
  }
  return elements;
}

export function renderContributorsSvg(
  entries: readonly ContributorStats[],
  theme: LeaderboardTheme,
  avatars: AvatarMap = {},
): string {
  const palette = PALETTES[theme];
  const top = entries.slice(0, LEADERBOARD_LIMIT);

  const width = 480;
  const padX = 16;
  const rightEdge = width - padX;
  const headerH = 38;
  const rowsTop = headerH + 10;
  const rowHeight = 52;
  const height = top.length > 0 ? rowsTop + top.length * rowHeight + 8 : 96;

  const avatarSize = 28;
  const avatarCx = padX + 15;
  const contentX = 58;
  const barWidth = rightEdge - contentX;
  const barHeight = 8;
  const maxTotal = Math.max(1, ...top.map((entry) => entry.total));

  const headerLabel =
    entries.length > LEADERBOARD_LIMIT
      ? `TOP ${LEADERBOARD_LIMIT} OF ${entries.length}`
      : `TOP ${LEADERBOARD_LIMIT}`;

  const desc =
    top.length > 0
      ? `Top contributors credited in CHANGELOG.md: ${top
          .map((entry, index) => `#${index + 1} @${entry.handle} (${formatBreakdown(entry)})`)
          .join('; ')}.`
      : 'No credited contributions in CHANGELOG.md yet.';

  const defs: string[] = [
    `    <clipPath id="card-clip"><rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="6"/></clipPath>`,
    `    <linearGradient id="trophy-gold" x1="15%" y1="0%" x2="85%" y2="100%"><stop offset="0%" stop-color="${palette.trophy[0]}"/><stop offset="52%" stop-color="${palette.trophy[1]}"/><stop offset="100%" stop-color="${palette.trophy[2]}"/></linearGradient>`,
  ];
  const body: string[] = [];

  if (top.length === 0) {
    body.push(
      `  <text x="${padX}" y="70" fill="${palette.textFaint}" font-size="13">No credited contributions yet.</text>`,
    );
  } else {
    top.forEach((entry, index) => {
      const rowTop = rowsTop + index * rowHeight;
      const avatarCy = rowTop + rowHeight / 2 + 2;
      const isLeader = index === 0;
      const avatarDataUri = avatars[entry.handle.toLowerCase()];

      const avatarElements = renderMedalAvatar(
        entry,
        index,
        avatarCx,
        avatarCy,
        avatarSize,
        palette,
        avatarDataUri,
        defs,
      );

      const label = escapeXml(`@${truncateHandle(entry.handle)}`);
      const barElements = renderStackedBar(
        entry,
        index,
        maxTotal,
        palette,
        contentX,
        avatarCy + 3.5,
        barWidth,
        barHeight,
        defs,
      );

      const rowElements = [
        ...avatarElements,
        `    <text x="${contentX}" y="${avatarCy - 3.5}" fill="${palette.textPrimary}" font-size="13" font-weight="${isLeader ? '600' : '500'}">${label}</text>`,
        `    <text x="${rightEdge}" y="${avatarCy - 3.5}" text-anchor="end" fill="${isLeader ? palette.textPrimary : palette.textSecondary}" font-size="13" font-weight="${isLeader ? '700' : '600'}" style="font-variant-numeric:tabular-nums">${entry.total}</text>`,
        ...barElements,
      ];

      body.push(`  <g>`, ...rowElements, `  </g>`);
    });
  }

  const lines = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title desc" font-family="${FONT_FAMILY}">`,
    `  <title id="title">FTPeach top contributors</title>`,
    `  <desc id="desc">${escapeXml(desc)}</desc>`,
    `  <defs>`,
    ...defs,
    `  </defs>`,
    `  <g clip-path="url(#card-clip)">`,
    `    <rect x="0" y="0" width="${width}" height="${height}" fill="${palette.bg}"/>`,
    `    <rect x="0" y="0" width="${width}" height="${headerH}" fill="${palette.headerBg}"/>`,
    `    <line x1="0" y1="${headerH}" x2="${width}" y2="${headerH}" stroke="${palette.border}" stroke-width="1"/>`,
    `  </g>`,
    `  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="6" fill="none" stroke="${palette.border}"/>`,
    renderTrophyIcon(padX - 1, 11.5, 'trophy-gold'),
    `  <text x="${padX + 20}" y="23.5" fill="${palette.textSecondary}" font-size="11.5" font-weight="700" letter-spacing="0.06em" style="font-variant-numeric:tabular-nums">${escapeXml(headerLabel)}</text>`,
    `  <rect x="${rightEdge - 89}" y="16.5" width="7" height="7" rx="1.5" fill="${palette.bugs}"/>`,
    `  <text x="${rightEdge - 52}" y="23.5" text-anchor="end" fill="${palette.textFaint}" font-size="11">Bugs</text>`,
    `  <rect x="${rightEdge - 40}" y="16.5" width="7" height="7" rx="1.5" fill="${palette.ideas}"/>`,
    `  <text x="${rightEdge}" y="23.5" text-anchor="end" fill="${palette.textFaint}" font-size="11">Ideas</text>`,
    ...body,
    `</svg>`,
    '',
  ];

  return lines.join('\n');
}

export function renderContributorsMarkdown(
  entries: readonly ContributorStats[],
  options: RenderContributorsMarkdownOptions = {},
): string {
  const top = entries.slice(0, LEADERBOARD_LIMIT);
  const darkSrc = options.assetsBaseUrl
    ? `${options.assetsBaseUrl}/contributors-dark.svg`
    : CONTRIBUTORS_DARK_SVG;
  const lightSrc = options.assetsBaseUrl
    ? `${options.assetsBaseUrl}/contributors-light.svg`
    : CONTRIBUTORS_LIGHT_SVG;
  const changelogUrl = options.changelogUrl ?? 'CHANGELOG.md';
  const picture = [
    '<picture>',
    `  <source media="(prefers-color-scheme: dark)" srcset="${darkSrc}">`,
    `  <source media="(prefers-color-scheme: light)" srcset="${lightSrc}">`,
    `  <img alt="FTPeach top contributors chart showing accepted bug reports and ideas from CHANGELOG.md." src="${darkSrc}">`,
    '</picture>',
  ].join('\n');

  if (top.length === 0) {
    return `${picture}\n\nNo credited contributions yet.`;
  }

  const profileLinks = top.map((entry) => `[@${entry.handle}](https://github.com/${entry.handle})`);
  const remaining = entries.length - top.length;
  const suffix = remaining > 0 ? ` · and ${remaining} more in [CHANGELOG.md](${changelogUrl})` : '';

  return `${picture}\n\nProfiles: ${profileLinks.join(' · ')}${suffix}`;
}
