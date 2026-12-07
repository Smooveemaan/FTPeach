import { expect, test } from '@playwright/test';
import en from '../../src/i18n/locales/en.json' with { type: 'json' };

test('expanding a 50-line app error overlays upward without crushing LOG, TRANSFERS, or file panes', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  await page.goto('/test/visual/visual.html?lang=en');
  await expect(page.locator('.pane-list').first()).toBeVisible();
  await expect(page.getByText('Production', { exact: true }).first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  const fiftyLines = Array.from(
    { length: 50 },
    (_, i) => `SFTP 503: denied write to /srv/data/chunk-${String(i + 1).padStart(2, '0')}.bin`,
  ).join('\n');

  await page.evaluate((errorText) => {
    window.api.vault.lock = async () => {
      throw new Error('Short error: single line');
    };
    // Ignore debounced startup recentSiteIds flushes from auto-reconnecting the fixture tab.
    window.api.settings.set = async (patch) =>
      'logEnabled' in patch ? { ok: false, error: errorText } : { ok: true };
  }, fiftyLines);

  // Trigger a 1-line app error via Lock vault (unowned error), then stack
  // the 50-line settings persistence error on top while opening LOG.
  await page.locator(`[data-tooltip="${en.viewToolbar.lockVault}"]`).first().click();

  const alert = page.locator('.app-error-bar[role="alert"]');
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('Short error: single line');
  await expect(alert).not.toHaveClass(/is-opening/);

  await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
  await expect(alert).toContainText('chunk-01.bin');
  await expect(alert).toContainText('1/2');
  await expect(alert).not.toHaveAttribute('data-height-animating');

  const measure = () =>
    page.evaluate(() => {
      const box = (selector: string) => {
        const el = document.querySelector<HTMLElement>(selector)!;
        const rect = el.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom, height: rect.height };
      };
      const stripEl = document.querySelector<HTMLElement>('.app-error-bar')!;
      const scrollEl = stripEl.querySelector<HTMLElement>('.status-strip-error-scroll')!;
      const stripStyle = getComputedStyle(stripEl);
      return {
        panes: box('.panes'),
        transfers: box('.transfer-queue'),
        log: box('.log-panel'),
        banners: box('.app-banners'),
        status: box('.status-bar'),
        strip: box('.app-error-bar'),
        expandedAttr: stripEl.getAttribute('data-expanded'),
        borderTopColor: stripStyle.borderTopColor,
        borderTopWidth: stripStyle.borderTopWidth,
        scrollClientHeight: scrollEl.clientHeight,
        lineHeight: parseFloat(getComputedStyle(scrollEl).lineHeight),
        overscrollY: getComputedStyle(scrollEl).getPropertyValue('overscroll-behavior-y'),
      };
    });

  const before = await measure();
  expect(before.expandedAttr).toBeNull();
  expect(before.scrollClientHeight).toBe(before.lineHeight * 4);
  if (testInfo.project.name === 'chromium-desktop') {
    expect(before.overscrollY).toBe('contain');
  }
  expect(before.transfers.height).toBeGreaterThan(70);
  expect(before.log.height).toBeGreaterThan(70);
  expect(before.panes.height).toBeGreaterThan(200);

  // Double-click the top resizer to expand the 50-line error to its workspace cap.
  const resizer = alert.locator('.status-strip-resizer');
  await expect(resizer).toBeVisible();
  await resizer.dblclick();
  await expect(alert).not.toHaveAttribute('data-height-animating');
  await expect(alert).toHaveAttribute('data-expanded', 'true');

  const expanded = await measure();
  expect(expanded.strip.height).toBeGreaterThan(before.strip.height + 140);
  expect(expanded.scrollClientHeight % expanded.lineHeight).toBe(0);
  // Top border stays visually identical between narrow and expanded states.
  expect(expanded.borderTopWidth).toBe(before.borderTopWidth);
  expect(expanded.borderTopColor).toBe(before.borderTopColor);

  // Expanding must overlay upward without compressing TRANSFERS, LOG, or file panes.
  expect(Math.abs(expanded.transfers.height - before.transfers.height)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(expanded.log.height - before.log.height)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(expanded.panes.height - before.panes.height)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(expanded.banners.height - before.banners.height)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(expanded.strip.bottom - before.status.top)).toBeLessThanOrEqual(1.5);
  // Leaves generous workspace above the overlay instead of covering pane headers.
  expect(expanded.strip.top).toBeGreaterThan(before.panes.top + 140);

  // Paging from the expanded 50-line error down to the narrow 1-line error (and back)
  // must keep the bottom action buttons stationary instead of dropping from the top.
  const sampleButtonsDuringPaging = () =>
    page.evaluate(async () => {
      const stripEl = document.querySelector<HTMLElement>('.app-error-bar')!;
      const actionsEl = stripEl.querySelector<HTMLElement>('.status-strip-error-actions')!;
      const nextBtn = stripEl.querySelectorAll<HTMLButtonElement>(
        '.status-strip-error-pager button',
      )[1]!;
      const startTop = actionsEl.getBoundingClientRect().top;
      const startBottom = actionsEl.getBoundingClientRect().bottom;
      const tops: number[] = [];
      const bottoms: number[] = [];
      nextBtn.click();
      await new Promise<void>((resolve) => {
        const start = performance.now();
        const step = () => {
          const rect = actionsEl.getBoundingClientRect();
          tops.push(rect.top);
          bottoms.push(rect.bottom);
          if (stripEl.hasAttribute('data-height-animating') || performance.now() - start < 240) {
            requestAnimationFrame(step);
          } else {
            resolve();
          }
        };
        requestAnimationFrame(step);
      });
      return {
        maxTopDelta: Math.max(...tops.map((y) => Math.abs(y - startTop))),
        maxBottomDelta: Math.max(...bottoms.map((y) => Math.abs(y - startBottom))),
      };
    });

  const shrinkButtons = await sampleButtonsDuringPaging();
  await expect(alert).toContainText('Short error: single line');
  await expect(alert).not.toHaveAttribute('data-height-animating');
  expect(shrinkButtons.maxTopDelta).toBeLessThanOrEqual(1.5);
  expect(shrinkButtons.maxBottomDelta).toBeLessThanOrEqual(1.5);

  // Narrow error must use the exact same top border as the expanded error.
  const narrow = await measure();
  expect(narrow.borderTopWidth).toBe(expanded.borderTopWidth);
  expect(narrow.borderTopColor).toBe(expanded.borderTopColor);

  // Paging back restores the expanded 50-line error without shifting the action buttons.
  const expandButtons = await sampleButtonsDuringPaging();
  await expect(alert).toContainText('chunk-01.bin');
  await expect(alert).not.toHaveAttribute('data-height-animating');
  await expect(alert).toHaveAttribute('data-expanded', 'true');
  expect(expandButtons.maxTopDelta).toBeLessThanOrEqual(1.5);
  expect(expandButtons.maxBottomDelta).toBeLessThanOrEqual(1.5);

  // Double-click collapses cleanly back to 4 lines without shifting panels.
  await resizer.dblclick();
  await expect(alert).not.toHaveAttribute('data-height-animating');
  await expect(alert).not.toHaveAttribute('data-expanded');

  const collapsed = await measure();
  expect(Math.abs(collapsed.strip.height - before.strip.height)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(collapsed.transfers.height - before.transfers.height)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(collapsed.log.height - before.log.height)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(collapsed.panes.height - before.panes.height)).toBeLessThanOrEqual(1.5);

  // Dismissing directly from expanded state leaves TRANSFERS and LOG intact.
  await resizer.dblclick();
  await expect(alert).toHaveAttribute('data-expanded', 'true');
  await expect(alert).not.toHaveAttribute('data-height-animating');

  await alert.getByRole('button', { name: en.common.close }).click();
  await expect(alert).toContainText('Short error: single line');
  await expect(alert).not.toHaveAttribute('data-height-animating');
  await alert.getByRole('button', { name: en.common.close }).click();
  await expect(alert).toHaveCount(0);

  const afterClose = await page.evaluate(() => {
    const h = (selector: string) =>
      document.querySelector<HTMLElement>(selector)!.getBoundingClientRect().height;
    return {
      transfers: h('.transfer-queue'),
      log: h('.log-panel'),
    };
  });
  expect(Math.abs(afterClose.transfers - before.transfers.height)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(afterClose.log - before.log.height)).toBeLessThanOrEqual(1.5);
});

