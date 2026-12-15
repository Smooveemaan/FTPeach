import { expect, test, type Page } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fillPage, resolveSiteSource } from '../../scripts/site/build.ts';
import { COLOR_SCHEMES } from '../../src/shared/appearance.ts';

const root = path.resolve(import.meta.dirname, '../..');
const paletteIds = (
  JSON.parse(await readFile(path.join(root, 'site/images/palettes/index.json'), 'utf8')) as Array<{
    id: string;
  }>
).map((item) => item.id);
const html = fillPage(
  await readFile(path.join(root, 'site/index.html'), 'utf8'),
  {
    tag_name: 'v0.7.0',
    assets: [
      {
        name: 'FTPeach_0.7.0_x64-setup.exe',
        browser_download_url: 'https://example.com/FTPeach_0.7.0_x64-setup.exe',
      },
      {
        name: 'FTPeach_0.7.0_x64-portable.zip',
        browser_download_url: 'https://example.com/FTPeach_0.7.0_x64-portable.zip',
      },
      {
        name: 'FTPeach_0.7.0_universal.dmg',
        browser_download_url: 'https://example.com/FTPeach_0.7.0_universal.dmg',
      },
      {
        name: 'FTPeach_0.7.0_amd64.AppImage',
        browser_download_url: 'https://example.com/FTPeach_0.7.0_amd64.AppImage',
      },
      {
        name: 'FTPeach_0.7.0_amd64.deb',
        browser_download_url: 'https://example.com/FTPeach_0.7.0_amd64.deb',
      },
    ],
  },
  { stars: 10, downloads: 0 },
);

function resolveSiteAsset(name: string): { file: string; type: string } {
  const file = resolveSiteSource(name);
  const type = name.endsWith('.js')
    ? 'text/javascript'
    : name.endsWith('.css')
      ? 'text/css'
      : name.endsWith('.woff2')
        ? 'font/woff2'
        : name.endsWith('.webp')
          ? 'image/webp'
          : name.endsWith('.mp4')
            ? 'video/mp4'
            : 'image/png';
  return { file, type };
}

/** Serves the built site over loopback HTTP so real browser caches and media pipelines run. */
async function serveSite(onRequest?: (_pathname: string) => void) {
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    onRequest?.(pathname);
    const name = pathname.slice(1);
    if (name === '') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(html);
      return;
    }
    const { file, type } = resolveSiteAsset(name);
    const body = await readFile(path.join(root, file));
    const cacheHeaders = type.startsWith('image/')
      ? { 'cache-control': 'public, max-age=3600' }
      : {};
    const range = req.headers.range;
    const match = range && /^bytes=(\d+)-(\d*)$/.exec(range);
    if (match) {
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1;
      const chunk = body.subarray(start, end + 1);
      res.writeHead(206, {
        'content-type': type,
        ...cacheHeaders,
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/${body.length}`,
        'content-length': chunk.length,
      });
      res.end(chunk);
      return;
    }
    res.writeHead(200, {
      'content-type': type,
      ...cacheHeaders,
      'accept-ranges': 'bytes',
      'content-length': body.length,
    });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** `routes` adds the test's own routes before the page opens; Playwright tries the latest route first. */
async function openSite(page: Page, routes?: () => Promise<unknown>) {
  await page.route('https://preview.test/**', async (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (name === '') {
      await route.fulfill({ contentType: 'text/html', body: html });
      return;
    }
    const { file, type } = resolveSiteAsset(name);
    await route.fulfill({
      contentType: type,
      ...(type.startsWith('image/')
        ? { headers: { 'cache-control': 'public, max-age=3600' } }
        : {}),
      body: await readFile(path.join(root, file)),
    });
  });
  await routes?.();
  await page.goto('https://preview.test/');
  await page.locator('#themes').scrollIntoViewIfNeeded();
  await expect(page.locator('.palette-preview > img')).toBeVisible();
}

for (const width of [320, 390, 768, 1440]) {
  test(`palette controls fit at ${width}px and work with keyboard`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await openSite(page);
    await expect(page.locator('.palette-options')).toHaveCount(0);
    const bounds = await page
      // Every preview control matches the compact 36 px desktop bar and stays within the viewport.
      .locator('#themes [data-mode]:visible, #themes [data-palette-step], .palette-preview')
      .evaluateAll((nodes) =>
        nodes.map((node) => {
          const r = node.getBoundingClientRect();
          return { left: r.left, right: r.right, height: r.height };
        }),
      );
    for (const r of bounds) {
      expect(r.left).toBeGreaterThanOrEqual(0);
      expect(r.right).toBeLessThanOrEqual(width);
      expect(r.height).toBeGreaterThanOrEqual(36);
    }
    if (width >= 1440) {
      const toolbarBoxes = await page.evaluate(() => ({
        swatches: document.querySelector('.swatches')!.getBoundingClientRect(),
        caption: document.querySelector('.palette-caption')!.getBoundingClientRect(),
        controls: document.querySelector('.palette-controls')!.getBoundingClientRect(),
      }));
      expect(toolbarBoxes.caption.left).toBeGreaterThanOrEqual(toolbarBoxes.swatches.right);
      expect(toolbarBoxes.caption.right).toBeLessThanOrEqual(toolbarBoxes.controls.left);
    }
    const rose = page.getByRole('button', { name: 'Previous color scheme' });
    await rose.focus();
    await page.keyboard.press('Space');
    await expect(page.locator('#palette-name')).toHaveText('Rose');
    await expect(page.locator('.palette-preview > img')).toHaveCount(1);
    await page.locator('#themes').screenshot({ path: info.outputPath('themes.png') });
  });
}

test('swatch colors preserve their hue in dark mode without polar oklch drift', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await openSite(page);
  const rgb = await page.evaluate(() => {
    const sample = (id: string) => {
      const bg = getComputedStyle(
        document.querySelector(`.swatch[data-palette="${id}"]`)!,
      ).backgroundColor;
      const canvas = Object.assign(document.createElement('canvas'), { width: 1, height: 1 });
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0] = ctx.getImageData(0, 0, 1, 1).data;
      return { r, g, b };
    };
    return { ocean: sample('ocean'), bluebell: sample('bluebell') };
  });
  expect(rgb.ocean.b).toBeGreaterThan(rgb.ocean.r + 30);
  expect(rgb.ocean.b).toBeGreaterThan(rgb.ocean.g);
  expect(rgb.bluebell.b).toBeGreaterThan(rgb.bluebell.r + 30);
  expect(rgb.bluebell.b).toBeGreaterThan(rgb.bluebell.g);
});

for (const mode of ['dark', 'light'] as const) {
  test(`all palette previews load in ${mode}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: mode, reducedMotion: 'reduce' });
    await openSite(page);
    expect(paletteIds).toHaveLength(COLOR_SCHEMES.length);
    for (const [index, id] of paletteIds.entries()) {
      if (index > 0) await page.getByRole('button', { name: 'Next color scheme' }).click();
      if (id === 'amber') await expect(page.locator('#palette-name')).toHaveText('Amber');
      await expect(page.locator('.palette-preview > img').last()).toHaveAttribute(
        'src',
        `palettes/${id}-${mode}.webp`,
      );
      await expect
        .poll(() =>
          page
            .locator('.palette-preview > img')
            .last()
            .evaluate((img: HTMLImageElement) => img.naturalWidth),
        )
        .toBeGreaterThan(2000);
    }
  });
}

