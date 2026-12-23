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
      const scrollStyle = getComputedStyle(scrollEl);
      return {
        panes: box('.panes'),
        transfers: box('.transfer-queue'),
        log: box('.log-panel'),
        banners: box('.app-banners'),
        status: box('.status-bar'),
        strip: box('.app-error-bar'),
        expandedAttr: stripEl.getAttribute('data-expanded'),
        multilineAttr: stripEl.getAttribute('data-multiline'),
        borderTopColor: stripStyle.borderTopColor,
        borderTopWidth: stripStyle.borderTopWidth,
        scrollClientHeight: scrollEl.clientHeight,
        lineHeight: parseFloat(scrollStyle.lineHeight),
        padY: (parseFloat(scrollStyle.getPropertyValue('--strip-pad-y')) || 0) * 2,
        overscrollY: scrollStyle.getPropertyValue('overscroll-behavior-y'),
      };
    });

  const before = await measure();
  expect(before.expandedAttr).toBeNull();
  expect(before.multilineAttr).toBe('true');
  expect(before.scrollClientHeight - before.padY).toBe(before.lineHeight * 4);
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
  expect((expanded.scrollClientHeight - expanded.padY) % expanded.lineHeight).toBe(0);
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

  // Narrow error must use the exact same top border as the expanded error and drop multiline chrome.
  const narrow = await measure();
  expect(narrow.multilineAttr).toBeNull();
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

test('failed-transfer error strip shows Retry All only while the Transfers panel is hidden', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1080, height: 740 });
  await page.goto('/test/visual/visual.html?lang=en');
  await expect(page.locator('.transfer-item').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  await page.evaluate(() => {
    window.api.transfer.upload = async () => ({
      ok: false,
      error: "You don't have permission for this operation.",
      errorCode: 'permissionDenied',
    });
    const store = (
      window as unknown as {
        transferStore: { setTransfersStore: (_items: Record<string, unknown>) => void };
      }
    ).transferStore;
    store.setTransfersStore({
      err1: {
        id: 'err1',
        name: 'video.mp4',
        direction: 'up',
        protocol: 'sftp',
        connectionId: 'visual-remote',
        localFile: 'C:/video.mp4',
        remoteTarget: '/video.mp4',
        status: 'error',
        error: "You don't have permission for this operation.",
        bytes: 0,
        total: 1024,
        startedAt: Date.now(),
      },
    });
  });

  await page.locator('.transfer-queue-header [data-action="retry-all"]').click();
  const alert = page.locator('.app-error-bar[role="alert"]');
  await expect(alert).toBeVisible();
  await expect(alert.locator('[data-action="show-failed-transfers"]')).toBeVisible();
  await expect(alert.locator('[data-action="retry-all-failed"]')).toHaveCount(0);

  // Hiding the Transfers panel exposes Retry All in the error strip so retry stays one click away.
  const toggleQueue = page
    .locator(`[data-tooltip="${en.viewToolbar.toggleTransferQueue}"]`)
    .first();
  await toggleQueue.click();
  await expect(page.locator('.transfer-queue')).toHaveCount(0);
  await expect(alert.locator('[data-action="retry-all-failed"]')).toBeVisible();

  // Re-opening via Show in Transfers hides the duplicate banner Retry All again.
  await alert.locator('[data-action="show-failed-transfers"]').click();
  await expect(page.locator('.transfer-queue')).toBeVisible();
  await expect(alert.locator('[data-action="retry-all-failed"]')).toHaveCount(0);
});

