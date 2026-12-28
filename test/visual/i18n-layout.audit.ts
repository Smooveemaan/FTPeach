/**
 * Opens every screen, menu and dialog the harness can reach in every language
 * and in the pseudo-locale, and records where the layout fails the text.
 * `npm run i18n:audit`; findings land in test-results/i18n-audit (see
 * i18nAuditSummary.ts). The run itself passes: it is a report, not a gate.
 */
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { auditLayout } from './layoutAudit.ts';
import type { LayoutProblem } from './layoutAudit.ts';
import { PSEUDO_CLOSE, PSEUDO_OPEN, pseudoLocalize } from './pseudoLocale.ts';
import { PROMPTS } from './securityConfirmationHarness.ts';
import { MAX_SITE_CONNECTIONS } from '../../src/platform/ipcContracts.ts';

const pageErrors = new WeakMap<Page, string[]>();

test.beforeEach(({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });
});

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  await testInfo.attach('page-and-app-errors.txt', {
    body: (pageErrors.get(page) ?? []).join('\n') || 'No page or app errors captured.',
    contentType: 'text/plain',
  });
});

type Strings = { [key: string]: string | Strings };

const localesDir = new URL('../../src/i18n/locales/', import.meta.url);
const load = (language: string): Strings =>
  JSON.parse(readFileSync(new URL(`${language}.json`, localesDir), 'utf8')) as Strings;
const en = load('en');
const allKeys: string[] = [];
(function collect(node: Strings, prefix: string) {
  for (const [key, value] of Object.entries(node)) {
    if (typeof value === 'string') allKeys.push(prefix + key);
    else collect(value, `${prefix}${key}.`);
  }
})(en, '');

const only = process.env.I18N_AUDIT_LANGS?.split(',').filter(Boolean);
const languages = [
  'pseudo',
  ...readdirSync(localesDir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length)),
].filter((language) => !only || only.includes(language));

/** Text that is data, not interface: fixture names, hosts and paths anywhere in
 * a string, and whole strings that are shortcuts, drives or proper names.
 * Regular expression sources, since they cross into the page. */
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FIXTURE_DATA = [
  ...[
    'Production',
    'Staging',
    'Archive',
    'example.com',
    'Projects',
    'Downloads',
    'release-notes.md',
    'ftpeach-backup.zip',
    'public_html',
    'index.html',
    'robots.txt',
    'quarterly-infrastructure',
    'C:\\Users',
    '/var/www',
    '.bin',
    'Leonid Lozovskii',
    'Windows (C:)',
    'Macintosh HD',
    'SHA256:',
    'Notepad++',
    'deploy.cmd',
    'notes.txt',
    'USER deploy',
    '331 Password required',
  ].map(escape),
  String.raw`^(?:(?:Ctrl|Shift|Alt|Meta)\+)*(?:F\d{1,2}|Backspace|Escape|Enter|Delete|Del|Tab|Space|Home|End|PageUp|PageDown|Insert|[A-Z0-9,.;/=+←→↑↓-])$`,
  String.raw`^\d+\s*px$`,
  String.raw`^v\d+\.\d+\.\d+`,
  String.raw`^[dl-][rwxstST-]{9}$`,
  String.raw`^(?:FTPeach|FTP|FTPS|SFTP|WebDAV|GitHub|Ko-fi|MIT|Apache-2\.0|UTC|each|v|[A-Z]:\\?|Users|var|www|developer|backups|deploy|editor|archivist|UTF-8|RESET)$`,
  // The language picker shows each language by its own name; the pseudo-locale
  // is none of them, and shows as English, the language the window falls back to.
  String.raw`^English$`,
];

interface Audit {
  page: Page;
  /** The current language's text for an i18n key (English where it has none). */
  t: (_key: string) => string;
  snap: (_name: string) => Promise<void>;
}

function translator(language: string) {
  const strings = language === 'pseudo' ? pseudoLocalize(en) : load(language);
  const english = language === 'pseudo' ? strings : en;
  const lookup = (node: Strings, key: string) =>
    key
      .split('.')
      .reduce<Strings | string | undefined>(
        (at, part) => (typeof at === 'object' ? at[part] : undefined),
        node,
      );
  return (key: string) => {
    const value = lookup(strings, key) ?? lookup(english, key);
    if (typeof value !== 'string') throw new Error(`No string for ${key}`);
    return value;
  };
}

/**
 * Each key with the longest run of its pseudo-locale text outside the
 * placeholders: what is on screen whatever fills them. A key that is only
 * placeholders cannot be told on screen and is left out.
 */
const NEEDLES: [string, string][] = allKeys.flatMap((key) => {
  const text = translator('pseudo')(key);
  const longest = text
    .split(/\{\{[^}]+\}\}|\$t\([^)]+\)/)
    .map((part) => part.trim())
    .sort((a, b) => b.length - a.length)[0]!;
  return longest.replace(/[\s~⟦⟧]/g, '').length >= 2 ? [[key, longest]] : [];
});

/** The keys of `needles` whose text the page shows, as text or as a label of an element. */
function shownKeys(needles: [string, string][]): string[] {
  const parts = [document.body.innerText];
  for (const element of document.querySelectorAll('*')) {
    for (const name of ['aria-label', 'title', 'placeholder', 'data-tooltip', 'alt']) {
      const value = element.getAttribute(name);
      if (value) parts.push(value);
    }
  }
  for (const field of document.querySelectorAll<HTMLInputElement>('input, textarea')) {
    parts.push(field.value);
  }
  const text = parts.join('\n');
  return needles.filter(([, needle]) => text.includes(needle)).map(([key]) => key);
}

