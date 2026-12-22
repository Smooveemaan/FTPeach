import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readdirSync } from 'node:fs';

const languages = readdirSync(new URL('../../src/i18n/locales/', import.meta.url))
  .filter((file) => file.endsWith('.json'))
  .map((file) => file.slice(0, -'.json'.length));

async function open(page: Page, language: string, search: string) {
  await page.goto(`/test/visual/visual.html?lang=${language}&${search}`);
  await expect(page.locator('html')).toHaveAttribute('lang', language);
  await expect(page.locator('.status-transfers')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

/* The harness always has a transfer running. Pane counts live in each pane's
   own summary bar, and in the narrowest window whatever an update needs — its
   version and its action or progress — still fits whole, in every language. */
for (const language of languages) {
  test(`narrow status bar keeps the update whole during a transfer (${language})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 480, height: 520 });
    for (const update of ['available', 'downloading&percent=42', 'downloaded']) {
      await open(page, language, `update=${update}`);
      const status = page.locator('.status-update');
      await expect(status).toBeVisible();
      await expect(page.locator('.status-right > span')).toHaveCount(0);
      const cut = await status.evaluate((element) => {
        const bar = element.closest('.status-bar')!.getBoundingClientRect();
        const left = element.closest('.status-left')!.getBoundingClientRect();
        const own = element.getBoundingClientRect();
        return Math.max(own.right - Math.min(bar.right, left.right), left.left - own.left);
      });
      expect(cut, update).toBeLessThanOrEqual(0.5);
    }
  });
}

test('pane summary stays visible in both wide and narrow windows during a transfer', async ({
  page,
}) => {
  await open(page, 'en', 'update=available');
  await expect(page.locator('.status-right > span')).toHaveCount(0);
  await expect(page.locator('.pane[data-side="a"] .pane-summary')).toBeVisible();

  await page.setViewportSize({ width: 480, height: 520 });
  await expect(page.locator('.pane[data-side="a"] .pane-summary')).toBeVisible();
});

test('quiet support prompt waits until transfers finish, yields when narrow, and dismisses cleanly', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await open(page, 'en', 'support=1');

  const prompt = page.locator('[data-testid="status-support-prompt"]');
  // Never visible while transfers are still active.
  await expect(prompt).toHaveCount(0);

  // Settle all active transfers to done -> queue becomes idle -> prompt appears.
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
      Object.fromEntries(Object.entries(prev).map(([id, row]) => [id, { ...row, status: 'done' }])),
    );
  });
  await expect(prompt).toBeVisible();

  const wideCut = await prompt.evaluate((el) => {
    const bar = el.closest('.status-bar')!.getBoundingClientRect();
    const own = el.getBoundingClientRect();
    return own.right - bar.right;
  });
  expect(wideCut).toBeLessThanOrEqual(0);

  // Narrow window yields the support prompt instead of clipping the bar, then restores it when widened.
  await page.setViewportSize({ width: 480, height: 520 });
  await expect(prompt).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(prompt).toBeVisible();

  // Clicking dismiss hides it permanently.
  await prompt.locator('[data-action="support-prompt-dismiss"]').click();
  await expect(prompt).toHaveCount(0);
});