test('the preview appearance switches independently while the header switch syncs both', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await openSite(page);
  await page.getByRole('button', { name: 'Next color scheme' }).click();
  const lightBtn = page.locator('.palette-modes [data-mode="light"]');
  const darkBtn = page.locator('.palette-modes [data-mode="dark"]');
  await expect(lightBtn).toBeVisible();
  await expect(darkBtn).toBeVisible();
  await expect(darkBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(lightBtn).toHaveAttribute('aria-pressed', 'false');

  // Switching preview appearance does not change the site theme.
  await lightBtn.click();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'light');
  await expect(lightBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(darkBtn).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.palette-preview > img').last()).toHaveAttribute(
    'src',
    'palettes/onyx-light.webp',
  );

  // Switching the whole site from the header also brings the preview back in step.
  for (const appearance of ['light', 'dark'] as const) {
    const opposite = appearance === 'light' ? 'dark' : 'light';
    await page.getByRole('button', { name: 'Switch to ' + appearance + ' theme' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', appearance);
    await expect(page.locator('.palette-preview > img').last()).toHaveAttribute(
      'src',
      'palettes/onyx-' + appearance + '.webp',
    );
    await expect(page.locator('.palette-modes [data-mode="' + appearance + '"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // The new DOM appears before the view-transition overlay stops intercepting clicks.
    await expect(page.locator('html')).not.toHaveClass(/theme-switch/);

    await page.locator('.palette-modes [data-mode="' + opposite + '"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', appearance);
    await expect(page.locator('.palette-preview > img').last()).toHaveAttribute(
      'src',
      'palettes/onyx-' + opposite + '.webp',
    );
  }
  await expect(page.locator('#palette-name')).toHaveText('Onyx');
});

test('a slow earlier preview cannot overwrite the latest selection', async ({ page }) => {
  await openSite(page, () =>
    page.route('**/palettes/rose-dark.webp', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      await route.fallback();
    }),
  );
  await page.getByRole('button', { name: 'Previous color scheme' }).click();
  await page.getByRole('button', { name: 'Previous color scheme' }).click();
  await expect(page.locator('#palette-name')).toHaveText('Ruby');
  await page.waitForTimeout(650);
  await expect(page.locator('#palette-name')).toHaveText('Ruby');
  await expect(page.locator('.palette-preview > img')).toHaveCount(1);
});

test('a failed preview keeps the previous image and can be retried', async ({ page }) => {
  // Aborted from the start: the fetch ahead fails as well, and the click tries again.
  await openSite(page, () => page.route('**/palettes/rose-dark.webp', (route) => route.abort()));
  await page.getByRole('button', { name: 'Previous color scheme' }).click();
  await expect(page.locator('.palette-error')).toBeVisible();
  await expect(page.locator('#palette-name')).toHaveText('Peach');
  await page.unroute('**/palettes/rose-dark.webp');
  await page.getByRole('button', { name: 'Next color scheme' }).click();
  await page.getByRole('button', { name: 'Previous color scheme' }).click();
  await expect(page.locator('#palette-name')).toHaveText('Rose');
  await expect(page.locator('.palette-error')).toBeHidden();
});

test('only the shown preview, its neighbours and its other appearance are fetched ahead', async ({
  page,
}) => {
  const requested = new Set<string>();
  page.on('request', (request) => {
    if (request.url().includes('/palettes/') && request.url().endsWith('.webp'))
      requested.add(new URL(request.url()).pathname.slice('/palettes/'.length));
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  await openSite(page);
  await expect
    .poll(() => [...requested].sort())
    .toEqual(['onyx-dark.webp', 'peach-dark.webp', 'peach-light.webp', 'rose-dark.webp']);
  await page.getByRole('button', { name: 'Previous color scheme' }).click();
  await expect(page.locator('#palette-name')).toHaveText('Rose');
  await expect.poll(() => requested.has('ruby-dark.webp')).toBe(true);
  expect(requested.size).toBe(6);
});

test.describe('touch preview', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('a phone can select a palette and its light appearance', async ({ page }, info) => {
    await openSite(page);
    // The section rises as it is scrolled to, so arrows a tap scrolls to are
    // still moving; Playwright then tries other scroll positions, one with the
    // arrows under the sticky header. Scrolled to the section, it has risen.
    const themes = page.locator('#themes');
    await themes.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
    await expect
      .poll(() =>
        themes.evaluate((el) => Math.abs(new DOMMatrix(getComputedStyle(el).transform).m42)),
      )
      .toBe(0);
    await page.getByRole('button', { name: 'Previous color scheme' }).tap();
    await expect(page.locator('#palette-name')).toHaveText('Rose');
    await page.getByRole('button', { name: 'Light', exact: true }).tap();
    await expect(page.locator('.palette-preview > img').last()).toHaveAttribute(
      'src',
      /rose-light\.webp$/,
    );
    await expect(page.locator('.palette-preview')).not.toHaveAttribute('href');
    await expect(page.locator('.palette-help')).toHaveCount(0);
    await expect(page.locator('.palette-preview > img')).toHaveCount(1);
    await page.locator('#themes').screenshot({
      path: info.outputPath('phone-light.png'),
      style: '.site-header { visibility: hidden; }',
    });
  });

  test('demo controls keep Watch demo centered inside the 44px touch target', async ({ page }) => {
    await openSite(page);
    const controls = page.locator('.demo-controls');
    const toggle = page.locator('.demo-toggle');
    const label = page.locator('.demo-toggle-label');
    await expect(controls).toBeVisible();
    const [controlsBox, toggleBox, labelBox] = await Promise.all([
      controls.boundingBox(),
      toggle.boundingBox(),
      label.boundingBox(),
    ]);
    expect(controlsBox).not.toBeNull();
    expect(toggleBox).not.toBeNull();
    expect(labelBox).not.toBeNull();
    expect(controlsBox!.height).toBeGreaterThanOrEqual(44);
    expect(toggleBox!.height).toBeLessThanOrEqual(controlsBox!.height);
    const controlsCenter = controlsBox!.y + controlsBox!.height / 2;
    const labelCenter = labelBox!.y + labelBox!.height / 2;
    expect(Math.abs(controlsCenter - labelCenter)).toBeLessThanOrEqual(2);
  });
});

test('palette arrows wrap around in both directions', async ({ page }) => {
  await openSite(page);
  const previous = page.getByRole('button', { name: 'Previous color scheme' });
  const next = page.getByRole('button', { name: 'Next color scheme' });
  await previous.click();
  await expect(page.locator('#palette-name')).toHaveText('Rose');
  await next.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#palette-name')).toHaveText('Peach');
  await page.getByRole('button', { name: 'Previous color scheme' }).click();
  await expect(page.locator('#palette-name')).toHaveText('Rose');
  await next.click();
  await expect(page.locator('#palette-name')).toHaveText('Peach');
});

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test('palette and mode cross-fades work with ' + reducedMotion, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await openSite(page);
    await expect(page.locator('.palette-preview > img')).toHaveCount(1);
    await page.evaluate(() => {
      const timings: number[] = [];
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (frames, options) {
        if (this.parentElement?.classList.contains('palette-preview'))
          timings.push(Number(typeof options === 'number' ? options : options?.duration));
        return animate.call(this, frames, options);
      };
      Object.assign(window, { paletteTimings: timings });
    });
    // Both preview appearance changes and scheme switches cross-fade the preview.
    await page.getByRole('button', { name: 'Light', exact: true }).click();
    await expect(page.locator('.palette-modes [data-mode="light"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.locator('.palette-preview > img')).toHaveCount(1);
    await page.getByRole('button', { name: 'Next color scheme' }).click();
    await expect(page.locator('#palette-name')).toHaveText('Onyx');
    await expect(page.locator('.palette-preview > img')).toHaveCount(1);
    expect(await page.evaluate(() => Reflect.get(window, 'paletteTimings'))).toEqual(
      reducedMotion === 'reduce' ? [] : [320, 320],
    );
  });
}

test('homepage sections keep their address and browser history, the other screenshot waiting for the load', async ({
  page,
}) => {
  const images: string[] = [];
  page.on('request', (request) => {
    if (request.resourceType() === 'image') images.push(request.url());
  });
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
  await page.addInitScript(() => localStorage.setItem('theme', 'light'));
  await openSite(page);
  const header = page.locator('.site-header .jump');
  await header.locator('a[href="#features"]').click();
  await expect(page).toHaveURL('https://preview.test/#features');
  await expect(page.locator('#features')).toBeFocused();
  await header.locator('a[href="#protocols"]').click();
  await expect(page).toHaveURL('https://preview.test/#protocols');
  await header.locator('a[href="#protocols"]').click();
  await page.goBack();
  await expect(page).toHaveURL('https://preview.test/#features');
  await page.goForward();
  await expect(page).toHaveURL('https://preview.test/#protocols');
  await expect(page.getByRole('link', { name: 'Protocol reference' })).toHaveAttribute(
    'href',
    'guide/protocol-reference.html',
  );
  await expect(page.getByRole('link', { name: 'Compare with FileZilla & WinSCP' })).toHaveAttribute(
    'href',
    'compare.html',
  );
  expect(images.some((url) => /\/ftpeach-light(?:-1(?:\.5)?x)?\.png$/.test(url))).toBe(true);
  // The dark screenshot is fetched ahead for a switch, only once the page has loaded.
  const timing = await page.evaluate(() => {
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming;
    const dark = performance
      .getEntriesByType('resource')
      .find((entry) => /\/ftpeach-dark(?:-1(?:\.5)?x)?\.png$/.test(entry.name));
    return { load: navigation.loadEventStart, dark: dark?.startTime };
  });
  expect(timing.dark).toBeGreaterThanOrEqual(timing.load);
});

test('a theme switch after the load downloads nothing and fades the page as one', async ({
  page,
}) => {
  // Real loopback HTTP so Chromium's HTTP cache backs MemoryCache eviction, matching GitHub Pages.
  let recordLate = false;
  const late: string[] = [];
  const site = await serveSite((pathname) => {
    if (recordLate) late.push(pathname);
  });
  try {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(site.origin);
    await page.locator('#themes').scrollIntoViewIfNeeded();
    await expect(page.locator('.palette-preview > img')).toBeVisible();
    await page.waitForLoadState('load');
    // Everything the switch needs is fetched ahead; wait until it has been.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const resources = performance.getEntriesByType('resource');
          return (
            resources.some((entry) => /\/ftpeach-light(?:-1(?:\.5)?x)?\.png$/.test(entry.name)) &&
            resources.some((entry) => entry.name.endsWith('/palettes/peach-light.webp'))
          );
        }),
      )
      .toBe(true);
    recordLate = true;
    const during = await page.evaluate(() => {
      document.getElementById('theme')!.click();
      const button = document.querySelector('.dl-pane:not([hidden]) .btn')!;
      return {
        switching: document.documentElement.classList.contains('theme-switch'),
        transition: getComputedStyle(button).transitionDuration,
      };
    });
    expect(during).toEqual({ switching: true, transition: '0s' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(page.locator('.palette-preview > img').last()).toHaveAttribute(
      'src',
      'palettes/peach-light.webp',
    );
    await expect(page.locator('html')).not.toHaveClass(/theme-switch/);
    // After the switch only the next pictures ahead are fetched: the neighbours in the light appearance.
    expect(late.sort()).toEqual(['/palettes/onyx-light.webp', '/palettes/rose-light.webp']);
  } finally {
    site.close();
  }
});

test('a theme switch before the other screenshot arrives waits for it only briefly', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  // Never answered: a phone on a slow network that clicks before the picture came.
  await openSite(page, () => page.route('**/ftpeach-light*.png', () => {}));
  const took = await page.evaluate(async () => {
    const started = performance.now();
    document.getElementById('theme')!.click();
    while (document.documentElement.classList.contains('theme-switch'))
      await new Promise(requestAnimationFrame);
    return performance.now() - started;
  });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  // Half a second of waiting and the fade, with runner slack, below Chrome's 4 s hold.
  expect(took).toBeLessThan(3200);
});

test('the header reaches every page at every width and reduced motion skips scrolling and fades', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openSite(page);
  const header = page.locator('.site-header');
  for (const width of [
    320, 359, 390, 479, 480, 599, 600, 768, 860, 979, 980, 1024, 1040, 1041, 1150, 1440,
  ]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => scrollTo(0, 0));
    // Wide screens show the page links in the bar; narrow ones fold them into the menu.
    const links = width > 1040 ? header.locator('.nav') : header.locator('.menu');
    if (width <= 1040) await header.getByRole('button', { name: 'Menu' }).click();
    for (const name of ['User guide', 'Compare', 'Changelog']) {
      const link = links.getByRole('link', { name });
      await expect(link).toBeVisible();
      const box = (await link.boundingBox())!;
      expect(box.x + box.width, `${name} at ${width}px`).toBeLessThanOrEqual(width);
    }
    if (width <= 1040) {
      await page.keyboard.press('Escape');
      await expect(header.locator('.menu')).toBeHidden();
    }
    const bar = await header
      .locator('.top > .wrap, :scope > .wrap')
      .first()
      .evaluate((wrap) =>
        [...wrap.children]
          .map((child) => child.getBoundingClientRect())
          .filter((box) => box.width > 0)
          .map((box) => ({ left: box.left, right: box.right })),
      );
    for (const [index, box] of bar.entries()) {
      expect(box.left, `header item at ${width}px`).toBeGreaterThanOrEqual(0);
      expect(box.right, `header item at ${width}px`).toBeLessThanOrEqual(width);
      for (const other of bar.slice(index + 1))
        expect(box.right <= other.left || other.right <= box.left).toBe(true);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
  await expect(page.locator('h1')).toHaveCSS('animation-name', 'none');
  const scroll = await page.evaluate(() => {
    (document.querySelector('.site-header a[href="#download"]') as HTMLElement).click();
    return scrollY;
  });
  expect(scroll).toBeGreaterThan(0);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.getByRole('button', { name: 'Switch to light theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  expect(errors).toEqual([]);
});

/**
 * Triggers a click and captures the page's scroll behavior contract.
 * Windows Server disables OS client-area animations by default, so Chromium
 * jumps synchronously even under prefers-reduced-motion: no-preference; checking
 * computed scroll-behavior plus scrollTo options verifies the site's own code on
 * every OS, while reduced motion still asserts an immediate synchronous jump.
 */
async function clickAndInspectScroll(locator: ReturnType<Page['locator']>) {
  return locator.evaluate((element: HTMLElement) => {
    const originalScrollTo = window.scrollTo;
    const invokeScrollTo = originalScrollTo.bind(window);
    const behaviors: Array<ScrollBehavior | undefined> = [];
    window.scrollTo = ((first?: ScrollToOptions | number, y?: number) => {
      behaviors.push(typeof first === 'object' && first !== null ? first.behavior : undefined);
      if (typeof first === 'number') invokeScrollTo(first, y ?? 0);
      else invokeScrollTo(first);
    }) as typeof window.scrollTo;
    try {
      const before = scrollY;
      element.click();
      return {
        scrollBehavior: getComputedStyle(document.documentElement).scrollBehavior,
        behaviors,
        movedImmediately: scrollY !== before,
      };
    } finally {
      window.scrollTo = originalScrollTo;
    }
  });
}

test('the header Download button folds back when the download anchor is reached', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await openSite(page);
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  const button = page.locator('.top .header-dl');
  const label = button.locator('.dl-label');
  await expect(label).toHaveCSS('max-width', '0px');

  await page.evaluate(() => {
    const heroButton = document.getElementById('hero-download')!;
    scrollTo({ top: scrollY + heroButton.getBoundingClientRect().bottom, behavior: 'instant' });
  });
  await expect(label).toHaveCSS('max-width', '90px');

  await label.evaluate((element: HTMLElement) => {
    element.addEventListener('transitionend', (event) => {
      if (event.propertyName === 'max-width' && getComputedStyle(element).maxWidth === '0px') {
        element.setAttribute('data-folded', 'true');
      }
    });
  });
  const scroll = await clickAndInspectScroll(button);
  expect(scroll.scrollBehavior).toBe('smooth');
  expect(scroll.behaviors.length).toBeGreaterThan(0);
  expect(scroll.behaviors).not.toContain('instant');
  await expect(page).toHaveURL(/#download$/);
  await expect(label).toHaveAttribute('data-folded', 'true');
  await expect
    .poll(() =>
      button.evaluate((element) => {
        const { width, height } = element.getBoundingClientRect();
        return Math.abs(width - height);
      }),
    )
    .toBeLessThan(1);
});

for (const source of ['#hero-download', '.top .header-dl']) {
  test(`a direct Download jump from ${source} keeps the header button compact`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await openSite(page);
    await page.locator('.hero .row').evaluate(async (row) => {
      await document.fonts.ready;
      await Promise.all(row.getAnimations().map((animation) => animation.finished));
    });
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
    const header = page.locator('.top');
    await expect(header).not.toHaveClass(/\bscrolled\b/);
    await expect(header.locator('.dl-label')).toHaveCSS('max-width', '0px');
    await header.evaluate((element) => {
      new MutationObserver(() => {
        if (element.classList.contains('scrolled'))
          element.setAttribute(
            'data-expanded-on-jump',
            JSON.stringify({
              y: scrollY,
              hero: document.querySelector('#hero-download')!.getBoundingClientRect().bottom,
              download: document.getElementById('download')!.getBoundingClientRect().top,
              hash: location.hash,
            }),
          );
      }).observe(element, { attributeFilter: ['class'] });
    });

    await page.locator(source).click();
    await expect(page).toHaveURL(/#download$/);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const bar = document.querySelector('.top > .wrap') as HTMLElement;
          return Math.abs(
            document.getElementById('download')!.getBoundingClientRect().top - bar.offsetHeight,
          );
        }),
      )
      .toBeLessThan(2);
    // Layout can settle a little above the anchor after the smooth scroll.
    await page.evaluate(async () => {
      scrollBy({ top: -8, behavior: 'instant' });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await expect(header).not.toHaveAttribute('data-expanded-on-jump');
    await expect(header.locator('.dl-label')).toHaveCSS('max-width', '0px');
  });
}

test('interrupting a direct Download jump restores expansion during reading', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await openSite(page);
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  const label = page.locator('.top .dl-label');
  await expect(label).toHaveCSS('max-width', '0px');
  await page.evaluate(() => {
    const hero = document.getElementById('hero-download')!;
    const readingPosition = scrollY + hero.getBoundingClientRect().bottom;
    hero.click();
    window.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }));
    scrollTo({ top: readingPosition, behavior: 'instant' });
  });
  await expect(label).toHaveCSS('max-width', '90px');
});