async function open(page: Page, language: string, search = '') {
  const params = new URLSearchParams(search);
  params.set('lang', language);
  await page.goto(`/test/visual/visual.html?${params}`);
  await expect(page.locator('.pane-list').first()).toBeVisible();
  const first = page.locator('.menu-bar-trigger').first();
  if (await first.isVisible()) {
    if (language === 'pseudo') await expect(first).toContainText(PSEUDO_OPEN);
    await expect(first).toHaveText(translator(language)('menu.file.title'));
  }
  if (language !== 'pseudo') {
    await expect(page.locator('html')).toHaveAttribute('lang', language);
  }
  await page.evaluate(() => document.fonts.ready);
}

/** The security confirmation opens at 460×170 and then sizes itself to its
 * content, width first and height second; the page takes the final size. */
async function openSecurity(page: Page, language: string, prompt: string) {
  await page.setViewportSize({ width: 460, height: 170 });
  let resizes = 0;
  await page.exposeFunction('visualSetSize', async (size: { width: number; height: number }) => {
    await page.setViewportSize({ width: Math.round(size.width), height: Math.round(size.height) });
    resizes += 1;
  });
  await page.goto(
    `/test/visual/visual.html?${new URLSearchParams({ lang: language, security: prompt })}`,
  );
  await expect.poll(() => resizes).toBeGreaterThanOrEqual(2);
  await page.evaluate(() => document.fonts.ready);
}

const menu = async (page: Page, target: number | string) => {
  const trigger =
    typeof target === 'string'
      ? page.locator(`.menu-bar-trigger[data-menu="${target}"]`)
      : page.locator('.menu-bar-trigger').nth(target);
  await trigger.click();
  await expect(page.locator('.menu-dropdown')).toBeVisible();
};
const menuItem = async (
  page: Page,
  menuTarget: number | string,
  actionOrIndex: number | string,
) => {
  await menu(page, menuTarget);
  const item =
    typeof actionOrIndex === 'string'
      ? page.locator(`.menu-dropdown .menu-item[data-action="${actionOrIndex}"]`)
      : page.locator('.menu-dropdown .menu-item').nth(actionOrIndex);
  await item.click();
};
const dialog = (page: Page) => page.locator('[role="dialog"], [role="alertdialog"]').last();
const contextMenu = async (page: Page, target: ReturnType<Page['locator']>) => {
  await target.click({ button: 'right' });
  await expect(page.locator('.context-menu')).toBeVisible();
};

const ROW = '.pane-list .row:not(.row-header)';
const MENU = {
  file: 'file',
  edit: 'edit',
  view: 'view',
  transfer: 'transfer',
  bookmarks: 'bookmarks',
  help: 'help',
} as const;

/** Every screen worth a look. Each takes one or more snapshots. */
const SCREENS: Record<
  string,
  {
    search?: string;
    viewport?: [number, number];
    /** Opens the security confirmation window with this prompt instead of the app. */
    security?: keyof typeof PROMPTS;
    platform?: 'macos' | 'linux';
    run: (_audit: Audit) => Promise<void>;
  }
