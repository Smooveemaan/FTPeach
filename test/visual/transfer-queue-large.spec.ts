import { expect, test } from '@playwright/test';

test('large queue fits offscreen names and supports keyboard navigation at RTL zoom', async ({
  page,
}) => {
  await page.goto('/test/visual/visual.html');
  await expect(page.locator('.pane-list').first()).toBeVisible();
  await page.evaluate(async () => {
    const store = (window as any).transferStore;
    store.setTransfersStore(
      Object.fromEntries(
        Array.from({ length: 10_000 }, (_, i) => {
          const id = `large-${i}`;
          return [
            id,
            {
              id,
              name: i === 9999 ? 'W'.repeat(100) : id,
              direction: 'down',
              protocol: 'sftp',
              connectionId: 'visual-remote',
              remoteFile: id,
              localTarget: `C:/${id}`,
              bytes: 10,
              total: 100,
              status: 'paused',
              startedAt: 10_000 - i,
            },
          ];
        }),
      ),
    );
  });
  await expect(page.locator('.transfer-item').first()).toContainText('large-0');
  const [overallWidth, rowTrackWidth] = await page.evaluate(() => [
    document.querySelector('.transfer-overall-track')!.getBoundingClientRect().width,
    document.querySelector('.transfer-item .t-progress .p-track')!.getBoundingClientRect().width,
  ]);
  expect(overallWidth).toBe(rowTrackWidth);
  expect(await page.locator('.transfer-item').count()).toBeLessThan(100);
  await page.locator('[data-column-key="file"] .col-resize-handle').dblclick();
  await expect
    .poll(async () => (await page.locator('[data-column-key="file"]').boundingBox())?.width ?? 0)
    .toBeGreaterThan(650);
  await page.setViewportSize({ width: 850, height: 700 });
  await page.evaluate(() => {
    document.documentElement.dir = 'rtl';
    document.documentElement.style.zoom = '1.25';
  });
  const list = page.locator('.transfer-list');
  await list.focus();
  await page.keyboard.press('End');
  await expect(page.locator('[data-transfer-index="9999"]')).toBeFocused();
  await page.keyboard.press('Home');
  await expect(page.locator('[data-transfer-index="0"]')).toBeFocused();
  expect(await page.locator('.transfer-item').count()).toBeLessThan(100);
  const heights = await page
    .locator('.transfer-item')
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
  expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(1);

  // Toggling compact rows while scrolled to the bottom of a 10k queue keeps bottom rows visible.
  await list.focus();
  await page.keyboard.press('End');
  await expect(page.locator('[data-transfer-index="9999"]')).toBeFocused();
  await page.locator('.transfer-queue-header .transfer-queue-title').click({ button: 'right' });
  await page.locator('.context-menu button', { hasText: 'Compact rows' }).click();
  await page.keyboard.press('Escape');
  await expect(page.locator('.transfer-queue.compact')).toBeVisible();
  await expect(page.locator('[data-transfer-index="9999"]')).toBeVisible();
  const compactBottomRows = await page.locator('.transfer-item').count();
  expect(compactBottomRows).toBeGreaterThanOrEqual(5);
});