test('closing an error keeps LOG and TRANSFERS top edges anchored after dragging LOG upward', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  await page.goto('/test/visual/visual.html?lang=en');
  await expect(page.locator('.pane-list').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  const fourLines = 'Line 1\nLine 2\nLine 3\nLine 4';
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
  await expect(page.locator('.log-panel')).toBeVisible();

  await page.evaluate((errorText) => {
    window.api.vault.lock = async () => {
      throw new Error(errorText);
    };
  }, fourLines);

  const getEdges = () =>
    page.evaluate(() => {
      const rect = (selector: string) => {
        const r = document.querySelector<HTMLElement>(selector)!.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, height: r.height };
      };
      return {
        transfers: rect('.transfer-queue'),
        log: rect('.log-panel'),
        status: rect('.status-bar'),
        banners: rect('.app-banners'),
      };
    });

  // Scenario A: error is open, user drags LOG upward, then closes the error.
  // LOG extends down to the status bar while LOG and TRANSFERS top edges stay anchored.
  await page.locator(`[data-tooltip="${en.viewToolbar.lockVault}"]`).first().click();
  const alert = page.locator('.app-error-bar[role="alert"]');
  await expect(alert).toBeVisible();
  await expect(alert).not.toHaveClass(/is-opening/);

  const logResizer = page.locator('.section-resizer').nth(1);
  const resizerBox = (await logResizer.boundingBox())!;
  await page.mouse.move(resizerBox.x + resizerBox.width / 2, resizerBox.y + 1);
  await page.mouse.down();
  await page.mouse.move(resizerBox.x + resizerBox.width / 2, resizerBox.y - 220, { steps: 8 });
  await page.mouse.up();

  const raisedWithBanner = await getEdges();
  expect(raisedWithBanner.banners.height).toBeGreaterThan(60);
  expect(raisedWithBanner.log.height).toBeGreaterThan(250);

  await alert.getByRole('button', { name: en.common.close }).click();
  await expect(alert).toHaveCount(0);

  const afterDismissRaised = await getEdges();
  expect(
    Math.abs(afterDismissRaised.transfers.top - raisedWithBanner.transfers.top),
  ).toBeLessThanOrEqual(2);
  expect(Math.abs(afterDismissRaised.log.top - raisedWithBanner.log.top)).toBeLessThanOrEqual(2);
  expect(
    Math.abs(afterDismissRaised.log.bottom - afterDismissRaised.status.top),
  ).toBeLessThanOrEqual(2);
  expect(afterDismissRaised.log.height).toBeGreaterThan(
    raisedWithBanner.log.height + raisedWithBanner.banners.height - 3,
  );

  // Scenario B: LOG is already dragged to the ceiling BEFORE an error appears.
  // Appearing error temporarily compresses LOG, and dismissing it restores LOG's full height.
  const resizerBox2 = (await logResizer.boundingBox())!;
  await page.mouse.move(resizerBox2.x + resizerBox2.width / 2, resizerBox2.y + 1);
  await page.mouse.down();
  await page.mouse.move(resizerBox2.x + resizerBox2.width / 2, 120, { steps: 8 });
  await page.mouse.up();

  const ceilingBeforeError = await getEdges();
  await page.locator(`[data-tooltip="${en.viewToolbar.lockVault}"]`).first().click();
  await expect(alert).toBeVisible();
  await expect(alert).not.toHaveClass(/is-opening/);

  const duringError = await getEdges();
  expect(duringError.log.height).toBeLessThan(ceilingBeforeError.log.height - 40);

  await alert.getByRole('button', { name: en.common.close }).click();
  await expect(alert).toHaveCount(0);

  const restoredAfterError = await getEdges();
  expect(
    Math.abs(restoredAfterError.log.height - ceilingBeforeError.log.height),
  ).toBeLessThanOrEqual(2);
  expect(Math.abs(restoredAfterError.log.top - ceilingBeforeError.log.top)).toBeLessThanOrEqual(2);
  expect(
    Math.abs(restoredAfterError.transfers.top - ceilingBeforeError.transfers.top),
  ).toBeLessThanOrEqual(2);
});