test('narrow error strip with action buttons stacks into a full-width footer bar and unstacks when widened', async ({
  page,
}) => {
  await page.setViewportSize({ width: 480, height: 600 });
  await page.goto('/test/visual/visual.html?lang=en');
  await expect(page.locator('.transfer-item').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  await page.evaluate(() => {
    window.api.transfer.upload = async () => ({
      ok: false,
      error: "You don't have permission for this operation.",
      errorCode: 'permissionDenied',
    });
    const store = (
      window as unknown as {
        transferStore: { setTransfersStore: (_items: Record<string, unknown>) => void };
      }
    ).transferStore;
    store.setTransfersStore({
      err1: {
        id: 'err1',
        name: 'a.bin',
        direction: 'up',
        protocol: 'sftp',
        connectionId: 'visual-remote',
        localFile: 'C:/a.bin',
        remoteTarget: '/a.bin',
        status: 'error',
        errorMessage: 'Denied',
        bytes: 0,
        total: 1024,
        startedAt: Date.now() - 2000,
      },
      err2: {
        id: 'err2',
        name: 'b.bin',
        direction: 'up',
        protocol: 'sftp',
        connectionId: 'visual-remote',
        localFile: 'C:/b.bin',
        remoteTarget: '/b.bin',
        status: 'error',
        errorMessage: 'Denied',
        bytes: 0,
        total: 1024,
        startedAt: Date.now() - 1000,
      },
    });
  });

  await page.locator('.transfer-queue-header [data-action="retry-all"]').click();
  const alert = page.locator('.app-error-bar[role="alert"]');
  await expect(alert).toBeVisible();
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleTransferQueue}"]`).first().click();
  await expect(alert.locator('[data-action="retry-all-failed"]')).toBeVisible();
  await expect(alert).toHaveAttribute('data-stacked', 'true');
  await expect(alert).not.toHaveAttribute('data-height-animating');

  const stackedBox = await page.evaluate(() => {
    const strip = document.querySelector<HTMLElement>('.app-error-bar')!.getBoundingClientRect();
    const scroll = document
      .querySelector<HTMLElement>('.app-error-bar .status-strip-error-scroll')!
      .getBoundingClientRect();
    const actions = document
      .querySelector<HTMLElement>('.app-error-bar .status-strip-error-actions')!
      .getBoundingClientRect();
    return {
      stripW: strip.width,
      scrollH: scroll.height,
      scrollBottom: scroll.bottom,
      actionsLeft: actions.left,
      actionsRight: actions.right,
      actionsTop: actions.top,
      actionsW: actions.width,
      stripLeft: strip.left,
      stripRight: strip.right,
    };
  });
  // Full-width single-line message sits directly above a full-width edge-to-edge action bar.
  expect(stackedBox.scrollH).toBeLessThanOrEqual(30);
  expect(Math.abs(stackedBox.actionsTop - stackedBox.scrollBottom)).toBeLessThanOrEqual(1);
  expect(Math.abs(stackedBox.actionsLeft - stackedBox.stripLeft)).toBeLessThanOrEqual(1);
  expect(Math.abs(stackedBox.actionsRight - stackedBox.stripRight)).toBeLessThanOrEqual(1);

  // Widening the viewport unstacks back to a single 28px row.
  await page.setViewportSize({ width: 1280, height: 600 });
  await expect(alert).not.toHaveAttribute('data-stacked');
  await expect(alert).not.toHaveAttribute('data-height-animating');
  const wideHeight = await alert.evaluate((el) => el.getBoundingClientRect().height);
  expect(wideHeight).toBeLessThanOrEqual(30);

  // At narrow width, paging via keyboard between an inline 1-line error and the stacked
  // failed-transfer error preserves focus on the pager button and unstacks cleanly when
  // the background failure is dismissed.
  await page.setViewportSize({ width: 480, height: 600 });
  await expect(alert).toHaveAttribute('data-stacked', 'true');
  await page.evaluate(() => {
    window.api.vault.lock = async () => {
      throw new Error('Short vault error');
    };
  });
  await page.locator(`[data-tooltip="${en.viewToolbar.lockVault}"]`).first().click();
  await expect(alert).toContainText('Short vault error');
  await expect(alert).not.toHaveAttribute('data-stacked');

  const nextBtn = alert.getByRole('button', { name: en.common.next });
  await nextBtn.focus();
  await page.keyboard.press('Enter');
  await expect(alert).toHaveAttribute('data-stacked', 'true');
  await expect(alert.getByRole('button', { name: en.common.next })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(alert).not.toHaveAttribute('data-stacked');
  await expect(alert.getByRole('button', { name: en.common.next })).toBeFocused();
});

test('narrow split Transfers and Log headers keep all action buttons unclipped in long locales', async ({
  page,
}) => {
  await page.setViewportSize({ width: 480, height: 620 });
  await page.goto('/test/visual/visual.html?lang=de');
  await expect(page.locator('.transfer-item').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  await page.evaluate(() => {
    const store = (
      window as unknown as {
        transferStore: { setTransfersStore: (_items: Record<string, unknown>) => void };
      }
    ).transferStore;
    store.setTransfersStore({
      act1: {
        id: 'act1',
        name: 'archive.tar.gz',
        direction: 'up',
        protocol: 'sftp',
        connectionId: 'visual-remote',
        localFile: 'C:/archive.tar.gz',
        remoteTarget: '/archive.tar.gz',
        status: 'progress',
        bytes: 50_000,
        total: 100_000,
        startedAt: Date.now() - 5000,
      },
      err1: {
        id: 'err1',
        name: 'failed.bin',
        direction: 'up',
        protocol: 'sftp',
        connectionId: 'visual-remote',
        localFile: 'C:/failed.bin',
        remoteTarget: '/failed.bin',
        status: 'error',
        errorMessage: 'Denied',
        bytes: 0,
        total: 1024,
        startedAt: Date.now() - 2000,
      },
    });
  });

  await page.locator('[data-action="toggle-log"]').first().click();
  await expect(page.locator('.log-panel')).toBeVisible();

  const headerClip = await page.evaluate(() =>
    ['.transfer-queue-header', '.log-panel-header'].map((selector) => {
      const header = document.querySelector<HTMLElement>(selector)!;
      const hr = header.getBoundingClientRect();
      const clipped = [...header.querySelectorAll<HTMLButtonElement>('button')]
        .filter((btn) => getComputedStyle(btn).display !== 'none')
        .filter((btn) => {
          const br = btn.getBoundingClientRect();
          return br.width > 0 && (br.right > hr.right + 0.5 || br.left < hr.left - 0.5);
        })
        .map((btn) => btn.dataset.action ?? btn.getAttribute('aria-label'));
      return { selector, overflowX: header.scrollWidth - header.clientWidth, clipped };
    }),
  );
  for (const entry of headerClip) {
    expect(entry.overflowX, `${entry.selector} overflowed horizontally`).toBeLessThanOrEqual(0);
    expect(entry.clipped, `${entry.selector} clipped buttons`).toEqual([]);
  }
  const overallPctUnclipped = await page.evaluate(() => {
    const header = document.querySelector<HTMLElement>('.transfer-queue-header')!;
    const pct = header.querySelector<HTMLElement>('.transfer-overall-pct');
    if (!pct) return false;
    const hr = header.getBoundingClientRect();
    const pr = pct.getBoundingClientRect();
    return pr.width > 0 && pr.left >= hr.left && pr.right <= hr.right + 0.5;
  });
  expect(overallPctUnclipped).toBe(true);

  // Dragging the split narrower (< 205px) hides both overall progress and its leading divider.
  const splitResizer = (await page.locator('.narrow-sections .pane-resizer').boundingBox())!;
  await page.mouse.move(splitResizer.x + splitResizer.width / 2, splitResizer.y + 40);
  await page.mouse.down();
  await page.mouse.move(190, splitResizer.y + 40, { steps: 6 });
  await page.mouse.up();

  const ultraNarrow = await page.evaluate(() => {
    const header = document.querySelector<HTMLElement>('.transfer-queue-header')!;
    const divider = header.querySelector<HTMLElement>('.toolbar-divider');
    const overall = header.querySelector<HTMLElement>('.transfer-overall');
    return {
      overflowX: header.scrollWidth - header.clientWidth,
      dividerDisplay: divider ? getComputedStyle(divider).display : 'none',
      overallDisplay: overall ? getComputedStyle(overall).display : 'none',
    };
  });
  expect(ultraNarrow.overflowX).toBeLessThanOrEqual(0);
  expect(ultraNarrow.dividerDisplay).toBe('none');
  expect(ultraNarrow.overallDisplay).toBe('none');
});

test('pane error strip slides over and uncovers pane summary without jumping the file list', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 700 });
  await page.goto('/test/visual/visual.html?lang=en');
  const pane = page.locator('.pane[data-side="a"]');
  const summary = pane.locator('.pane-summary');
  const list = pane.locator('.pane-list');
  await expect(summary).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  const baseline = await pane.evaluate((el) => {
    const s = el.querySelector<HTMLElement>('.pane-summary')!.getBoundingClientRect();
    const l = el.querySelector<HTMLElement>('.pane-list')!.getBoundingClientRect();
    return { summaryTop: s.top, summaryHeight: s.height, listBottom: l.bottom };
  });

  // Trigger a 1-line error over the summary bar via local refresh failure.
  await page.evaluate(() => {
    let call = 0;
    window.api.fsLocal.list = async () => {
      call += 1;
      if (call === 1) return { ok: false, path: '', entries: [], error: 'Access denied' };
      return {
        ok: false,
        path: '',
        entries: [],
        error: [
          'EACCES: denied read /srv/data/01.dat',
          'EIO: stale handle /var/tmp/02.bin',
          'EBUSY: locked /opt/sync/03.cfg',
          'FTP 421: peer reset /home/box/04.log',
          'TLS 408: broken pipe /mnt/drop/05.idx',
        ].join('\n'),
      };
    };
  });

  // Sample open frames of the 1-line replacement animation.
  await pane.evaluate((el) => {
    const samples: { t: number; listBottom: number; hasSummary: boolean }[] = [];
    Reflect.set(window, '__paneOpenSamples', samples);
    const mo = new MutationObserver(() => {
      const strip = el.querySelector<HTMLElement>('.pane-error-bar');
      if (!strip || strip.getAttribute('data-replace-anim') !== 'true') return;
      const anim = strip.getAnimations()[0];
      if (!anim) return;
      const listEl = el.querySelector<HTMLElement>('.pane-list')!;
      for (const t of [0, 40, 80, 120, 160]) {
        anim.currentTime = t;
        samples.push({
          t,
          listBottom: listEl.getBoundingClientRect().bottom,
          hasSummary: Boolean(el.querySelector('.pane-summary')),
        });
      }
      mo.disconnect();
    });
    mo.observe(el, { childList: true, subtree: true, attributes: true });
  });

  await list.click();
  await page.keyboard.press('F5');
  const alert = pane.locator('.pane-error-bar[role="alert"]');
  await expect(alert).toContainText('Access denied');
  await expect(alert).not.toHaveClass(/is-opening/);
  await expect(summary).toHaveCount(0);

  const openSamples = await page.evaluate(
    () =>
      Reflect.get(window, '__paneOpenSamples') as {
        t: number;
        listBottom: number;
        hasSummary: boolean;
      }[],
  );
  expect(openSamples.length).toBeGreaterThanOrEqual(4);
  for (const sample of openSamples) {
    expect(sample.hasSummary).toBe(true);
    expect(Math.abs(sample.listBottom - baseline.listBottom)).toBeLessThanOrEqual(1.5);
  }

  // Trigger a 3-line multiline error on top, then dismiss back to the summary bar.
  await list.click();
  await page.keyboard.press('F5');
  await expect(alert).toContainText('EACCES: denied read /srv/data/01.dat');
  await expect(alert).not.toHaveAttribute('data-height-animating');
  // Dismiss the first error so the 3-line error is the sole error before closing.
  await alert.getByRole('button', { name: en.common.close }).click();
  await expect(alert).toContainText('Access denied');
  await expect(alert).not.toHaveAttribute('data-height-animating');
  // Re-trigger the 3-line error alone by replacing via a second F5? Even simpler:
  // dismiss the 1-line error first and verify zero list jump while summary is uncovered.
  await pane.evaluate((el) => {
    const samples: { t: number; listBottom: number; summaryTop: number | null }[] = [];
    Reflect.set(window, '__paneCloseSamples', samples);
    const mo = new MutationObserver(() => {
      const strip = el.querySelector<HTMLElement>('.pane-error-bar.is-closing');
      if (!strip || strip.getAttribute('data-replace-anim') !== 'true') return;
      const anim = strip.getAnimations()[0];
      if (!anim) return;
      const listEl = el.querySelector<HTMLElement>('.pane-list')!;
      const sumEl = el.querySelector<HTMLElement>('.pane-summary');
      for (const t of [0, 40, 80, 120, 160]) {
        anim.currentTime = t;
        samples.push({
          t,
          listBottom: listEl.getBoundingClientRect().bottom,
          summaryTop: sumEl ? sumEl.getBoundingClientRect().top : null,
        });
      }
      mo.disconnect();
    });
    mo.observe(el, { childList: true, subtree: true, attributes: true });
  });

  await alert.getByRole('button', { name: en.common.close }).click();
  await expect(alert).toHaveCount(0);
  await expect(summary).toBeVisible();

  const closeSamples = await page.evaluate(
    () =>
      Reflect.get(window, '__paneCloseSamples') as {
        t: number;
        listBottom: number;
        summaryTop: number | null;
      }[],
  );
  expect(closeSamples.length).toBeGreaterThanOrEqual(4);
  for (const sample of closeSamples) {
    expect(sample.summaryTop).not.toBeNull();
    expect(Math.abs(sample.summaryTop! - baseline.summaryTop)).toBeLessThanOrEqual(1.5);
    expect(Math.abs(sample.listBottom - baseline.listBottom)).toBeLessThanOrEqual(1.5);
  }

  // Trigger a 3-line multiline error directly over summary and close it: list must never
  // overshoot below summaryTop and summary must never peek above the taller error strip.
  await list.click();
  await page.keyboard.press('F5');
  await expect(alert).toContainText('EACCES: denied read /srv/data/01.dat');
  await expect(alert).not.toHaveClass(/is-opening/);

  await pane.evaluate((el) => {
    const samples: {
      t: number;
      listBottom: number;
      summaryTop: number;
      stripTop: number;
      stripHeight: number;
    }[] = [];
    Reflect.set(window, '__paneMultiCloseSamples', samples);
    const mo = new MutationObserver(() => {
      const strip = el.querySelector<HTMLElement>('.pane-error-bar.is-closing');
      if (!strip || strip.getAttribute('data-replace-anim') !== 'true') return;
      const anim = strip.getAnimations()[0];
      if (!anim) return;
      const listEl = el.querySelector<HTMLElement>('.pane-list')!;
      const sumEl = el.querySelector<HTMLElement>('.pane-summary')!;
      for (const t of [0, 30, 60, 100, 120, 140, 150, 160]) {
        anim.currentTime = t;
        const sr = strip.getBoundingClientRect();
        samples.push({
          t,
          listBottom: listEl.getBoundingClientRect().bottom,
          summaryTop: sumEl.getBoundingClientRect().top,
          stripTop: sr.top,
          stripHeight: sr.height,
        });
      }
      mo.disconnect();
    });
    mo.observe(el, { childList: true, subtree: true, attributes: true });
  });

  await alert.getByRole('button', { name: en.common.close }).click();
  await expect(alert).toHaveCount(0);
  await expect(summary).toBeVisible();

  const multiClose = await page.evaluate(
    () =>
      Reflect.get(window, '__paneMultiCloseSamples') as {
        t: number;
        listBottom: number;
        summaryTop: number;
        stripTop: number;
        stripHeight: number;
      }[],
  );
  expect(multiClose.length).toBeGreaterThanOrEqual(5);
  for (const sample of multiClose) {
    // File list never overshoots below the resting summary top border.
    expect(sample.listBottom).toBeLessThanOrEqual(baseline.summaryTop + 1.5);
    if (sample.stripHeight > baseline.summaryHeight + 1) {
      // Phase 1 (H -> S): summary stays 100% covered behind the retracting error strip.
      expect(sample.stripTop).toBeLessThanOrEqual(sample.summaryTop + 1);
    } else {
      // Phase 2 (S -> 0): summary stays locked to the exact pixel with no 1px border-floor hop.
      expect(Math.abs(sample.summaryTop - baseline.summaryTop)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(sample.listBottom - baseline.listBottom)).toBeLessThanOrEqual(0.5);
    }
  }
});
