import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';

const localesUrl = new URL('../../src/i18n/locales/', import.meta.url);
const languages = readdirSync(localesUrl)
  .filter((file) => file.endsWith('.json'))
  .map((file) => file.slice(0, -'.json'.length));

async function openManageBookmarks(page: Page, bookmarksLabel: string, manageLabel: string) {
  const bookmarksMenu = page.locator('.menu-bar-trigger[data-menu="bookmarks"]');
  if (await bookmarksMenu.isVisible()) {
    await page.getByRole('menuitem', { name: bookmarksLabel, exact: true }).click();
    await page.getByRole('menuitem', { name: manageLabel }).click();
  } else {
    await page.evaluate(() =>
      (
        window as unknown as { triggerAppMenuAction: (_actionId: string) => void }
      ).triggerAppMenuAction('manage-bookmarks'),
    );
  }
}

test('bookmark names retain descenders inside the clipping box', async ({ page }) => {
  await page.goto('/test/visual/visual.html?lang=en');
  await expect(page.locator('.pane-list').first()).toBeVisible();
  await openManageBookmarks(page, 'Bookmarks', 'Manage Bookmarks…');
  await page.evaluate(() => document.fonts.ready);
  const name = page.locator('.site-name').filter({ hasText: /^Staging$/ });
  const row = page.locator('.site-manage-row').filter({ has: name });
  for (const scale of [1, 1.5, 2]) {
    await page.locator('.modal-site-manager').evaluate((element, zoom) => {
      (element as HTMLElement).style.zoom = String(zoom);
    }, scale);
    await name.evaluate((element) => {
      element.style.overflow = '';
    });
    const clipped = await row.screenshot({ animations: 'disabled' });
    await name.evaluate((element) => {
      element.style.overflow = 'visible';
    });
    expect(clipped, `No text pixels should be clipped at scale ${scale}`).toEqual(
      await row.screenshot({ animations: 'disabled' }),
    );
  }
});

test('narrow SFTP inspector with SSH key enabled fits without a micro-scroll', async ({ page }) => {
  await page.setViewportSize({ width: 520, height: 600 });
  await page.goto('/test/visual/visual.html?lang=en');
  await expect(page.locator('.pane-list').first()).toBeVisible();
  await openManageBookmarks(page, 'Bookmarks', 'Manage Bookmarks…');
  const dialog = page.getByRole('dialog');
  await dialog.locator('.site-manage-row.is-site').first().click();
  await expect(dialog.locator('button[data-action="narrow-back"]')).toBeVisible();
  const keyCheckbox = dialog.getByRole('checkbox', { name: 'Log in with SSH key' });
  if (!(await keyCheckbox.isChecked())) await keyCheckbox.check();
  // Ensure Advanced settings is collapsed (default state for bookmarks without overrides).
  const advanced = dialog.locator('details.site-advanced');
  if (await advanced.evaluate((el) => (el as HTMLDetailsElement).open)) {
    await advanced.locator('summary').click();
  }
  const overflow = await dialog
    .locator('.bm-inspector-scroll')
    .evaluate((el) => el.scrollHeight - el.clientHeight);
  expect(overflow).toBeLessThanOrEqual(0);
});

/* The smallest window at 150% interface scale is 480 / 1.5 CSS pixels wide.
   The bookmark toolbar and the header Servers | Local Paths switcher still fit
   without overflow in every language. */
for (const language of languages) {
  test(`bookmark toolbar fits the narrowest scaled window (${language})`, async ({ page }) => {
    const locale = JSON.parse(readFileSync(new URL(`${language}.json`, localesUrl), 'utf8'));
    await page.goto(`/test/visual/visual.html?lang=${language}`);
    await expect(page.locator('html')).toHaveAttribute('lang', language);
    await expect(page.locator('.pane-list').first()).toBeVisible();
    await openManageBookmarks(page, locale.menu.bookmarks.title, locale.menu.file.manageBookmarks);
    const toolbar = page.locator('.site-manage-toolbar');
    await expect(toolbar).toBeVisible();
    await page.setViewportSize({ width: 320, height: 347 });
    await page.evaluate(() => document.fonts.ready);
    const overflow = await toolbar.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return Math.max(
        ...[...element.querySelectorAll('button, input')].map((control) => {
          const own = control.getBoundingClientRect();
          return Math.max(own.right - box.right, box.left - own.left);
        }),
      );
    });
    expect(overflow).toBeLessThanOrEqual(0.5);

    const scopeOverflow = await page.locator('.bm-scope-switch').evaluate((tabs) => {
      const box = tabs.getBoundingClientRect();
      return Math.max(
        ...[...tabs.querySelectorAll('button')].map((button) => {
          const own = button.getBoundingClientRect();
          return Math.max(own.right - box.right, box.left - own.left);
        }),
      );
    });
    expect(scopeOverflow).toBeLessThanOrEqual(0.5);
  });
}