test('compact transfer rows shrink to single-line height across wide, narrow, and RTL while keeping details in tooltips', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1180, height: 740 });
  await page.goto('/test/visual/visual.html');
  await expect(page.locator('.transfer-item').first()).toBeVisible();
  await page.evaluate(async () => {
    const store = (window as any).transferStore;
    const now = Date.now();
    store.setTransfersStore({
      err1: {
        id: 'err1',
        name: 'spreadsheet.xlsx',
        direction: 'up',
        protocol: 'sftp',
        connectionId: 'visual-remote',
        localFile: 'C:/docs/spreadsheet.xlsx',
        remoteTarget: '/srv/spreadsheet.xlsx',
        bytes: 0,
        total: 4096,
        status: 'error',
        errorMessage: "You don't have permission for this operation.",
        startedAt: now - 2000,
        finishedAt: now - 1000,
      },
      done1: {
        id: 'done1',
        name: 'readme.md',
        direction: 'down',
        protocol: 'sftp',
        connectionId: 'visual-remote',
        remoteFile: '/srv/readme.md',
        localTarget: 'C:/docs/readme.md',
        bytes: 1024,
        total: 1024,
        status: 'done',
        startedAt: now - 4000,
        finishedAt: now - 3000,
      },
      done2: {
        id: 'done2',
        name: 'video.mp4',
        direction: 'up',
        protocol: 'sftp',
        connectionId: 'visual-remote',
        localFile: 'C:/docs/video.mp4',
        remoteTarget: '/srv/video.mp4',
        bytes: 2048,
        total: 2048,
        status: 'done',
        startedAt: now - 6000,
        finishedAt: now - 5000,
      },
    });
  });
  await expect(page.locator('.transfer-item .t-sub')).toHaveCount(1);
  const normalHeight = await page
    .locator('.transfer-item')
    .first()
    .evaluate((el) => el.getBoundingClientRect().height);
  expect(normalHeight).toBeGreaterThanOrEqual(34);

  // Toggle compact rows from the Transfers header context menu.
  await page.locator('.transfer-queue-header .transfer-queue-title').click({ button: 'right' });
  const compactMenuItem = page.locator('.context-menu button', { hasText: 'Compact rows' });
  await expect(compactMenuItem).toBeVisible();
  await compactMenuItem.click();
  await page.keyboard.press('Escape');

  await expect(page.locator('.transfer-queue.compact')).toBeVisible();
  await expect(page.locator('.transfer-item .t-sub')).toHaveCount(0);

  const measureCompact = () =>
    page.evaluate(() => {
      const items = Array.from(document.querySelectorAll<HTMLElement>('.transfer-item'));
      const headerRight = document
        .querySelector<HTMLElement>('.transfer-queue-header-right > .strip-group:last-child')!
        .getBoundingClientRect();
      const actions = items[0]!
        .querySelector<HTMLElement>('.transfer-actions')!
        .getBoundingClientRect();
      const firstRow = items[0]!.getBoundingClientRect();
      const secondRow = items[1]!.getBoundingClientRect();
      const statusTooltip = items[0]!.querySelector('.t-status')?.getAttribute('data-tooltip');
      const nameTooltip = items[0]!.querySelector('.t-name')?.getAttribute('data-tooltip');
      const rtl = document.documentElement.dir === 'rtl';
      const seamDrift = rtl
        ? Math.abs(actions.right - headerRight.right)
        : Math.abs(actions.left - headerRight.left);
      return {
        firstHeight: firstRow.height,
        secondHeight: secondRow.height,
        seamDrift,
        statusTooltip,
        nameTooltip,
      };
    });

  const wide = await measureCompact();
  expect(wide.firstHeight).toBeCloseTo(24, 0);
  expect(wide.secondHeight).toBeCloseTo(24, 0);
  expect(wide.seamDrift).toBeLessThanOrEqual(1);
  expect(wide.statusTooltip).toContain("You don't have permission for this operation.");
  expect(wide.nameTooltip).toContain("You don't have permission for this operation.");

  // Double-clicking the top section resizer in compact mode resets to 122px so 3 rows sit flush.
  await page.locator('.section-resizer:has(+ .transfer-queue)').dblclick();
  const resetMetrics = await page.evaluate(() => {
    const queue = document.querySelector<HTMLElement>('.transfer-queue')!.getBoundingClientRect();
    const list = document.querySelector<HTMLElement>('.transfer-list')!.getBoundingClientRect();
    const rows = Array.from(document.querySelectorAll<HTMLElement>('.transfer-item')).map((el) =>
      el.getBoundingClientRect(),
    );
    return {
      queueHeight: queue.height,
      thirdBottomClip: rows[2]!.bottom - list.bottom,
    };
  });
  expect(resetMetrics.queueHeight).toBe(122);
  expect(resetMetrics.thirdBottomClip).toBe(1);

  // RTL compact layout keeps height and trailing divider seam aligned.
  await page.evaluate(() => {
    document.documentElement.dir = 'rtl';
  });
  const rtl = await measureCompact();
  expect(rtl.firstHeight).toBeCloseTo(24, 0);
  expect(rtl.seamDrift).toBeLessThanOrEqual(1);

  // Narrow viewport drops row height proportionally to 22px.
  await page.evaluate(() => {
    document.documentElement.dir = 'ltr';
  });
  await page.setViewportSize({ width: 560, height: 720 });
  await expect(page.locator('.transfer-queue.narrow.compact')).toBeVisible();
  const narrow = await measureCompact();
  expect(narrow.firstHeight).toBeCloseTo(22, 0);
  expect(narrow.secondHeight).toBeCloseTo(22, 0);
  expect(narrow.seamDrift).toBeLessThanOrEqual(1);
});