test('after a reload the page stays where it was read', async ({ page }) => {
  await openSite(page);
  await page.evaluate(() => scrollTo({ top: 2400, behavior: 'instant' }));
  await page.reload();
  expect(await page.evaluate(() => Math.round(scrollY))).toBe(2400);
  await page.waitForTimeout(400);
  expect(await page.evaluate(() => Math.round(scrollY))).toBe(2400);
});

test.describe('hero demo playback', () => {
  // Native H.264 pipelines compete for decoders when several pages play both theme videos at once.
  test.describe.configure({ mode: 'default' });

  test('the hero demo loads H.264 on play and hides controls when unsupported', async ({
    page,
  }) => {
    // Real loopback HTTP so WebKit's media pipeline (which bypasses page.route) fetches the MP4 too.
    const mp4Requests: string[] = [];
    const site = await serveSite((pathname) => {
      if (pathname.endsWith('.mp4')) mp4Requests.push(pathname.slice(1));
    });
    try {
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.goto(site.origin);
      expect(mp4Requests).toEqual([]);
      await expect(page.locator('.demo-steps')).toBeVisible();
      await expect(page.locator('.demo-caption')).toBeHidden();
      for (const width of [320, 390, 768, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        const stripBounds = await page.locator('.demo-step, .demo-toggle').evaluateAll((nodes) =>
          nodes.map((node) => {
            const r = node.getBoundingClientRect();
            return { left: r.left, right: r.right };
          }),
        );
        for (const r of stripBounds) {
          expect(r.left, `demo strip at ${width}px`).toBeGreaterThanOrEqual(0);
          expect(r.right, `demo strip at ${width}px`).toBeLessThanOrEqual(width);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
      }
      await page.setViewportSize({ width: 1280, height: 900 });

      // workaround: Windows Playwright WebKit (MediaFoundation) replaces videoWidth/videoHeight
      // with the CSS box size once H.264 playback starts, so read the stream's intrinsic size on loadedmetadata.
      const metaSize = page
        .locator('.demo')
        .first()
        .evaluate(
          (v: HTMLVideoElement) =>
            new Promise<[number, number]>((resolve) =>
              v.addEventListener('loadedmetadata', () => resolve([v.videoWidth, v.videoHeight]), {
                once: true,
              }),
            ),
        );

      // Clicking a chapter starts playback and jumps directly to that chapter's timestamp.
      const stepsLeftBefore = await page
        .locator('.demo-steps')
        .evaluate((el) => el.getBoundingClientRect().left);
      const terminalStep = page.getByRole('button', { name: 'SSH terminal', exact: true });
      const terminalAt = Number(await terminalStep.getAttribute('data-at'));
      await terminalStep.click();
      await expect(page.locator('.stage')).toHaveAttribute('data-demo', '');
      await expect(page.getByRole('button', { name: 'Pause', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(terminalStep).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('.demo-stop')).toBeVisible();
      await expect
        .poll(() =>
          page.locator('.demo-toggle').evaluate((el) => {
            const r = el.getBoundingClientRect();
            return Math.abs(r.width - r.height);
          }),
        )
        .toBeLessThan(1.5);
      const stepsLeftPlaying = await page
        .locator('.demo-steps')
        .evaluate((el) => el.getBoundingClientRect().left);
      expect(stepsLeftPlaying).toBeLessThan(stepsLeftBefore);
      await expect
        .poll(() =>
          page
            .locator('.demo')
            .first()
            .evaluate((v: HTMLVideoElement) => v.readyState),
        )
        .toBeGreaterThanOrEqual(2);
      await expect
        .poll(() =>
          page
            .locator('.demo')
            .first()
            .evaluate((v: HTMLVideoElement) => v.currentTime),
        )
        .toBeGreaterThanOrEqual(Math.max(0, terminalAt - 0.5));
      expect(await metaSize).toEqual([2364, 1484]);

      // Pause freezes the current frame without shifting the chapter strip or clearing the active chapter.
      await page.getByRole('button', { name: 'Pause', exact: true }).click();
      await expect(page.locator('.stage')).toHaveAttribute('data-demo', '');
      await expect(page.getByRole('button', { name: 'Resume', exact: true })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      await expect(terminalStep).toHaveAttribute('aria-pressed', 'true');
      const stepsLeftPaused = await page
        .locator('.demo-steps')
        .evaluate((el) => el.getBoundingClientRect().left);
      expect(Math.abs(stepsLeftPaused - stepsLeftPlaying)).toBeLessThan(1);
      expect(
        await page
          .locator('.demo')
          .evaluateAll((videos: HTMLVideoElement[]) => videos.every((v) => v.paused)),
      ).toBe(true);

      // Arrow keys step while paused without resuming, and clicking the video toggles playback.
      const pausedAt = await page
        .locator('.demo')
        .first()
        .evaluate((v: HTMLVideoElement) => v.currentTime);
      await page.locator('.stage').focus();
      await page.keyboard.press('ArrowLeft');
      await expect
        .poll(() =>
          page
            .locator('.demo')
            .first()
            .evaluate((v: HTMLVideoElement) => v.currentTime),
        )
        .toBeLessThan(pausedAt - 0.5);
      expect(
        await page
          .locator('.demo')
          .first()
          .evaluate((v: HTMLVideoElement) => v.paused),
      ).toBe(true);
      await page.locator('.stage').click();
      await expect(page.getByRole('button', { name: 'Pause', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await page.locator('.stage').click();
      await expect(page.getByRole('button', { name: 'Resume', exact: true })).toHaveAttribute(
        'aria-pressed',
        'false',
      );

      // Switching themes while paused keeps the demo paused instead of unexpectedly playing.
      await page.locator('#theme').click();
      await expect(page.getByRole('button', { name: 'Resume', exact: true })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      expect(
        await page
          .locator('.demo')
          .evaluateAll((videos: HTMLVideoElement[]) => videos.every((v) => v.paused)),
      ).toBe(true);

      // Stop returns to the static screenshot without shifting the chapter strip.
      await page.getByRole('button', { name: 'Stop', exact: true }).click();
      await expect(page.locator('.stage')).not.toHaveAttribute('data-demo');
      await expect(page.getByRole('button', { name: 'Watch demo', exact: true })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      await expect(page.locator('.demo-stop')).toBeHidden();
      await expect(terminalStep).toHaveAttribute('aria-pressed', 'false');
      await expect
        .poll(() =>
          page
            .locator('.demo-steps')
            .evaluate(
              (el, before) => Math.abs(el.getBoundingClientRect().left - before),
              stepsLeftBefore,
            ),
        )
        .toBeLessThan(1);

      // Watch demo loads the Constrained Baseline H.264 recording even on browsers without AV1.
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.evaluate(() => localStorage.removeItem('theme'));
      await page.goto(site.origin);
      await expect(page.locator('.play')).toBeVisible();
      await expect(page.locator('.demo-steps')).toBeVisible();
      await expect(page.locator('.demo-caption')).toBeHidden();
      await page.getByRole('button', { name: 'Watch demo' }).click();
      await expect(page.locator('.demo').first()).toHaveAttribute('src', 'ftpeach-dark.mp4');
      await expect
        .poll(() =>
          page
            .locator('.demo')
            .first()
            .evaluate((v: HTMLVideoElement) => ({
              ready: v.readyState >= 2,
              readyState: v.readyState,
              networkState: v.networkState,
              error: v.error?.code ?? null,
            })),
        )
        .toMatchObject({ ready: true, error: null });

      // Browsers without H.264 keep the static screenshot and caption with demo controls hidden.
      await page.addInitScript(() => {
        HTMLMediaElement.prototype.canPlayType = () => '';
      });
      await page.goto(site.origin);
      await expect(page.locator('.play')).toBeHidden();
      await expect(page.locator('.demo-steps')).toBeHidden();
      await expect(page.locator('.demo-caption')).toBeVisible();
    } finally {
      site.close();
    }
  });

  test('the hero demo scrolls the controls and recording into view', async ({ page }) => {
    const site = await serveSite();
    try {
      // Fit the controls and video together, or keep the controls below the header in a short window.
      for (const [width, height, reducedMotion] of [
        [1280, 900, 'no-preference'],
        [1280, 540, 'reduce'],
        [390, 740, 'reduce'],
      ] as const) {
        await page.setViewportSize({ width, height });
        await page.emulateMedia({ reducedMotion });
        await page.goto(site.origin);
        await page.evaluate(async () => {
          await document.fonts.ready;
          const animated = document.querySelectorAll('.hero .row, .demo-strip, .stage');
          await Promise.all(
            [...animated].flatMap((node) => node.getAnimations().map((a) => a.finished)),
          );
        });
        const scroll = await clickAndInspectScroll(
          page.getByRole('button', { name: 'Watch demo' }),
        );
        expect(scroll.scrollBehavior).toBe(reducedMotion === 'reduce' ? 'auto' : 'smooth');
        expect(scroll.behaviors.length).toBeGreaterThan(0);
        expect(scroll.behaviors).not.toContain('instant');
        if (reducedMotion === 'reduce') expect(scroll.movedImmediately).toBe(true);
        await expect
          .poll(() =>
            page.evaluate(() => {
              const top = document.querySelector('.top')!;
              const header =
                getComputedStyle(top).position === 'sticky'
                  ? document.querySelector('.top > .wrap')!.getBoundingClientRect().bottom
                  : 0;
              const row = document.querySelector('.hero .row')!.getBoundingClientRect();
              const demoView = document.querySelector('.demo-view')!;
              const maxGap = parseFloat(getComputedStyle(demoView).marginTop) || 0;
              const controls = document.querySelector('.demo-strip')!.getBoundingClientRect();
              const video = document.querySelector('.stage')!.getBoundingClientRect();
              const target = Math.min(
                maxGap,
                Math.max(0, (innerHeight - header - (video.bottom - controls.top)) / 2),
              );
              return {
                gapError: Math.abs(controls.top - header - target) < 2,
                rowHidden: row.bottom <= header + 1,
              };
            }),
          )
          .toEqual({ gapError: true, rowHidden: true });
      }
    } finally {
      site.close();
    }
  });

  test('the hero demo pauses offscreen and resumes on scroll-back unless paused manually', async ({
    page,
  }) => {
    const site = await serveSite();
    try {
      await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(site.origin);
      await page.getByRole('button', { name: 'Watch demo' }).click();
      await expect(page.locator('.stage')).toHaveAttribute('data-demo', '');
      await expect
        .poll(() =>
          page
            .locator('.demo')
            .first()
            .evaluate((v: HTMLVideoElement) => v.readyState >= 2 && !v.paused),
        )
        .toBe(true);

      // Scrolling past the hero pauses playback while keeping the demo active.
      await page.locator('.site-header .jump a[href="#features"]').click();
      await expect(page.locator('.stage')).toHaveAttribute('data-demo', '');
      await expect(page.getByRole('button', { name: 'Resume', exact: true })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      expect(
        await page
          .locator('.demo')
          .evaluateAll((videos: HTMLVideoElement[]) => videos.every((v) => v.paused)),
      ).toBe(true);

      // Returning to the hero resumes playback automatically because scroll paused it.
      await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
      await expect(page.getByRole('button', { name: 'Pause', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect
        .poll(() =>
          page
            .locator('.demo')
            .first()
            .evaluate((v: HTMLVideoElement) => !v.paused),
        )
        .toBe(true);

      // A manual pause stays paused across scrolling away and back.
      await page.getByRole('button', { name: 'Pause', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Resume', exact: true })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      await page.locator('.site-header .jump a[href="#features"]').click();
      await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
      await expect(page.getByRole('button', { name: 'Resume', exact: true })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      expect(
        await page
          .locator('.demo')
          .evaluateAll((videos: HTMLVideoElement[]) => videos.every((v) => v.paused)),
      ).toBe(true);
    } finally {
      site.close();
    }
  });
});

test('download platform tabs switch operating systems and degrade without JavaScript', async ({
  page,
  browser,
}) => {
  await openSite(page);
  const download = page.locator('#download');
  await download.scrollIntoViewIfNeeded();
  const winTab = download.getByRole('button', { name: 'Windows' });
  const macTab = download.getByRole('button', { name: 'macOS' });
  const linuxTab = download.getByRole('button', { name: 'Linux' });

  await macTab.click();
  await expect(macTab).toHaveAttribute('aria-pressed', 'true');
  await expect(winTab).toHaveAttribute('aria-pressed', 'false');
  await expect(download.locator('[data-os-pane="macos"]')).toBeVisible();
  await expect(download.locator('[data-os-pane="windows"]')).toBeHidden();
  await expect(download.locator('[data-os-pane="linux"]')).toBeHidden();
  await expect(download.getByRole('link', { name: 'Disk image (.dmg)' })).toHaveAttribute(
    'href',
    /universal\.dmg$/,
  );

  await linuxTab.click();
  await expect(linuxTab).toHaveAttribute('aria-pressed', 'true');
  await expect(download.locator('[data-os-pane="linux"]')).toBeVisible();
  await expect(download.locator('[data-os-pane="macos"]')).toBeHidden();
  await expect(download.getByRole('link', { name: 'Debian / Ubuntu (.deb)' })).toBeVisible();
  await expect(download.getByRole('link', { name: 'AppImage' })).toBeVisible();

  await winTab.click();
  await expect(winTab).toHaveAttribute('aria-pressed', 'true');
  await expect(download.locator('[data-os-pane="windows"]')).toBeVisible();
  await expect(download.getByRole('link', { name: 'Installer (.exe)' })).toBeVisible();
  await expect(download.getByRole('link', { name: 'Portable (.zip)' })).toBeVisible();

  await page.evaluate(() => {
    document
      .querySelector('.dl-pane:not([hidden]) a.btn')!
      .addEventListener('click', (event) => event.preventDefault());
  });
  await download.locator('.dl-pane:not([hidden]) a.btn').first().click();
  await expect(page.locator('#thanks')).toHaveText(
    'Thanks for downloading! Hope it serves you well.',
  );
  await expect(page.locator('#thanks a')).toHaveCount(0);

  // Without JavaScript, all three platform panels remain visible so every visitor can download.
  const noJsContext = await browser.newContext({ javaScriptEnabled: false });
  const noJsPage = await noJsContext.newPage();
  try {
    await openSite(noJsPage);
    for (const os of ['windows', 'macos', 'linux'])
      await expect(noJsPage.locator(`#download [data-os-pane="${os}"]`)).toBeVisible();
    await expect(noJsPage.locator('.demo-caption')).toBeVisible();
    await expect(noJsPage.locator('.demo-steps')).toBeHidden();
    await expect(noJsPage.locator('.play')).toBeHidden();
  } finally {
    await noJsContext.close();
  }
});