> = {
  workspace: { run: ({ snap }) => snap('workspace') },
  'workspace-narrow': { viewport: [900, 720], run: ({ snap }) => snap('workspace-narrow') },
  'workspace-min': {
    // The smallest page at any interface scale: window_scale grows the
    // window's minimum with it, as far as the screen holds.
    viewport: [480, 520],
    run: async ({ page, snap }) => {
      await snap('workspace-min');
      const more = page.locator('.toolbar-overflow-anchor button').first();
      if (await more.isVisible()) {
        await more.click();
        await snap('workspace-min/toolbar-overflow');
      }
    },
  },
  'workspace-log': {
    viewport: [1180, 740],
    run: async ({ page, t, snap }) => {
      await page
        .locator(`[data-tooltip="${t('viewToolbar.toggleLog')}"]`)
        .first()
        .click();
      await expect(page.locator('.log-panel-header')).toBeVisible();
      await snap('workspace-log');
    },
  },
  'transfer-statuses': {
    run: async ({ page, t, snap }) => {
      await page.evaluate(async (errorMessage) => {
        const store = (window as any).transferStore;
        const base = {
          direction: 'down',
          protocol: 'sftp',
          connectionId: 'visual-remote',
          bytes: 10,
          total: 100,
        };
        store.setTransfersStore({
          ...Object.fromEntries(
            (['progress', 'paused', 'error', 'queued', 'done', 'stopped'] as const).map(
              (status, index) => [
                status,
                {
                  ...base,
                  id: status,
                  name: `${status}.bin`,
                  remoteFile: `/${status}.bin`,
                  localTarget: `C:/${status}.bin`,
                  status,
                  errorMessage: status === 'error' ? errorMessage : undefined,
                  startedAt: index,
                },
              ],
            ),
          ),
          waiting: {
            ...base,
            id: 'waiting',
            name: 'waiting.bin',
            remoteFile: '/waiting.bin',
            localTarget: 'C:/waiting.bin',
            status: 'progress',
            waiting: true,
            bytes: 0,
            startedAt: 6,
          },
        });
      }, t('errors.connectionReset'));
      await expect(page.locator('.transfer-item').first()).toBeVisible();
      await snap('transfer-statuses');
      await contextMenu(page, page.locator('.transfer-col-header'));
      await snap('transfer-statuses/columns-menu');
      await page.keyboard.press('Escape');
      await contextMenu(page, page.locator('.transfer-queue-header .transfer-queue-title'));
      await snap('transfer-statuses/header-menu');
      await page
        .getByRole('menuitemcheckbox', {
          name: t('settings.compactTransferRowsLabel'),
          exact: true,
        })
        .click();
      await page.keyboard.press('Escape');
      await expect(page.locator('.transfer-queue.compact')).toBeVisible();
      await snap('transfer-statuses/compact');
      await page.locator('.transfer-queue-header [data-action="transfer-clear-completed"]').click();
      await expect(page.locator('.context-menu')).toBeVisible();
      await snap('transfer-statuses/clear-menu');
      await page.keyboard.press('Escape');
    },
  },
  'failed-transfers-banner': {
    viewport: [480, 520],
    run: async ({ page, t, snap }) => {
      await page.evaluate((errorMessage) => {
        window.api.transfer.upload = async () => ({
          ok: false,
          error: errorMessage,
          errorCode: 'permissionDenied',
        });
        const store = (window as any).transferStore;
        const now = Date.now();
        store.setTransfersStore({
          err1: {
            id: 'err1',
            name: 'release-notes.md',
            direction: 'up',
            protocol: 'sftp',
            connectionId: 'visual-remote',
            localFile: 'C:\\Users\\developer\\Projects\\release-notes.md',
            remoteTarget: '/var/www/release-notes.md',
            status: 'error',
            errorMessage,
            bytes: 0,
            total: 1024,
            startedAt: now - 2000,
          },
          err2: {
            id: 'err2',
            name: 'ftpeach-backup.zip',
            direction: 'up',
            protocol: 'sftp',
            connectionId: 'visual-remote',
            localFile: 'C:\\Users\\developer\\Projects\\ftpeach-backup.zip',
            remoteTarget: '/var/www/ftpeach-backup.zip',
            status: 'error',
            errorMessage,
            bytes: 0,
            total: 1024,
            startedAt: now - 1000,
          },
        });
      }, t('errors.accessDenied'));
      await page.locator('.transfer-queue-header [data-action="retry-all"]').click();
      const alert = page.locator('.app-error-bar[role="alert"]');
      await expect(alert).toBeVisible();
      await page
        .locator(`[data-tooltip="${t('viewToolbar.toggleTransferQueue')}"]`)
        .first()
        .click();
      await expect(alert.locator('[data-action="retry-all-failed"]')).toBeVisible();
      if (t('transfers.showInTransfers').startsWith(PSEUDO_OPEN)) {
        await expect(alert).toHaveAttribute('data-stacked', 'true');
      }
      await snap('failed-transfers-banner/narrow-stacked');
    },
  },
  menus: {
    run: async ({ page, snap }) => {
      for (const [name, target] of Object.entries(MENU)) {
        await menu(page, target);
        await snap(`menu/${name}`);
        await page.keyboard.press('Escape');
      }
    },
  },
  'context-menus': {
    run: async ({ page, snap }) => {
      for (const [side, pane] of [
        ['local', page.locator('.pane[data-side="a"]')],
        ['remote', page.locator('.pane[data-side="b"]')],
      ] as const) {
        await contextMenu(page, pane.locator(ROW).nth(2));
        await snap(`context/${side}-file`);
        await page.keyboard.press('Escape');
        await contextMenu(page, pane.locator(ROW).first());
        await snap(`context/${side}-folder`);
        await page.keyboard.press('Escape');
        await contextMenu(page, pane.locator('.pane-list').first());
        await snap(`context/${side}-empty`);
        await page.keyboard.press('Escape');
        await contextMenu(page, pane.locator('.row-header'));
        await snap(`context/${side}-columns`);
        await page.keyboard.press('Escape');
      }
      // Right-clicking a tab renames it.
      await page.locator('[role="tab"]').first().click({ button: 'right' });
      await expect(page.locator('.tab-strip-rename-input')).toBeVisible();
      await snap('tab-rename');
    },
  },
  'pane-source': {
    run: async ({ page, snap }) => {
      await page.locator('.pane-source-anchor button').first().click();
      await expect(page.locator('.pane-source-menu')).toBeVisible();
      await snap('pane-source-menu');
    },
  },
  'connect-bar': {
    run: async ({ page, snap }) => {
      await menuItem(page, MENU.file, 'disconnect');
      const pane = page.locator('.pane[data-side="b"]');
      await expect(pane.locator('.pane-quicklist-row').first()).toBeVisible();
      await snap('connect/empty-state');
      const protocol = pane.locator('.protocol-select-trigger');
      for (let index = 0; index < 4; index += 1) {
        await protocol.click();
        if (index === 0) await snap('connect/protocol-list');
        await page.locator('.protocol-select-dropdown [role="option"]').nth(index).click();
        await snap(`connect/protocol-${index}`);
      }
    },
  },
  settings: {
    run: async ({ page, snap }) => {
      await menuItem(page, MENU.edit, 'open-settings');
      const sections = page.locator('.settings-nav-item');
      await expect(sections.first()).toBeVisible();
      for (let index = 0; index < (await sections.count()); index += 1) {
        await sections.nth(index).click();
        await snap(`settings/${index}`);
      }
    },
  },
  ...Object.fromEntries(
    (['macos', 'linux'] as const).map((platform) => [
      `settings-${platform}`,
      {
        platform,
        run: async ({ page, t, snap }: Audit) => {
          await page.evaluate(() => {
            const status = window.api.vault.status;
            window.api.vault.status = async () => ({
              ...(await status()),
              systemUnlockEnabled: false,
            });
            window.api.vault.enableSystemUnlock = () => new Promise(() => {});
          });
          if (platform === 'macos') {
            await contextMenu(page, page.locator('.pane[data-side="a"] .row-header'));
            await expect(page.locator('.context-menu')).toContainText(t('filePane.columnAddedAt'));
            await snap('context/local-columns-macos');
            await page.keyboard.press('Escape');
            await page.locator('.view-toolbar-settings').click();
          } else {
            await menuItem(page, MENU.edit, 'open-settings');
          }
          await page
            .getByRole('button', { name: t('settings.categories.security'), exact: true })
            .click();
          await expect(dialog(page)).toContainText(
            t(`settings.security.systemModeHint_${platform}`),
          );
          await expect(dialog(page)).toContainText(t(`settings.security.autoLockHint_${platform}`));
          await expect(dialog(page)).toContainText(
            t(`settings.security.systemUnlockHint_${platform}`),
          );
          await snap(`settings/${platform}`);
          await page
            .getByRole('checkbox', { name: t('settings.security.systemUnlock'), exact: true })
            .click();
          await expect(dialog(page)).toContainText(
            t(`settings.security.systemUnlockEnabling_${platform}`),
          );
          await snap(`settings/${platform}-enabling`);
        },
      },
    ]),
  ),
  'settings-unsaved': {
    run: async ({ page, snap }) => {
      await menuItem(page, MENU.edit, 'open-settings');
      await page.locator('.settings-nav-item[data-category="interface"]').click();
      await dialog(page).locator('input[type="checkbox"]').first().click();
      await dialog(page).locator('.modal-close').click();
      await expect(page.locator('[role="dialog"], [role="alertdialog"]')).toHaveCount(2);
      await snap('settings-unsaved');
    },
  },
  'vault-damaged': {
    run: async ({ page, snap }) => {
      // One of the vault's two files is missing: Security offers Start over.
      await page.evaluate(() => {
        const status = window.api.vault.status;
        window.api.vault.status = async () => ({ ...(await status()), damaged: true });
      });
      await menuItem(page, MENU.edit, 'open-settings');
      await page.locator('.settings-nav-item[data-category="security"]').click();
      await expect(dialog(page).locator('.settings-danger-zone [role="alert"]')).toBeVisible();
      await snap('settings/vault-damaged');
    },
  },
  'search-without-shortcut': {
    search: 'unboundSearch=1',
    run: async ({ page, t, snap }) => {
      await expect(
        page
          .locator('.pane[data-side="a"]')
          .getByRole('button', { name: t('filePane.search'), exact: true }),
      ).toBeVisible();
      await snap('search-without-shortcut');
    },
  },
  search: {
    run: async ({ page, t, snap }) => {
      const paneA = page.locator('.pane[data-side="a"]');
      await page
        .locator(
          `button[data-tooltip="${t('filePane.searchTooltip').replace('{{shortcut}}', 'Ctrl+F')}"]`,
        )
        .first()
        .click();
      await snap('search');
      await paneA.locator('.pane-filter input').fill('a');
      await snap('pane-summary/filtered');
      await page.keyboard.press('Escape');
      await paneA.locator('.row.is-dir').first().click();
      await snap('pane-summary/selected-folder');
      await paneA.locator('.row:not(.is-dir)').first().click();
      await snap('pane-summary/selected-file');
    },
  },
  'settings-transfer': {
    run: async ({ page, t, snap }) => {
      await menuItem(page, MENU.file, 'export-settings');
      await expect(dialog(page)).toBeVisible();
      await snap('export-settings');
      await dialog(page)
        .getByRole('checkbox', { name: t('exportSettingsDialog.includeBookmarks') })
        .check();
      await expect(dialog(page)).toContainText(t('exportSettingsDialog.noSavedPasswords'));
      await snap('export-settings/no-passwords');
      await page.keyboard.press('Escape');
      await menuItem(page, MENU.file, 'import-settings');
      await expect(dialog(page)).toBeVisible();
      await snap('import-settings');
    },
  },
  quit: {
    run: async ({ page, snap }) => {
      await menuItem(page, MENU.file, 'quit');
      await expect(dialog(page)).toBeVisible();
      await snap('quit');
    },
  },
  'reset-layout': {
    run: async ({ page, snap }) => {
      await menuItem(page, MENU.edit, 'reset-layout');
      await expect(dialog(page)).toBeVisible();
      await snap('reset-layout');
    },
  },
  'replace-connection': {
    run: async ({ page, t, snap }) => {
      await menuItem(page, MENU.file, 'new-connection-b');
      await expect(dialog(page)).toHaveAccessibleName(t('confirm.replaceConnectionTitle'));
      await snap('replace-connection');
    },
  },
  'name-conflict': {
    run: async ({ page, t, snap }) => {
      await page.evaluate(() => {
        const list = window.api.session.list;
        window.api.session.list = async (...args) => {
          const result = await list(...args);
          return {
            ...result,
            entries: [
              ...result.entries,
              {
                name: 'release-notes.md',
                isDirectory: false,
                size: 12_288,
                modifiedAt: '2026-08-31T09:30:00Z',
                modifiedAtPrecision: 'exact',
              },
              {
                name: 'ftpeach-backup.zip',
                isDirectory: false,
                size: 4_194_304,
                modifiedAt: '2026-08-27T18:42:00Z',
                modifiedAtPrecision: 'exact',
              },
            ],
          };
        };
        window.api.transfer.checkResumable = async () => 4096;
      });
      const target = page.locator('.pane[data-side="b"]');
      await target.locator(ROW).first().press('F5');
      await expect(target.getByText('release-notes.md', { exact: true })).toBeVisible();
      const source = page.locator('.pane[data-side="a"]');
      await source.locator(ROW).filter({ hasText: 'release-notes.md' }).click();
      await source
        .locator(ROW)
        .filter({ hasText: 'ftpeach-backup.zip' })
        .click({ modifiers: ['Shift'] });
      const selected = source.locator(ROW).filter({ hasText: 'release-notes.md' });
      await contextMenu(page, selected);
      await page.getByRole('menuitem', { name: t('paneMenu.uploadToOtherPane') }).click();
      await expect(dialog(page)).toBeVisible();
      await expect(dialog(page).getByRole('checkbox')).toBeVisible();
      await snap('name-conflict');
    },
  },
  'merge-folder': {
    run: async ({ page, t, snap }) => {
      await page.evaluate(() => {
        const list = window.api.session.list;
        window.api.session.list = async (...args) => {
          const result = await list(...args);
          return {
            ...result,
            entries: [
              ...result.entries,
              { name: 'Downloads', isDirectory: true },
              { name: 'Projects', isDirectory: true },
            ],
          };
        };
      });
      const target = page.locator('.pane[data-side="b"]');
      await target.locator(ROW).first().press('F5');
      await expect(target.getByText('Projects', { exact: true })).toBeVisible();
      const source = page.locator('.pane[data-side="a"]');
      const firstFolder = source.locator('[data-name="Downloads"]');
      const secondFolder = source.locator('[data-name="Projects"]');
      await firstFolder.click();
      await secondFolder.click({ modifiers: ['Shift'] });
      await contextMenu(page, secondFolder);
      await page.getByRole('menuitem', { name: t('paneMenu.uploadToOtherPane') }).click();
      await expect(dialog(page)).toHaveAccessibleName(t('confirm.mergeFolderTitle'));
      await expect(dialog(page).getByRole('checkbox')).toBeVisible();
      await snap('merge-folder');
    },
  },
  about: {
    run: async ({ page, snap }) => {
      await menuItem(page, MENU.help, 'about');
      await expect(dialog(page)).toBeVisible();
      await snap('about');
    },
  },
  'site-manager': {
    run: async ({ page, t, snap }) => {
      await menuItem(page, MENU.bookmarks, 'manage-bookmarks');
      await expect(dialog(page)).toBeVisible();
      await snap('sites/list');
      const sort = dialog(page).locator('.site-manage-sort-trigger');
      await sort.click();
      await snap('sites/sort-menu');
      await sort.click();
      const more = dialog(page).locator('button[data-action="more-actions"]');
      await more.click();
      await snap('sites/more-menu');
      await more.click();
      const searchToggle = dialog(page).locator('button[data-action="toggle-search"]');
      await searchToggle.click();
      await snap('sites/search-open');
      await searchToggle.click();
      await dialog(page).locator('.site-manage-row.is-site').first().click();
      const color = dialog(page).getByRole('button', {
        name: t('siteManagerDialog.fields.color'),
        exact: true,
      });
      await color.click();
      await snap('sites/color-picker');
      await color.click();
      await dialog(page).locator('button[data-action="add-item"]').click();
      await dialog(page)
        .getByText(t('siteManagerDialog.advancedSettings'), { exact: true })
        .click();
      await dialog(page)
        .getByRole('button', { name: t('siteManagerDialog.fields.maxConnections'), exact: true })
        .click();
      await page
        .getByRole('option', { name: t('siteManagerDialog.connectionLimit.limited'), exact: true })
        .click();
      await dialog(page)
        .getByRole('spinbutton', { name: t('siteManagerDialog.connectionLimit.count') })
        .fill('1');
      await dialog(page).getByLabel(t('connectionBar.fields.port'), { exact: true }).fill('99999');
      await dialog(page)
        .getByRole('button', { name: t('common.save'), exact: true })
        .click();
      await expect(dialog(page)).toContainText(
        t('siteManagerDialog.validation.invalidConnections').replace(
          '{{max}}',
          String(MAX_SITE_CONNECTIONS),
        ),
      );
      await snap('sites/invalid-bookmark');
      await dialog(page)
        .getByRole('spinbutton', { name: t('siteManagerDialog.connectionLimit.count') })
        .fill('4');
      const protocol = dialog(page).locator('.protocol-select-trigger');
      for (const [index, name] of ['FTP', 'FTPS', 'SFTP', 'WebDAV'].entries()) {
        await protocol.click();
        await page.locator('.protocol-select-dropdown').getByText(name, { exact: true }).click();
        await snap(`sites/new-protocol-${index}`);
      }
      await dialog(page)
        .getByRole('button', { name: t('siteManagerDialog.fields.icon'), exact: true })
        .click();
      await snap('sites/icon-picker');
      await dialog(page)
        .getByRole('button', { name: t('siteManagerDialog.fields.icon'), exact: true })
        .click();
      await protocol.click();
      await page.locator('.protocol-select-dropdown').getByText('SFTP', { exact: true }).click();
      await dialog(page)
        .getByLabel(t('siteManagerDialog.fields.name'), { exact: true })
        .fill('Production');
      await dialog(page)
        .getByLabel(t('connectionBar.fields.address'), { exact: true })
        .fill('sftp.example.com');
      await dialog(page).getByLabel(t('connectionBar.fields.port'), { exact: true }).fill('22');
      await dialog(page).getByLabel(t('connectionBar.fields.user'), { exact: true }).fill('deploy');
      await dialog(page)
        .getByRole('button', { name: t('common.save'), exact: true })
        .click();
      await expect(dialog(page)).toHaveAccessibleName(t('siteManagerDialog.duplicateTitle'));
      await snap('sites/duplicate');
    },
  },
  'site-manager-narrow': {
    viewport: [480, 560],
    run: async ({ page, snap }) => {
      await menuItem(page, MENU.bookmarks, 'manage-bookmarks');
      await expect(dialog(page)).toBeVisible();
      await snap('sites/narrow-tree');
      await dialog(page).locator('.site-manage-row.is-site').first().click();
      await expect(dialog(page).locator('button[data-action="narrow-back"]')).toBeVisible();
      await snap('sites/narrow-inspector');
    },
  },
  'site-manager-folder': {
    search: 'folderAudit=1',
    run: async ({ page, t, snap }) => {
      await menuItem(page, MENU.bookmarks, 'manage-bookmarks');
      await expect(dialog(page)).toBeVisible();
      await dialog(page)
        .locator('.site-manage-list')
        .click({ position: { x: 40, y: 260 } });
      await expect(dialog(page)).toContainText(t('siteManagerDialog.selectItemHint'));
      await snap('sites/unselected');
      const folder = dialog(page).locator('.site-manage-row.is-folder').first();
      await folder.click();
      await snap('sites/folder-inspector');
      await folder.hover();
      await folder.locator('button[data-action="delete-folder"]').click();
      await expect(dialog(page)).toHaveAccessibleName(t('siteManagerDialog.deleteFolderTitle'));
      await snap('sites/delete-folder');
    },
  },
  'site-manager-context': {
    run: async ({ page, t, snap }) => {
      await menuItem(page, MENU.bookmarks, 'manage-bookmarks');
      await contextMenu(page, dialog(page).locator('.site-manage-row.is-site').first());
      await snap('sites/context-menu');
      await page.getByRole('menuitem', { name: t('paneMenu.delete'), exact: true }).click();
      await expect(dialog(page)).toHaveAccessibleName(t('siteManagerDialog.deleteBookmarkTitle'));
      await snap('sites/delete-bookmark');
    },
  },
  'local-paths-empty': {
    run: async ({ page, t, snap }) => {
      await menuItem(page, MENU.bookmarks, 'manage-local-paths');
      await expect(dialog(page)).toContainText(t('siteManager.emptyLocalPaths'));
      await snap('local-paths/empty');
    },
  },
  'local-paths': {
    search: 'localPathAudit=1',
    run: async ({ page, t, snap }) => {
      await menuItem(page, MENU.bookmarks, 'manage-local-paths');
      await expect(dialog(page)).toBeVisible();
      await snap('local-paths/list');
      await dialog(page)
        .locator('.site-manage-list')
        .click({ position: { x: 40, y: 260 } });
      await expect(dialog(page)).toContainText(t('siteManagerDialog.selectLocalPathHint'));
      await snap('local-paths/unselected');
      const folder = dialog(page)
        .locator('.site-manage-row.is-folder')
        .filter({ hasText: 'Projects' });
      await folder.click();
      await snap('local-paths/folder-inspector');
      await folder.hover();
      await folder.locator('button[data-action="delete-folder"]').click();
      await expect(dialog(page)).toHaveAccessibleName(t('siteManagerDialog.deleteFolderTitle'));
      await snap('local-paths/delete-folder');
      await dialog(page)
        .getByRole('button', { name: t('common.cancel'), exact: true })
        .click();
      const entry = dialog(page)
        .locator('.site-manage-row.is-site')
        .filter({ hasText: 'Downloads' });
      await contextMenu(page, entry);
      await page.getByRole('menuitem', { name: t('paneMenu.delete'), exact: true }).click();
      await expect(dialog(page)).toHaveAccessibleName(t('siteManagerDialog.deleteLocalPathTitle'));
      await snap('local-paths/delete-path');
      await dialog(page)
        .getByRole('button', { name: t('common.cancel'), exact: true })
        .click();
      await dialog(page).locator('button[data-action="add-item"]').click();
      await dialog(page)
        .getByRole('button', { name: t('common.save'), exact: true })
        .click();
      await expect(dialog(page)).toContainText(t('siteManagerDialog.validation.localPathRequired'));
      await snap('local-paths/invalid-path');
    },
  },
  prompts: {
    run: async ({ page, t, snap }) => {
      const remote = page.locator('.pane[data-side="b"]');
      const item = (key: string) =>
        page.locator('.context-menu .menu-item-label').getByText(t(key), { exact: true });
      for (const [name, key] of [
        ['new-folder', 'paneMenu.newFolder'],
        ['new-file', 'paneMenu.newFile'],
      ] as const) {
        await contextMenu(page, remote.locator('.pane-list').first());
        await item(key).click();
        await expect(dialog(page)).toBeVisible();
        await snap(`prompt/${name}`);
        await page.keyboard.press('Escape');
      }
      for (const [name, key] of [
        ['permissions', 'paneMenu.permissions'],
        ['move-to', 'paneMenu.moveTo'],
        ['delete', 'paneMenu.delete'],
      ] as const) {
        await contextMenu(page, remote.locator(ROW).nth(2));
        await item(key).click();
        await expect(dialog(page)).toBeVisible();
        await snap(`prompt/${name}`);
        await page.keyboard.press('Escape');
        await expect(dialog(page)).toHaveCount(0);
      }
      await contextMenu(page, remote.locator(ROW).nth(2));
      await item('paneMenu.openWith').click();
      await item('paneMenu.openWithSubmenu.other').click();
      await expect(dialog(page)).toBeVisible();
      await snap('prompt/open-with');
      await page.keyboard.press('Escape');
      await expect(dialog(page)).toHaveCount(0);
    },
  },
  log: {
    search: 'log=1',
    viewport: [1180, 740],
    run: async ({ page, t, snap }) => {
      await page
        .locator(`[data-tooltip="${t('viewToolbar.toggleLog')}"]`)
        .first()
        .click();
      await expect(page.locator('.log-line:not([aria-hidden])').first()).toBeVisible();
      await snap('log');
    },
  },
  'recovered-edits': {
    search: 'recoveredEdits=1',
    run: async ({ page, snap }) => {
      await expect(dialog(page)).toBeVisible();
      await snap('recovered-edits');
    },
  },
  'folder-properties': {
    run: async ({ page, t, snap }) => {
      const remote = page.locator('.pane[data-side="b"]');
      await page.evaluate(() => {
        window.api.session.folderStats = async () => ({
          ok: true,
          stats: {
            folders: 4,
            files: 27,
            totalBytes: 12_582_912,
            skippedLinks: 1,
            skippedUnreadable: 2,
            truncated: true,
          },
        });
      });
      await contextMenu(page, remote.locator(ROW).first());
      await page
        .locator('.context-menu .menu-item-label')
        .getByText(t('paneMenu.properties'), { exact: true })
        .click();
      await expect(page.locator('.modal-folder-properties')).toBeVisible();
      await expect(page.locator('[data-action="folder-properties-close"]')).toBeVisible();
      await snap('folder-properties');
      await page.locator('[data-action="folder-properties-close"]').click();
      await expect(page.locator('.modal-folder-properties')).toHaveCount(0);

      // Pending walk: audits counting state, cancelled state, and inline Stop calculating size.
      await page.evaluate(() => {
        window.api.session.folderStats = () => new Promise(() => {});
      });
      await contextMenu(page, remote.locator(ROW).first());
      await page
        .locator('.context-menu .menu-item-label')
        .getByText(t('paneMenu.properties'), { exact: true })
        .click();
      await expect(page.locator('[data-action="folder-properties-cancel"]')).toBeVisible();
      await snap('folder-properties/counting');
      await page.locator('[data-action="folder-properties-cancel"]').click();
      await expect(page.locator('[data-action="folder-properties-close"]')).toBeVisible();
      await snap('folder-properties/cancelled');
      await page.locator('[data-action="folder-properties-close"]').click();
      await expect(page.locator('.modal-folder-properties')).toHaveCount(0);

      await contextMenu(page, remote.locator(ROW).first());
      await page
        .locator('.context-menu .menu-item-label')
        .getByText(t('paneMenu.calculateSize'), { exact: true })
        .click();
      await contextMenu(page, remote.locator(ROW).first());
      await expect(page.locator('.context-menu')).toContainText(t('paneMenu.cancelCalculateSize'));
      await snap('context/cancel-calculate-size');
      await page.keyboard.press('Escape');
    },
  },
  'open-with-changed': {
    search: 'openWithChanged=1',
    run: async ({ page, t, snap }) => {
      const remote = page.locator('.pane[data-side="b"]');
      await contextMenu(page, remote.locator(ROW).nth(2));
      await page
        .locator('.context-menu .menu-item-label')
        .getByText(t('paneMenu.open'), { exact: true })
        .click();
      await expect
        .poll(async () => {
          await page.evaluate(() =>
            (window as Window & { __emitOpenWithChanged?: () => void }).__emitOpenWithChanged?.(),
          );
          const count = await page.locator('[role="alertdialog"]').count();
          if (count === 0) return '';
          return (await dialog(page).textContent()) ?? '';
        })
        .toContain(t('openWithChanged.title'));
      await snap('open-with-changed');
    },
  },
  'vault-unlock': {
    run: async ({ page, t, snap }) => {
      // Saving needs the vault; a locked one asks for it to be unlocked first.
      // Without Windows Hello: it would unlock at once, the save would be
      // refused again and the retries would never stop.
      await page.evaluate(() => {
        window.api.sites.save = async () => ({
          ok: false,
          errorCode: 'vaultLocked',
          error: 'vault is locked',
        });
        const status = window.api.vault.status;
        window.api.vault.status = async () => ({
          ...(await status()),
          locked: true,
          systemUnlockEnabled: false,
        });
      });
      await menuItem(page, MENU.bookmarks, 'manage-bookmarks');
      await dialog(page).locator('.site-manage-row.is-site').first().click();
      const nameInput = dialog(page).getByLabel(t('siteManagerDialog.fields.name'), {
        exact: true,
      });
      await nameInput.fill('Production 2');
      await dialog(page)
        .getByRole('button', { name: t('common.save'), exact: true })
        .click();
      await expect(page.locator('.modal-vault-unlock')).toBeVisible();
      await snap('vault-unlock');
    },
  },
  'drag-menu': {
    run: async ({ page, snap }) => {
      // Dropping with the right button asks whether to copy or move.
      const from = (await page.locator('.pane[data-side="a"]').locator(ROW).nth(2).boundingBox())!;
      const to = (await page.locator('.pane[data-side="b"]').locator('.pane-list').boundingBox())!;
      await page.mouse.move(from.x + 40, from.y + from.height / 2);
      await page.mouse.down({ button: 'right' });
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
      await page.mouse.up({ button: 'right' });
      await expect(page.locator('.context-menu')).toBeVisible();
      await snap('drag-menu');
    },
  },
  ...Object.fromEntries(
    (Object.keys(PROMPTS) as (keyof typeof PROMPTS)[]).map((prompt) => [
      `security-${prompt}`,
      { security: prompt, run: ({ snap }: Audit) => snap(`security/${prompt}`) },
    ]),
  ),
  ...Object.fromEntries(
    (['macos', 'linux'] as const).map((platform) => [
      `security-useSystemProtection-${platform}`,
      {
        platform,
        security: 'useSystemProtection' as const,
        run: async ({ page, t, snap }: Audit) => {
          await expect(page.locator('.security-confirmation')).toContainText(
            t(`securityConfirmation.operations.useSystemProtection.message_${platform}`),
          );
          await snap(`security/useSystemProtection-${platform}`);
        },
      },
    ]),
  ),
  'update-available': { search: 'update=available', run: ({ snap }) => snap('update/available') },
  'update-downloading': {
    search: 'update=downloading&percent=42',
    run: ({ snap }) => snap('update/downloading'),
  },
  'update-downloaded': {
    search: 'update=downloaded',
    run: ({ snap }) => snap('update/downloaded'),
  },
  'debug-logging': {
    search: 'extendedLogging=1',
    run: async ({ page, snap }) => {
      await expect(page.locator('.status-debug-indicator')).toBeVisible();
      await snap('debug-logging/status-bar');
      await page.locator('.status-debug-indicator').click();
      await expect(dialog(page)).toBeVisible();
      await snap('debug-logging/settings');
    },
  },
  'support-prompt': {
    search: 'support=1',
    run: async ({ page, snap }) => {
      await page.evaluate(() => {
        const store = (
          window as unknown as {
            transferStore: {
              setTransfersStore: (
                _updater: (_prev: Record<string, Record<string, unknown>>) => unknown,
              ) => void;
            };
          }
        ).transferStore;
        store.setTransfersStore((prev) =>
          Object.fromEntries(
            Object.entries(prev).map(([id, row]) => [id, { ...row, status: 'done' }]),
          ),
        );
      });
      await expect(page.locator('[data-testid="status-support-prompt"]')).toBeVisible();
      await snap('support-prompt/status-bar');
    },
  },
  'quit-requested': {
    search: 'tray=quitRequested',
    run: async ({ page, snap }) => {
      await expect(dialog(page)).toBeVisible();
      await snap('quit-requested');
    },
  },
};

