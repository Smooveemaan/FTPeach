import { expect, test, type Page } from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildChangelog } from '../../scripts/site/changelog.ts';
import { buildGuide, GUIDE_PAGES } from '../../scripts/site/guide.ts';

const root = path.resolve(import.meta.dirname, '../..');
let output: string;

test('Compare stays readable, navigable and themed without a screenshot viewer', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await serveGuide(page);
  await page.goto('https://guide.test/compare.html');
  await expect(page.locator('h1')).toHaveText('FTPeach vs FileZilla vs WinSCP');
  for (const width of [320, 390, 768, 1000, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(
      page.locator(
        width > 1040 ? '.site-header .nav a[aria-current="page"]' : '.site-header .burger',
      ),
    ).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    const table = page.getByRole('region', { name: 'Client capability comparison' });
    // Every client's answer is readable without scrolling sideways; on a phone each row is a card.
    expect(await table.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    for (const client of ['FTPeach', 'FileZilla Client', 'WinSCP'])
      await expect(table.locator(`td[data-label="${client}"]`).first()).toBeVisible();
  }
  await page.getByRole('button', { name: 'Switch to light theme' }).click();
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(246, 244, 240)');
  await page.locator('.site-header .nav a[href="guide/index.html"]').click();
  await expect(page.locator('h1')).toBeVisible();
  await page.locator('.site-header .nav a[href="../compare.html"]').click();
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(246, 244, 240)');
  expect(errors).toEqual([]);
});

test('Changelog renders released versions without Unreleased and stays readable at every width', async ({
  page,
  browser,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await serveGuide(page);
  await page.goto('https://guide.test/changelog.html');
  await expect(page.locator('h1')).toHaveText('Changelog');
  await expect(page.locator('.release').first().locator('.release-badge')).toHaveText('Latest');
  expect(await page.locator('body').innerText()).not.toMatch(/\bUnreleased\b/i);

  for (const width of [320, 390, 768, 1040, 1041, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(
      page.locator(
        width > 1040 ? '.site-header .nav a[aria-current="page"]' : '.site-header .burger',
      ),
    ).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }

  // On wide screens each release places its version column beside the changes; on narrow screens it stacks.
  await page.setViewportSize({ width: 1440, height: 900 });
  const firstRelease = page.locator('.release').first();
  const desktopHead = (await firstRelease.locator('.release-head').boundingBox())!;
  const desktopBody = (await firstRelease.locator('.release-body').boundingBox())!;
  expect(desktopHead.x + desktopHead.width).toBeLessThanOrEqual(desktopBody.x);

  await page.setViewportSize({ width: 390, height: 844 });
  const mobileHead = (await firstRelease.locator('.release-head').boundingBox())!;
  const mobileBody = (await firstRelease.locator('.release-body').boundingBox())!;
  expect(mobileHead.y + mobileHead.height).toBeLessThanOrEqual(mobileBody.y);

  // Version headings link directly to their section anchors.
  await page.locator('.release h2 a[href="#v0.7.0"]').click();
  await expect(page).toHaveURL(/#v0\.7\.0$/);

  // Theme choice persists across Changelog and other site pages.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: 'Switch to light theme' }).click();
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(246, 244, 240)');
  await page.locator('.site-header .nav a[href="compare.html"]').click();
  await expect(page.locator('h1')).toHaveText('FTPeach vs FileZilla vs WinSCP');
  await page.locator('.site-header .nav a[href="changelog.html"]').click();
  await expect(page.locator('h1')).toHaveText('Changelog');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(246, 244, 240)');
  expect(errors).toEqual([]);

  // Without JavaScript, every release stays visible and readable.
  const noJsContext = await browser.newContext({ javaScriptEnabled: false });
  const noJsPage = await noJsContext.newPage();
  try {
    await serveGuide(noJsPage);
    await noJsPage.goto('https://guide.test/changelog.html');
    await expect(noJsPage.locator('.release').first()).toBeVisible();
  } finally {
    await noJsContext.close();
  }
});

test.beforeAll(async () => {
  output = await mkdtemp(path.join(os.tmpdir(), 'ftpeach-guide-browser-'));
  await buildGuide(root, output);
  await buildChangelog(root, output);
});
test.afterAll(async () => {
  await rm(output, { recursive: true, force: true });
});

async function serveGuide(page: Page) {
  await page.route('https://guide.test/**', async (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    const file =
      name === 'changelog.html' || name.startsWith('guide/') || name.startsWith('images/guide/')
        ? path.join(output, name)
        : name === 'icon.png'
          ? path.join(root, 'assets/images/icon.png')
          : name === 'favicon.ico'
            ? path.join(root, 'public/favicon.ico')
            : path.join(root, 'site', name);
    const contentType = name.endsWith('.html')
      ? 'text/html'
      : name.endsWith('.css')
        ? 'text/css'
        : name.endsWith('.js')
          ? 'text/javascript'
          : name.endsWith('.woff2')
            ? 'font/woff2'
            : 'image/png';
    await route.fulfill({ contentType, body: await readFile(file) });
  });
}

for (const colorScheme of ['light', 'dark'] as const) {
  for (const width of [320, 768, 1440]) {
    test.describe(`${colorScheme}, ${width}px, without JavaScript`, () => {
      test.use({ colorScheme, javaScriptEnabled: false, viewport: { width, height: 900 } });
      test('all guide pages fit and use the system theme and shared fonts', async ({ page }) => {
        await serveGuide(page);
        for (const entry of GUIDE_PAGES) {
          await page.goto(`https://guide.test/guide/${entry.slug}.html`);
          await page.evaluate(() => document.fonts.ready);
          await expect(page.locator('h1')).toBeVisible();
          expect(
            await page
              .locator('article img')
              .evaluateAll((images) =>
                images.every(
                  (image) =>
                    (image as HTMLImageElement).complete &&
                    (image as HTMLImageElement).naturalWidth > 0,
                ),
              ),
          ).toBe(true);
          await expect(
            page.locator('nav[aria-label="User guide"] a[aria-current="page"]'),
          ).toHaveAttribute('href', `${entry.slug}.html`);
          await expect(page.locator('body')).toHaveCSS(
            'background-color',
            colorScheme === 'dark' ? 'rgb(17, 16, 14)' : 'rgb(246, 244, 240)',
          );
          const layout = await page.evaluate(() => ({
            width: document.documentElement.scrollWidth,
            fonts: document.fonts.check('18px "Albert Sans"'),
            boxes: [
              ...document.querySelectorAll('.site-header a, .guide-sidebar, .guide-content'),
            ].map((node) => {
              const box = node.getBoundingClientRect();
              return { left: box.left, right: box.right };
            }),
          }));
          expect(layout.width).toBeLessThanOrEqual(width);
          expect(layout.fonts).toBe(true);
          for (const box of layout.boxes) {
            expect(box.left).toBeGreaterThanOrEqual(0);
            expect(box.right).toBeLessThanOrEqual(width);
          }
        }
      });
    });
  }
}

test('table columns keep short words whole at desktop and mobile widths', async ({ page }) => {
  await serveGuide(page);
  for (const width of [320, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('https://guide.test/guide/ftp.html');
    await page.evaluate(() => document.fonts.ready);
    for (const word of ['Mode', 'Passive', 'Active']) {
      const cell = page.locator('th, td').filter({ hasText: new RegExp(`^${word}$`) });
      const lines = await cell.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getClientRects().length;
      });
      expect(lines, `${word} at ${width}px`).toBe(1);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
});

test('mobile readers reach the introduction before expanding navigation', async ({ page }) => {
  await serveGuide(page);
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('https://guide.test/guide/getting-started.html');
    await page.evaluate(() => document.fonts.ready);
    const intro = page.locator('article > p').first();
    expect((await intro.boundingBox())!.y).toBeLessThan(400);
    await expect(page.locator('.guide-chapters')).not.toHaveAttribute('open');
    await expect(page.locator('.guide-toc')).not.toHaveAttribute('open');
    await page.getByText('Guide chapters', { exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('navigation', { name: 'User guide' })).toBeVisible();
    await page.getByRole('link', { name: 'Troubleshooting', exact: true }).first().click();
    await expect(page.locator('h1')).toHaveText('Troubleshooting');
  }
});

test('desktop guide chapters and page contents stay open without collapse toggles', async ({
  page,
}) => {
  await serveGuide(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('https://guide.test/guide/getting-started.html');
  for (const selector of ['.guide-chapters', '.guide-toc']) {
    await expect(page.locator(selector)).toHaveAttribute('open');
    const summary = page.locator(`${selector} > summary`);
    expect(await summary.evaluate((node) => getComputedStyle(node, '::after').display)).toBe(
      'none',
    );
    expect(await summary.evaluate((node) => getComputedStyle(node).pointerEvents)).toBe('none');
  }
});

test('chapters are open without JavaScript and scroll in a short desktop window', async ({
  browser,
}) => {
  const context = await browser.newContext({
    javaScriptEnabled: false,
    viewport: { width: 1280, height: 600 },
  });
  const page = await context.newPage();
  try {
    await serveGuide(page);
    await page.goto('https://guide.test/guide/sftp.html');
    // The lists arrive open, so nothing needs a script to be read.
    await expect(page.locator('.guide-chapters')).toHaveAttribute('open');
    await page.evaluate(() => scrollTo(0, 1000));
    const sidebar = page.locator('.guide-sidebar');
    const box = (await sidebar.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(600);
    await sidebar.getByRole('link', { name: 'Troubleshooting', exact: true }).click();
    await expect(page).toHaveURL(/troubleshooting.html$/);
  } finally {
    await context.close();
  }
});

test('the shared header keeps its actions reachable on narrow screens', async ({ page }) => {
  await serveGuide(page);
  await page.goto('https://guide.test/guide/index.html');
  for (const width of [320, 375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const header = page.locator('.site-header');
    await expect(header.getByRole('link', { name: 'Donate' })).toBeVisible();
    await expect(header.getByRole('button', { name: 'Switch to light theme' })).toBeVisible();
    if (width > 1040) {
      await expect(header.locator('.nav').getByRole('link', { name: 'Compare' })).toBeVisible();
      await expect(header.locator('.nav').getByRole('link', { name: 'Changelog' })).toBeVisible();
    } else {
      // Narrow screens fold the page links into the menu.
      await header.getByRole('button', { name: 'Menu' }).click();
      const menu = header.locator('.menu');
      for (const name of ['Home', 'Download', 'User guide', 'Compare', 'Changelog'])
        await expect(menu.getByRole('link', { name })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
    }
    const boxes = await header.locator('.wrap > *').evaluateAll((elements) =>
      elements
        .map((element) => element.getBoundingClientRect())
        .filter((box) => box.width > 0)
        .map((box) => ({ left: box.left, right: box.right, top: box.top, bottom: box.bottom })),
    );
    for (let index = 0; index < boxes.length; index++) {
      const box = boxes[index]!;
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(width);
      for (const other of boxes.slice(index + 1))
        expect(
          box.right <= other.left ||
            other.right <= box.left ||
            box.bottom <= other.top ||
            other.bottom <= box.top,
        ).toBe(true);
    }
  }
});

test('screenshots enlarge without leaving the guide and restore reading position', async ({
  page,
}) => {
  await serveGuide(page);
  await page.goto('https://guide.test/guide/getting-started.html');
  const thumbnail = page.locator('article a:has(> img)').nth(1);
  const viewer = page.getByRole('dialog', { name: 'Enlarged screenshot' });
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await thumbnail.scrollIntoViewIfNeeded();
    await thumbnail.focus();
    const position = await page.evaluate(() => scrollY);
    const url = page.url();
    await page.keyboard.press('Enter');
    await expect(viewer).toBeVisible();
    await expect(viewer.locator('img')).toHaveAttribute('src', /images\/guide\/connection.png$/);
    await expect(viewer.getByRole('button', { name: 'Close screenshot' })).toBeFocused();
    const bounds = await viewer.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    if (width < 600) {
      const stage = viewer.locator('.guide-image-stage');
      expect(await stage.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
      await stage.evaluate((node) => {
        node.scrollLeft = 100;
      });
      expect(await stage.evaluate((node) => node.scrollLeft)).toBe(100);
    } else {
      expect(
        await viewer
          .locator('.guide-image-stage')
          .evaluate((node) => node.scrollHeight <= node.clientHeight),
      ).toBe(true);
      expect((await viewer.locator('img').boundingBox())!.width).toBeGreaterThan(
        (await thumbnail.locator('img:visible').boundingBox())!.width,
      );
    }
    await page.keyboard.press('Escape');
    await expect(viewer).not.toBeVisible();
    await expect(thumbnail).toBeFocused();
    expect(page.url()).toBe(url);
    expect(await page.evaluate(() => scrollY)).toBe(position);
    await thumbnail.click();
    await viewer.getByRole('button', { name: 'Close screenshot' }).click();
    await expect(viewer).not.toBeVisible();
    await thumbnail.click();
    await page.mouse.click(2, 2);
    await expect(viewer).not.toBeVisible();
    expect(page.url()).toBe(url);
    expect(await page.evaluate(() => scrollY)).toBe(position);
  }
  // The light theme shows and enlarges the light screenshot, which loaded with the page.
  await page.getByRole('button', { name: 'Switch to light theme' }).click();
  await expect(thumbnail.locator('img:visible')).toHaveAttribute('src', /connection-light\.png$/);
  expect(
    await thumbnail.locator('img:visible').evaluate((img: HTMLImageElement) => img.complete),
  ).toBe(true);
  await thumbnail.click();
  await expect(viewer.locator('img')).toHaveAttribute(
    'src',
    /images\/guide\/connection-light\.png$/,
  );
});

test('shortcut switcher filters inline keys and table columns and persists across pages', async ({
  page,
  browser,
}) => {
  await serveGuide(page);
  await page.goto('https://guide.test/guide/interface.html');
  const switcher = page.getByRole('group', { name: 'Shortcuts for' });
  await expect(switcher).toBeVisible();
  const macBtn = switcher.getByRole('button', { name: 'macOS' });
  const pcBtn = switcher.getByRole('button', { name: 'Win / Linux' });
  await macBtn.click();
  await expect(page.locator('html')).toHaveAttribute('data-os', 'mac');
  await expect(macBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(pcBtn).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.shortcut-mac').first()).toBeVisible();
  await expect(page.locator('.shortcut-pc').first()).toBeHidden();
  await expect(page.locator('.shortcut-table thead th').nth(2)).toBeVisible();
  await expect(page.locator('.shortcut-table thead th').nth(1)).toBeHidden();
  await page.setViewportSize({ width: 320, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);

  await page.goto('https://guide.test/guide/transfers.html');
  await expect(page.locator('html')).toHaveAttribute('data-os', 'mac');
  await expect(page.locator('.shortcut-mac').first()).toBeVisible();
  await expect(page.locator('.shortcut-pc').first()).toBeHidden();

  // The switcher stays visible on every guide page so the sidebar never jumps while reading.
  await page.goto('https://guide.test/guide/getting-started.html');
  await expect(page.getByRole('group', { name: 'Shortcuts for' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'macOS' })).toHaveAttribute('aria-pressed', 'true');

  // Without JavaScript, both platforms stay readable and the interactive switcher stays hidden.
  const noJsContext = await browser.newContext({ javaScriptEnabled: false });
  const noJsPage = await noJsContext.newPage();
  try {
    await serveGuide(noJsPage);
    await noJsPage.goto('https://guide.test/guide/interface.html');
    await expect(noJsPage.locator('.guide-os')).toBeHidden();
    await expect(noJsPage.locator('.shortcut-pc').first()).toBeVisible();
    await expect(noJsPage.locator('.shortcut-mac').first()).toBeVisible();
    await expect(noJsPage.locator('.shortcut-table thead th').nth(1)).toBeVisible();
    await expect(noJsPage.locator('.shortcut-table thead th').nth(2)).toBeVisible();
  } finally {
    await noJsContext.close();
  }
});

test('theme choice persists between guide pages and keyboard links reach sections', async ({
  page,
}) => {
  await serveGuide(page);
  await page.goto('https://guide.test/guide/index.html');
  await page.getByRole('button', { name: 'Switch to light theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page
    .getByRole('navigation', { name: 'User guide', exact: true })
    .getByRole('link', { name: 'Transfers and files' })
    .click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  const link = page
    .getByRole('navigation', { name: 'On this page' })
    .getByRole('link', { name: 'Interrupted downloads' });
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#interrupted-downloads$/);
  expect(
    await page
      .locator('#interrupted-downloads')
      .evaluate((node) => node.getBoundingClientRect().top),
  ).toBeGreaterThanOrEqual(68);
});