const outDir = new URL('../../test-results/i18n-audit/findings/', import.meta.url);

for (const language of languages) {
  test.describe(language, () => {
    for (const [screen, { search, viewport, security, platform, run }] of Object.entries(SCREENS)) {
      test(screen, async ({ page }) => {
        if (platform) {
          await page.addInitScript((os) => {
            Object.defineProperty(navigator, 'userAgent', {
              value: os === 'macos' ? 'Macintosh; Mac OS X' : 'Linux',
            });
          }, platform);
        }
        if (viewport) await page.setViewportSize({ width: viewport[0], height: viewport[1] });
        if (security) await openSecurity(page, language, security);
        else await open(page, language, search);
        const t = translator(language);
        const dir = new URL(`${language}/`, outDir);
        mkdirSync(dir, { recursive: true });
        const snap = async (name: string) => {
          // Let menus, dialogs and fonts settle before measuring.
          await page.evaluate(
            () =>
              new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
          );
          await page.waitForTimeout(150);
          const problems: LayoutProblem[] = await page.evaluate(auditLayout, {
            keys: allKeys,
            pseudo: language === 'pseudo' ? { open: PSEUDO_OPEN, close: PSEUDO_CLOSE } : null,
            data: FIXTURE_DATA,
          });
          // Which strings this state shows: a string no state shows is a
          // screen the audit does not reach (i18nAuditSummary.ts).
          const shown = language === 'pseudo' ? await page.evaluate(shownKeys, NEEDLES) : [];
          const file = name.replace(/\//g, '__');
          writeFileSync(
            new URL(`${file}.json`, dir),
            JSON.stringify(
              { language, state: name, viewport: page.viewportSize(), problems, shown },
              null,
              2,
            ),
          );
          if (problems.length === 0) return;
          // Outline each problem on the screenshot so it can be found at a glance.
          await page.evaluate(
            (rects) => {
              for (const { x, y, width, height } of rects) {
                const mark = document.createElement('div');
                mark.className = 'i18n-audit-mark';
                mark.style.cssText = `position:fixed;left:${x - 2}px;top:${y - 2}px;width:${width + 4}px;height:${height + 4}px;outline:2px solid #ff00aa;z-index:2147483647;pointer-events:none`;
                document.body.append(mark);
              }
            },
            problems.map((problem) => problem.rect),
          );
          await page.screenshot({ path: fileURLToPath(new URL(`${file}.png`, dir)) });
          await page.evaluate(() =>
            document.querySelectorAll('.i18n-audit-mark').forEach((mark) => mark.remove()),
          );
        };
        await run({ page, t, snap });
      });
    }
  });
}
