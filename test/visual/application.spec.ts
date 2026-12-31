import { expect, test } from '@playwright/test';
import type { Locator, Page } from 'playwright-core';
import en from '../../src/i18n/locales/en.json' with { type: 'json' };
import ru from '../../src/i18n/locales/ru.json' with { type: 'json' };

async function waitForAnimations(locator: Locator) {
  await locator.evaluate((el) =>
    Promise.all(el.getAnimations().map((animation) => animation.finished.catch(() => {}))),
  );
}

async function openHarness(page: Page, language?: string) {
  await page.goto(
    language ? `/test/visual/visual.html?lang=${language}` : '/test/visual/visual.html',
  );
  await expect(page.locator('.pane-list').first()).toBeVisible();
  await expect(page.getByText('Production', { exact: true }).first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}
async function disconnectPane(page: Page, side: 'a' | 'b' = 'b') {
  const pane = page.locator(`.pane[data-side="${side}"]`);
  const disconnectBtn = pane.locator('.connect-toggle-btn.state-connected');
  if (await disconnectBtn.isVisible()) {
    await disconnectBtn.click();
    return;
  }
  const fileMenu = page.locator('.menu-bar-trigger[data-menu="file"]');
  if (await fileMenu.isVisible()) {
    await fileMenu.click();
    await page.locator('.menu-item[data-action="disconnect"]').click();
  }
}

async function openBookmarks(page: Page) {
  const bookmarksMenu = page.locator('.menu-bar-trigger[data-menu="bookmarks"]');
  if (await bookmarksMenu.isVisible()) {
    await bookmarksMenu.click();
    await page.locator('.menu-item[data-action="manage-bookmarks"]').click();
    return;
  }
  const paneB = page.locator('.pane[data-side="b"]');
  const bookmarkIconBtn = paneB.locator('.pane-source-wrap button:has(.icon-bookmark)');
  if (await bookmarkIconBtn.isVisible()) {
    await bookmarkIconBtn.click();
    return;
  }
  await disconnectPane(page, 'b');
  await page.locator('.pane[data-side="b"] .pane-connect-empty button').first().click();
}

/** The app applies `dir` asynchronously, once `changeLanguage` resolves — so a
 * screenshot taken before that lands would be a left-to-right render under an
 * Arabic locale, which is neither layout and would bake in as a false
 * baseline. */
async function openRtlHarness(page: Page) {
  await openHarness(page, 'ar');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await page.evaluate(() => document.fonts.ready);
}

test('desktop workspace @snapshot', async ({ page }) => {
  await openHarness(page);
  await expect(page.locator('.pane-path .crumb[data-drop-path="/var/www"]')).toHaveCSS(
    'font-variant-ligatures',
    'none',
  );
  await expect(page).toHaveScreenshot('workspace-desktop.png');
});

test('startup defers optional dialogs until they are opened', async ({ page }) => {
  // Built, a dialog is a chunk with no name of its own: opening one must load
  // a script that the start did not.
  const scripts: string[] = [];
  page.on('request', (request) => {
    if (request.resourceType() === 'script') scripts.push(request.url());
  });
  await openHarness(page);
  const atStart = new Set(scripts);
  expect(scripts.filter((url) => /(SiteManagerDialog|OpenWithDialog)/.test(url))).toEqual([]);
  await page.locator(`button[data-tooltip="${en.menu.file.saveConnection}"]`).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(scripts.filter((url) => !atStart.has(url)).length).toBeGreaterThan(0);
});

test('narrow workspace @snapshot', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 720 });
  await openHarness(page);
  await expect(page).toHaveScreenshot('workspace-narrow.png');
});

/* Dragging the transfer queue up collapses the panes to their title and path
   rows. The panes start on a fraction of a pixel below the 28.8px title bar,
   and a pane that rounds that fraction too tall shows the top of its column
   header between the path and the transfer queue. */
for (const log of [false, true]) {
  test(`transfer queue dragged to the top stops at the pane headers with the log ${
    log ? 'shown' : 'hidden'
  }`, async ({ page }) => {
    await openHarness(page);
    const resizers = page.locator('.section-resizer');
    await expect(resizers).toHaveCount(1);
    if (log) {
      await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
      await expect(resizers).toHaveCount(2);
      await waitForAnimations(page.locator('.log-panel'));
    }
    const box = (await resizers.first().boundingBox())!;
    await page.mouse.move(box.x + 200, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 200, 0, { steps: 10 });
    await page.mouse.up();
    const overhangs = await page
      .locator('.pane')
      .evaluateAll((panes) =>
        panes.map(
          (pane) =>
            pane.getBoundingClientRect().bottom -
            pane.querySelector('.pane-path:not(.pane-path-measure)')!.getBoundingClientRect()
              .bottom,
        ),
      );
    expect(overhangs).toHaveLength(2);
    for (const overhang of overhangs) {
      expect(overhang).toBeLessThanOrEqual(0);
      expect(overhang).toBeGreaterThanOrEqual(-1);
    }
  });
}

/* Eighteen files branch on `dir === 'rtl'` by hand — drag offsets, column
   resize signs, menu anchors — and until these two baselines existed nothing
   rendered that branch at all. They also stand in for the CSS that has no
   other test: the truncation masks and the transfer columns' alignment, both
   of which read the wrong edge if they slip back to a physical direction. */
test('rtl workspace @snapshot', async ({ page }) => {
  await openRtlHarness(page);
  await expect(page).toHaveScreenshot('workspace-rtl.png');
});

test('rtl narrow workspace @snapshot', async ({ page }) => {
  // Narrow enough that the transfer queue's own columns truncate, which is
  // what puts the fade masks and their direction into the frame.
  await page.setViewportSize({ width: 900, height: 720 });
  await openRtlHarness(page);
  await expect(page).toHaveScreenshot('workspace-rtl-narrow.png');
});

/* A file name runs left to right inside an RTL window. Too long for its cell,
   it has to lose its end, not its start; short, it keeps to the right. */
test('rtl cuts a long file name at its end', async ({ page }) => {
  await openRtlHarness(page);
  const edges = await page.evaluate(() =>
    ['.row .name > bdi', '.t-name > bdi'].map((selector) => {
      const name = document.querySelector(selector)!;
      const cell = name.parentElement!;
      const fits = cell.getBoundingClientRect().right - name.getBoundingClientRect().right;
      cell.style.flex = 'none';
      cell.style.width = '40px';
      const box = cell.getBoundingClientRect();
      const text = name.getBoundingClientRect();
      return { fits, start: text.left - box.left, end: text.right - box.right };
    }),
  );
  for (const { fits, start, end } of edges) {
    expect(Math.abs(fits)).toBeLessThan(1);
    expect(Math.abs(start)).toBeLessThan(1);
    expect(end).toBeGreaterThan(0);
  }
});

/* Pressing a pane toolbar button changes its surface fill without shifting it
   vertically, so its bottom border stays inside the clipped toolbar row. */
test('pressed pane toolbar button stays inside the toolbar clip', async ({ page }) => {
  await openHarness(page);
  const home = page
    .locator('.pane-toolbar')
    .first()
    .locator(`button[data-tooltip="${en.filePane.homeFolder}"]`);
  await expect(home).toBeEnabled();
  const box = await home.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  const hovered = await home.evaluate((button) => ({
    background: getComputedStyle(button).backgroundColor,
    top: button.getBoundingClientRect().top,
  }));
  await page.mouse.down();
  const geometry = await home.evaluate((button) => ({
    transform: getComputedStyle(button).transform,
    background: getComputedStyle(button).backgroundColor,
    buttonTop: button.getBoundingClientRect().top,
    buttonBottom: button.getBoundingClientRect().bottom,
    clipBottom: button.closest('.pane-toolbar')!.getBoundingClientRect().bottom,
  }));
  await page.mouse.up();
  expect(geometry.transform).toBe('none');
  expect(geometry.buttonTop).toBe(hovered.top);
  expect(geometry.background).not.toBe(hovered.background);
  expect(geometry.buttonBottom).toBeLessThanOrEqual(geometry.clipBottom);
});

test('settings dialog @snapshot', async ({ page }) => {
  await openHarness(page);
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  await page.getByRole('menuitem', { name: 'Settings…' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page).toHaveScreenshot('settings-dialog.png');
});

test('site manager dialog @snapshot', async ({ page }) => {
  await openHarness(page);
  await page.getByRole('menuitem', { name: 'Bookmarks' }).click();
  await page.getByRole('menuitem', { name: 'Manage Bookmarks…' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page).toHaveScreenshot('site-manager-dialog.png');
});

test('site manager list errors animate upward inside the inspector column without resizing the dialog', async ({
  page,
}) => {
  await openHarness(page, 'en');
  await openBookmarks(page);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await waitForAnimations(dialog);
  await dialog.locator('.site-manage-row.is-site').first().click();
  const body = dialog.locator('.bm-body');
  const inspector = dialog.locator('.bm-inspector');
  const scroll = dialog.locator('.bm-inspector-scroll');
  const beforeDialog = (await dialog.boundingBox())!;
  const beforeBody = (await body.boundingBox())!;
  const beforeScroll = (await scroll.boundingBox())!;

  await page.evaluate(() => {
    window.api.sites.saveFolder = async () => ({ ok: false, error: 'Folder save failed' });
    const observed: { hasOpening: boolean; animNames: string[]; midHeight: number | null } = {
      hasOpening: false,
      animNames: [],
      midHeight: null,
    };
    Reflect.set(window, '__stripObs', observed);
    const mo = new MutationObserver(() => {
      const el = document.querySelector<HTMLElement>('.site-manager-error');
      if (!el) return;
      if (el.classList.contains('is-opening')) {
        observed.hasOpening = true;
        const anims = el.getAnimations();
        observed.animNames = anims.map((a) => (a as CSSAnimation).animationName ?? '');
        const anim = anims[0];
        if (anim) {
          anim.currentTime = 40;
          observed.midHeight = el.getBoundingClientRect().height;
        }
        mo.disconnect();
      }
    });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true });
  });

  await dialog.locator('button[data-action="add-folder"]').click();
  const input = dialog.getByRole('textbox', { name: en.siteManagerDialog.folderNamePlaceholder });
  await input.fill('Broken');
  await input.press('Enter');

  const alert = dialog.getByRole('alert');
  await expect(alert).toContainText('Folder save failed');
  await expect(alert).not.toHaveClass(/is-opening/);

  const obs = await page.evaluate(() => Reflect.get(window, '__stripObs'));
  const withErrorDialog = (await dialog.boundingBox())!;
  const withErrorBody = (await body.boundingBox())!;
  const withErrorInspector = (await inspector.boundingBox())!;
  const withErrorScroll = (await scroll.boundingBox())!;
  const alertBox = (await alert.boundingBox())!;

  expect(obs.hasOpening).toBe(true);
  expect(obs.animNames).toContain('status-strip-in');
  expect(obs.midHeight).toBeGreaterThan(0);
  expect(obs.midHeight).toBeLessThan(alertBox.height);
  expect(Math.abs(withErrorDialog.height - beforeDialog.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(withErrorBody.height - beforeBody.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(alertBox.x - withErrorInspector.x)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(alertBox.width - withErrorInspector.width)).toBeLessThanOrEqual(1.5);
  expect(
    Math.abs(alertBox.y + alertBox.height - (withErrorInspector.y + withErrorInspector.height)),
  ).toBeLessThanOrEqual(1.5);
  expect(
    Math.abs(beforeScroll.height - withErrorScroll.height - alertBox.height),
  ).toBeLessThanOrEqual(2);

  await alert.getByRole('button', { name: en.common.close }).click();
  await expect(alert).toHaveCount(0);
  const afterDialog = (await dialog.boundingBox())!;
  const afterBody = (await body.boundingBox())!;
  const afterScroll = (await scroll.boundingBox())!;
  expect(Math.abs(afterDialog.height - beforeDialog.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(afterBody.height - beforeBody.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(afterScroll.height - beforeScroll.height)).toBeLessThanOrEqual(1);
});

test('site manager error strip stacks errors, keeps scrollbar behind buttons, and supports drag resize', async ({
  page,
}) => {
  await openHarness(page, 'en');
  await openBookmarks(page);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await waitForAnimations(dialog);
  const beforeDialog = (await dialog.boundingBox())!;

  await page.evaluate(() => {
    let call = 0;
    window.api.sites.saveFolder = async () => {
      call += 1;
      if (call === 1) {
        return {
          ok: false,
          error: [
            'SFTP 503: timeout reading /srv/data/01.dat',
            'DAV 423: locked target /var/tmp/02.dat',
            'EACCES: denied write to /opt/sync/03.cfg',
            'FTP 421: peer reset on /home/box/04.log',
            'TLS 408: broken pipe at /mnt/drop/05.bin',
            'EIO: stale handle on /etc/conf/06.idx',
            'EBUSY: quota hit in /srv/data/07.tmp',
            'ENOENT: checksum fail /var/tmp/08.pak',
          ].join('\n'),
        };
      }
      return { ok: false, error: 'Second short failure' };
    };
  });

  // Trigger 8-line error.
  await dialog.locator('button[data-action="add-folder"]').click();
  const input = dialog.getByRole('textbox', { name: en.siteManagerDialog.folderNamePlaceholder });
  await input.fill('First');
  await input.press('Enter');

  const alert = dialog.getByRole('alert');
  await expect(alert).toContainText('SFTP 503: timeout reading /srv/data/01.dat');
  await expect(alert).not.toHaveClass(/is-opening/);

  // Scrollbar belongs to the outer scroll container (to the right of buttons), not the text column.
  const layout = await alert.evaluate((el) => {
    const scrollEl = el.querySelector<HTMLElement>('.status-strip-error-scroll')!;
    const textEl = el.querySelector<HTMLElement>('.status-strip-error-text')!;
    const actionsEl = el.querySelector<HTMLElement>('.status-strip-error-actions')!;
    const scrollRect = scrollEl.getBoundingClientRect();
    const actionsRect = actionsEl.getBoundingClientRect();
    const scrollStyle = getComputedStyle(scrollEl);
    const lineHeight = parseFloat(scrollStyle.lineHeight);
    const padY = (parseFloat(scrollStyle.getPropertyValue('--strip-pad-y')) || 0) * 2;
    return {
      scrollOverflow: scrollStyle.overflowY,
      textOverflow: getComputedStyle(textEl).overflowY,
      scrollOverflows: scrollEl.scrollHeight > scrollEl.clientHeight,
      scrollClientHeight: scrollEl.clientHeight,
      lineHeight,
      padY,
      multiline: el.getAttribute('data-multiline'),
      actionsInsideClientWidth: actionsRect.right <= scrollRect.left + scrollEl.clientWidth + 1,
      actionsBottom: actionsRect.bottom,
      initialHeight: el.getBoundingClientRect().height,
    };
  });
  expect(layout.scrollOverflow).toBe('auto');
  expect(layout.textOverflow).not.toBe('auto');
  expect(layout.scrollOverflows).toBe(true);
  expect(layout.actionsInsideClientWidth).toBe(true);
  expect(layout.multiline).toBe('true');
  // Unobstructed text viewport holds exactly 4 lines between sticky 4px masks so line 5 never peeks.
  expect(layout.scrollClientHeight - layout.padY).toBe(layout.lineHeight * 4);

  // Drag top resizer upward to expand without resizing dialog or shifting footer.
  const resizer = alert.locator('.status-strip-resizer');
  await expect(resizer).toBeVisible();
  const resizerBox = (await resizer.boundingBox())!;
  const startX = resizerBox.x + resizerBox.width / 2;
  const startY = resizerBox.y + resizerBox.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX, startY - 42, { steps: 6 });
  await page.mouse.up();

  const expanded = await alert.evaluate((el) => {
    const scrollEl = el.querySelector<HTMLElement>('.status-strip-error-scroll')!;
    return {
      stripHeight: el.getBoundingClientRect().height,
      scrollClientHeight: scrollEl.clientHeight,
      lineHeight: parseFloat(getComputedStyle(scrollEl).lineHeight),
    };
  });
  // Dragged height follows the pointer smoothly rather than jumping in 16px steps.
  expect(Math.abs(expanded.stripHeight - (layout.initialHeight + 42))).toBeLessThanOrEqual(2);
  expect(expanded.scrollClientHeight % expanded.lineHeight).not.toBe(0);
  const expandedDialog = (await dialog.boundingBox())!;
  expect(Math.abs(expandedDialog.height - beforeDialog.height)).toBeLessThanOrEqual(1);

  // Double-click resizer collapses back to the default 4-line height.
  await resizer.dblclick();
  await expect
    .poll(async () => (await alert.boundingBox())!.height)
    .toBeLessThanOrEqual(layout.initialHeight + 2);

  // Trigger a second (1-line) error on top: shrinks smoothly while actions stay anchored at bottom.
  await dialog.locator('button[data-action="add-folder"]').click();
  const input2 = dialog.getByRole('textbox', { name: en.siteManagerDialog.folderNamePlaceholder });
  await input2.fill('Second');
  await input2.press('Enter');

  await expect(alert).toContainText('Second short failure');
  await expect(alert.locator('.status-strip-error-count')).toHaveText('1/2');
  await expect(alert).not.toHaveAttribute('data-height-animating');

  // Observe action-button vertical stability during BOTH growing (1 -> 4 lines) and shrinking (4 -> 1 line).
  const observeButtonDrift = async (trigger: () => Promise<void>) => {
    await alert.evaluate((el) => {
      const samples: {
        t: number;
        stripHeight: number;
        actionsBottom: number;
        textOpacity: string;
      }[] = [];
      Reflect.set(window, '__heightAnimSamples', samples);
      const mo = new MutationObserver(() => {
        if (!el.hasAttribute('data-height-animating')) return;
        const anim = el.getAnimations().find((a) => !(a instanceof CSSAnimation));
        const actions = el.querySelector<HTMLElement>('.status-strip-error-actions')!;
        const text = el.querySelector<HTMLElement>('.status-strip-error-text')!;
        if (anim) {
          for (const t of [0, 40, 80, 120, 160]) {
            anim.currentTime = t;
            samples.push({
              t,
              stripHeight: el.getBoundingClientRect().height,
              actionsBottom: actions.getBoundingClientRect().bottom,
              textOpacity: getComputedStyle(text).opacity,
            });
          }
        }
        mo.disconnect();
      });
      mo.observe(el, { attributes: true, attributeFilter: ['data-height-animating'] });
    });
    await trigger();
    await expect(alert).not.toHaveAttribute('data-height-animating');
    return page.evaluate(
      () =>
        Reflect.get(window, '__heightAnimSamples') as {
          t: number;
          stripHeight: number;
          actionsBottom: number;
          textOpacity: string;
        }[],
    );
  };

  // Grow via circular wrap: 1/2 (1 line) -> previous -> 2/2 (4 lines visible)
  await expect(alert.getByRole('button', { name: en.common.previous })).toBeEnabled();
  await expect(alert.getByRole('button', { name: en.common.next })).toBeEnabled();
  const growSamples = await observeButtonDrift(() =>
    alert.getByRole('button', { name: en.common.previous }).click(),
  );
  await expect(alert).toContainText('SFTP 503: timeout reading /srv/data/01.dat');
  await expect(alert.locator('.status-strip-error-count')).toHaveText('2/2');
  expect(growSamples.length).toBeGreaterThanOrEqual(3);
  for (const sample of growSamples) {
    expect(Math.abs(sample.actionsBottom - layout.actionsBottom)).toBeLessThanOrEqual(1.5);
    expect(sample.textOpacity).toBe('1');
  }

  // Shrink via circular wrap: 2/2 (4 lines visible) -> next -> 1/2 (1 line)
  await expect(alert.getByRole('button', { name: en.common.next })).toBeEnabled();
  const shrinkSamples = await observeButtonDrift(() =>
    alert.getByRole('button', { name: en.common.next }).click(),
  );
  await expect(alert).toContainText('Second short failure');
  expect(shrinkSamples.length).toBeGreaterThanOrEqual(3);
  for (const sample of shrinkSamples) {
    expect(Math.abs(sample.actionsBottom - layout.actionsBottom)).toBeLessThanOrEqual(1.5);
    expect(sample.textOpacity).toBe('1');
  }

  // Dismissing the taller 2/2 error smoothly shrinks to the 1-line error without shifting buttons.
  await alert.getByRole('button', { name: en.common.next }).click();
  await expect(alert).not.toHaveAttribute('data-height-animating');
  const dismissShrinkSamples = await observeButtonDrift(() =>
    alert.getByRole('button', { name: en.common.close }).click(),
  );
  await expect(alert).toContainText('Second short failure');
  await expect(alert.locator('.status-strip-error-count')).toHaveCount(0);
  expect(dismissShrinkSamples.length).toBeGreaterThanOrEqual(3);
  for (const sample of dismissShrinkSamples) {
    expect(Math.abs(sample.actionsBottom - layout.actionsBottom)).toBeLessThanOrEqual(1.5);
    expect(sample.textOpacity).toBe('1');
  }
});

test('settings dialog docks stacked save errors above the footer without resizing or riding inside tabs', async ({
  page,
}) => {
  await openHarness(page, 'en');
  await page.evaluate(() => {
    let call = 0;
    // Ignore debounced startup recentSiteIds flushes from auto-reconnecting the fixture tab.
    window.api.settings.set = async (patch) => {
      if (!('saveSessionOnExit' in patch)) return { ok: true };
      call += 1;
      if (call === 1) {
        return {
          ok: false,
          error: 'settings.json',
          errorCode: 'storeNotWritable',
        };
      }
      return { ok: false, error: 'Disk full', errorCode: 'storageFull' };
    };
  });

  await page.locator('.view-toolbar-settings').click();
  const dialog = page.locator('.modal-settings');
  await expect(dialog).toBeVisible();
  await waitForAnimations(dialog);
  const footer = dialog.locator('.modal-footer');
  const layout = dialog.locator('.settings-layout');
  const beforeDialog = (await dialog.boundingBox())!;
  const beforeFooter = (await footer.boundingBox())!;
  const beforeLayout = (await layout.boundingBox())!;

  await dialog.getByRole('checkbox', { name: en.settings.saveSessionOnExit }).click();
  await dialog.getByRole('button', { name: en.common.save }).click();

  const alert = dialog.getByRole('alert');
  await expect(alert).toContainText('settings.json');
  await expect(alert).not.toHaveClass(/is-opening/);

  const placement = await alert.evaluate((el) => {
    const dialogEl = el.closest('.modal-settings')!;
    const navEl = dialogEl.querySelector('.settings-nav')!;
    const panelEl = dialogEl.querySelector('.settings-panel')!;
    const footerEl = dialogEl.querySelector('.modal-footer')!;
    const alertRect = el.getBoundingClientRect();
    const navRect = navEl.getBoundingClientRect();
    const panelRect = panelEl.getBoundingClientRect();
    const footerRect = footerEl.getBoundingClientRect();
    return {
      insideSettingsPanel: el.closest('.settings-panel') !== null,
      matchesPanelColumn:
        Math.abs(alertRect.left - panelRect.left) <= 1.5 &&
        Math.abs(alertRect.width - panelRect.width) <= 1.5,
      sitsAboveFooter: Math.abs(alertRect.bottom - footerRect.top) <= 1.5,
      navReachesFooter: Math.abs(navRect.bottom - footerRect.top) <= 1.5,
    };
  });
  expect(placement.insideSettingsPanel).toBe(false);
  expect(placement.matchesPanelColumn).toBe(true);
  expect(placement.sitsAboveFooter).toBe(true);
  expect(placement.navReachesFooter).toBe(true);

  const afterDialog = (await dialog.boundingBox())!;
  const afterFooter = (await footer.boundingBox())!;
  const afterLayout = (await layout.boundingBox())!;
  expect(Math.abs(afterDialog.height - beforeDialog.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(afterFooter.y - beforeFooter.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(afterLayout.height - beforeLayout.height)).toBeLessThanOrEqual(1);

  // Switching categories keeps the strip stationary above the footer, never inside a tab.
  const beforeSwitchRect = (await alert.boundingBox())!;
  await dialog.locator('.settings-nav-item[data-category="interface"]').click();
  const afterSwitchRect = (await alert.boundingBox())!;
  expect(Math.abs(afterSwitchRect.y - beforeSwitchRect.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(afterSwitchRect.width - beforeSwitchRect.width)).toBeLessThanOrEqual(1);

  // Retrying Save stacks the second error on top with pager controls.
  await dialog.getByRole('button', { name: en.common.save }).click();
  await expect(alert).toContainText(en.errors.diskFull);
  await expect(alert.locator('.status-strip-error-count')).toHaveText('1/2');
});

test('Save connection opens the prefilled bookmark form and saves edits', async ({ page }) => {
  await openHarness(page, 'en');
  await page.evaluate(() => {
    window.api.sites.save = async (payload) => {
      Reflect.set(window, 'savedSitePayload', payload);
      return { ok: true };
    };
  });
  await page.locator(`button[data-tooltip="${en.menu.file.saveConnection}"]`).click();
  const dialog = page.getByRole('dialog', { name: en.siteManagerDialog.titleNew });
  await expect(
    dialog.getByRole('textbox', { name: en.siteManagerDialog.fields.name, exact: true }),
  ).toHaveValue('sftp.example.com');
  await expect(
    dialog.getByRole('textbox', { name: en.connectionBar.fields.address, exact: true }),
  ).toHaveValue('sftp.example.com');
  await expect(
    dialog.getByRole('textbox', { name: en.connectionBar.fields.port, exact: true }),
  ).toHaveValue('22');
  await expect(
    dialog.getByRole('textbox', { name: en.connectionBar.fields.user, exact: true }),
  ).toHaveValue('deploy');
  await expect(
    dialog.getByRole('textbox', { name: en.siteManagerDialog.fields.remotePath, exact: true }),
  ).toHaveValue('/var/www');
  await dialog
    .getByRole('textbox', { name: en.connectionBar.fields.address, exact: true })
    .fill('new.example.com');
  await dialog.getByRole('button', { name: 'Folder', exact: true }).click();
  await expect(page.getByRole('option', { name: 'No folder' })).toBeVisible();
  await page.getByRole('option', { name: 'No folder' }).click();
  await dialog.getByRole('button', { name: en.common.save, exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, 'savedSitePayload'))).toMatchObject({
    protocol: 'sftp',
    host: 'new.example.com',
    port: 22,
    user: 'deploy',
    remotePath: '/var/www',
    parentId: null,
  });
});

test('Save path opens the prefilled local-path form and keeps save errors visible', async ({
  page,
}) => {
  await openHarness(page, 'en');
  await page.evaluate(() => {
    window.api.sites.save = async () => ({ ok: false, error: 'Test save failed' });
  });
  await page.locator(`button[data-tooltip="${en.saveLocalPath.tooltip}"]`).click();
  const dialog = page.getByRole('dialog', { name: en.siteManagerDialog.titleNewLocalPath });
  await expect(
    dialog.getByRole('textbox', { name: en.siteManagerDialog.fields.name, exact: true }),
  ).toHaveValue('Projects');
  await expect(
    dialog.getByRole('textbox', { name: en.siteManagerDialog.fields.localPath, exact: true }),
  ).toHaveValue('C:\\Users\\developer\\Projects');
  await dialog.getByRole('button', { name: en.common.save, exact: true }).click();
  await expect(dialog.getByText('Test save failed')).toBeVisible();
  await page.evaluate(() => {
    window.api.sites.save = async (payload) => {
      Reflect.set(window, 'savedSitePayload', payload);
      return { ok: true };
    };
  });
  await dialog.getByRole('button', { name: en.common.save, exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, 'savedSitePayload'))).toMatchObject({
    kind: 'local',
    name: 'Projects',
    localPath: 'C:\\Users\\developer\\Projects',
    icon: 'bookmark',
    parentId: null,
  });
});

for (const { name, picker: selector } of [
  { name: 'Icon', picker: '.site-icon-dropdown' },
  { name: 'Color', picker: '.site-color-dropdown' },
]) {
  test(`${name.toLowerCase()} picker shows all 24 options in a 6 by 4 grid without scrolling`, async ({
    page,
  }) => {
    await openHarness(page);
    await openBookmarks(page);
    await page.getByRole('button', { name: 'New Bookmark' }).click();
    await page.getByRole('button', { name }).click();

    const picker = page.locator(selector);
    await expect(picker).toBeVisible();
    await expect(picker.getByRole('menuitemradio')).toHaveCount(24);
    const geometry = await picker.evaluate((menu) => {
      const grid = menu.querySelector('.menu-items')!;
      const style = getComputedStyle(grid);
      const contentHeight =
        grid.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      return {
        menuHeight: menu.clientHeight,
        contentHeight,
        clientHeight: grid.clientHeight,
        scrollHeight: grid.scrollHeight,
        columns: style.gridTemplateColumns,
      };
    });
    expect(geometry.columns.split(' ')).toHaveLength(6);
    expect(geometry.contentHeight).toBe(132);
    expect(geometry.scrollHeight).toBe(geometry.clientHeight);

    const lastOption = picker.getByRole('menuitemradio').last();
    await lastOption.click();
    await expect(picker).toHaveCount(0);
    await page.getByRole('button', { name }).click();
    await expect(picker.getByRole('menuitemradio').last()).toHaveAttribute('aria-checked', 'true');
    expect(
      await picker.evaluate((menu) => {
        const item = menu.querySelector('[aria-checked="true"]')!.getBoundingClientRect();
        const view = menu.getBoundingClientRect();
        return item.top >= view.top && item.bottom <= view.bottom;
      }),
    ).toBe(true);
  });
}

test('sort dropdown, more menu and expandable search fit without truncation', async ({ page }) => {
  for (const locale of [
    { language: 'en', strings: en },
    { language: 'ru', strings: ru },
  ]) {
    await openHarness(page, locale.language);
    await openBookmarks(page);

    const sortTrigger = page.locator('.modal-site-manager .site-manage-sort-trigger');
    await expect(sortTrigger).toBeVisible();
    await sortTrigger.click();
    const sortDropdown = page.locator('.site-manage-sort-dropdown');
    await expect(sortDropdown).toBeVisible();
    const sortCutoffs = await sortDropdown.evaluate((menu) =>
      [...menu.querySelectorAll('.menu-item-label')].map((label) => ({
        text: label.textContent,
        cut: label.scrollWidth - label.clientWidth,
      })),
    );
    expect(sortCutoffs).toHaveLength(3);
    for (const { text, cut } of sortCutoffs) {
      expect(cut, `${locale.language} sort "${text}"`).toBeLessThanOrEqual(1);
    }
    await sortDropdown
      .getByRole('option', { name: locale.strings.siteManagerDialog.sortName })
      .click();
    await expect(sortDropdown).toHaveCount(0);

    const moreTrigger = page.locator('.modal-site-manager button[data-action="more-actions"]');
    await moreTrigger.click();
    const moreDropdown = page.locator('.bm-more-dropdown');
    await expect(moreDropdown).toBeVisible();
    const moreCutoffs = await moreDropdown.evaluate((menu) =>
      [...menu.querySelectorAll('.menu-item-label')].map((label) => ({
        text: label.textContent,
        cut: label.scrollWidth - label.clientWidth,
      })),
    );
    expect(moreCutoffs).toHaveLength(4);
    for (const { text, cut } of moreCutoffs) {
      expect(cut, `${locale.language} more "${text}"`).toBeLessThanOrEqual(1);
    }
    await moreTrigger.click();

    // Expanding search fills the whole toolbar row and hides sort + right actions.
    const toggleSearch = page.locator('.modal-site-manager button[data-action="toggle-search"]');
    await toggleSearch.click();
    const expanded = await page.locator('.modal-site-manager .bm-search-row').evaluate((row) => {
      const rowBox = row.getBoundingClientRect();
      const toggleBox = row
        .querySelector('button[data-action="toggle-search"]')!
        .getBoundingClientRect();
      const searchBox = row.querySelector('.site-manage-search')!.getBoundingClientRect();
      const sortHidden =
        getComputedStyle(row.querySelector('.site-manage-sort')!).display === 'none';
      const actionsHidden =
        getComputedStyle(row.querySelector('.site-manage-actions')!).display === 'none';
      return {
        sortHidden,
        actionsHidden,
        fillsRow:
          Math.abs(toggleBox.left - rowBox.left) <= 1 &&
          Math.abs(searchBox.right - rowBox.right) <= 1,
      };
    });
    expect(expanded).toEqual({ sortHidden: true, actionsHidden: true, fillsRow: true });
    await page.keyboard.press('Escape');
    await expect(sortTrigger).toBeVisible();
  }
});

/* The connect empty state is at its tallest with the quicklist's cap of three
   saved sites, and at its most cramped in the default layout: the smallest
   window the app opens at, with the transfer queue and the log both taking
   their share of it. Its Manage Bookmarks button used to fall past the bottom
   edge there, and the scrollbar that appeared re-centred the whole card. */
test('three bookmarks fit a disconnected pane in the default layout', async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 740 });
  await openHarness(page);
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
  await disconnectPane(page, 'b');
  await expect(page.locator('.pane-quicklist-row')).toHaveCount(3);

  const list = page.locator('.pane-list-empty-scrollable');
  const geometry = await list.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const more = element.querySelector('.pane-quicklist-more')!.getBoundingClientRect();
    const card = element.querySelector('.pane-connect-quicklist')!.getBoundingClientRect();
    return {
      overflow: element.scrollHeight - element.clientHeight,
      buttonBottomGap: bounds.bottom - more.bottom,
      offCentre: card.left + card.width / 2 - (bounds.left + bounds.width / 2),
      contentWidth: element.clientWidth,
    };
  });
  expect(geometry.overflow).toBe(0);
  expect(geometry.buttonBottomGap).toBeGreaterThan(0);

  /* Short enough that the list has to scroll: the gutter is reserved on both
     edges, so the card sits where it sat and the rows keep their width. */
  await page.setViewportSize({ width: 1180, height: 560 });
  const scrolled = await list.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const card = element.querySelector('.pane-connect-quicklist')!.getBoundingClientRect();
    return {
      overflow: element.scrollHeight - element.clientHeight,
      offCentre: card.left + card.width / 2 - (bounds.left + bounds.width / 2),
      contentWidth: element.clientWidth,
    };
  });
  expect(scrolled.overflow).toBeGreaterThan(0);
  expect(scrolled.offCentre).toBeCloseTo(geometry.offCentre, 1);
  expect(scrolled.contentWidth).toBe(geometry.contentWidth);
});

/* Columns wider than a narrow pane scroll sideways instead of running off its
   edge, and the header scrolls with them, so a column's title stays over its
   cells. */
/* The disconnected pane's floor is measured from its connection form, so the
   port field, the last one on the form's first row, stays whole however far
   the window or the pane divider narrows it, whichever protocol is picked;
   at that floor the utility buttons have folded into the "more" menu. */
test('a narrowed disconnected pane keeps its port field whole', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 740 });
  await openHarness(page);
  await disconnectPane(page, 'b');
  const pane = page.locator('.pane[data-side="b"]');
  const divider = page.locator('.pane-resizer:not(.vertical)').first();
  const cut = () =>
    pane.locator('.field-port, .field-webdav-url').evaluate((field) => {
      const bar = field.closest('.connection-bar')!.getBoundingClientRect();
      return field.getBoundingClientRect().right - (bar.right - 12);
    });
  await page.setViewportSize({ width: 1400, height: 740 });
  await expect(pane.locator('.connection-tools')).toBeVisible();
  const options = page.locator('.protocol-select-dropdown [role="option"]');
  await pane.locator('.protocol-select-trigger').click();
  const count = await options.count();
  await page.keyboard.press('Escape');
  for (let index = 0; index < count; index += 1) {
    await pane.locator('.protocol-select-trigger').click();
    await options.nth(index).click();
    await page.setViewportSize({ width: 800, height: 740 });
    await expect
      .poll(cut, { message: `protocol ${index}, narrow window` })
      .toBeLessThanOrEqual(0.5);
    const box = (await divider.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(790, box.y + 200, { steps: 5 });
    await page.mouse.up();
    await expect
      .poll(cut, { message: `protocol ${index}, divider dragged` })
      .toBeLessThanOrEqual(0.5);
    // At its floor the pane has folded the utility buttons into "more".
    await expect(pane.locator('.connection-row .toolbar-overflow-anchor')).toBeVisible();
    await expect(pane.locator('.connection-tools')).toHaveCount(0);
  }
});

test('file columns scroll sideways with their header', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 720 });
  await openHarness(page);
  const pane = page.locator('.pane').first();
  const list = pane.locator('.pane-list');
  const overflow = await list.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeGreaterThan(0);
  await list.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
  });
  await expect
    .poll(() => pane.locator('.row-header').evaluate((header) => header.scrollLeft))
    .toBe(overflow);
  const headerCell = pane.locator('.row-header .col-header').last();
  const rowCell = pane.locator('.pane-list .row').first().locator('span').last();
  const [header, cell] = await Promise.all([headerCell.boundingBox(), rowCell.boundingBox()]);
  expect(Math.abs(header!.x - cell!.x)).toBeLessThan(1);
  const listBox = (await list.boundingBox())!;
  expect(cell!.x + cell!.width).toBeLessThanOrEqual(listBox.x + listBox.width + 0.5);
});

test('file operation errors show in the owning pane error strip', async ({ page }) => {
  await openHarness(page);
  await page.evaluate(() => {
    window.api.fsLocal.delete = async () => ({
      ok: false,
      errorCode: 'permissionDenied',
      error: 'Denied',
    });
  });
  const firstPane = page.locator('.pane').first();
  const secondPane = page.locator('.pane').nth(1);
  const row = firstPane
    .locator('.pane-list .row:not(.row-header)')
    .filter({ hasText: 'release-notes.md' });
  await row.click();
  await firstPane.locator(`button[data-tooltip="${en.paneMenu.delete}"]`).click();
  const confirmation = page.getByRole('alertdialog');
  await expect(confirmation).toBeVisible();
  await confirmation.locator('.modal-footer button').last().click();
  const error = firstPane.locator('.pane-error-bar[role="alert"]');
  await expect(error).toBeVisible();
  await expect(error).toContainText(en.errors.accessDenied);
  await expect(secondPane.locator('.pane-error-bar')).toHaveCount(0);
  await expect(page.locator('.app-error-bar')).toHaveCount(0);
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/file-operation-error.png' });
  await error.getByRole('button', { name: en.common.close }).click();
  await expect(error).toHaveCount(0);
});

test('import settings places the password toggle on step one and keeps a single-row footer on step two', async ({
  page,
}) => {
  for (const locale of [
    { language: 'en', strings: en },
    { language: 'ru', strings: ru },
  ]) {
    await openHarness(page, locale.language);
    await page.evaluate(() => {
      let locked = true;
      window.api.app.importPreview = async () => ({ ok: true, hasSecrets: true });
      window.api.app.importApply = async () =>
        locked ? { ok: false, errorCode: 'vaultLocked', error: 'Vault locked' } : { ok: true };
      window.api.vault.status = async () => ({
        mode: 'masterPassword',
        configured: true,
        locked: true,
        available: true,
        systemUnlockAvailable: false,
        systemUnlockEnabled: false,
      });
      window.api.vault.unlock = async () => {
        locked = false;
        return { ok: true };
      };
    });
    const fileMenu = page.locator('.menu-bar-trigger[data-menu="file"]');
    if (await fileMenu.isVisible()) {
      await fileMenu.click();
      await page.locator('.menu-item[data-action="import-settings"]').click();
    } else {
      await openBookmarks(page);
      await page.locator('.modal-site-manager button[data-action="more-actions"]').click();
      await page
        .getByRole('menuitem', {
          name: locale.strings.siteManagerDialog.importBookmarks,
          exact: true,
        })
        .click();
    }
    const dialog = page.getByRole('dialog', { name: locale.strings.importSettingsDialog.title });
    await expect(dialog).toBeVisible();

    const includeBookmarks = dialog.getByRole('checkbox', {
      name: locale.strings.importSettingsDialog.includeBookmarks,
    });
    const includePasswords = dialog.getByRole('checkbox', {
      name: locale.strings.importSettingsDialog.includePasswords,
    });
    if (!(await includeBookmarks.isChecked())) {
      await expect(includePasswords).toBeDisabled();
      await expect(includePasswords).not.toBeChecked();
      await includeBookmarks.click();
    }
    await expect(includePasswords).toBeEnabled();
    await expect(includePasswords).toBeChecked();
    await expect(dialog.getByText(locale.strings.importSettingsDialog.passwordHint)).toBeVisible();
    await dialog.screenshot({
      path: `test-results/import-settings-options-${locale.language}.png`,
    });

    await dialog
      .getByRole('button', { name: locale.strings.importSettingsDialog.confirmLabel })
      .click();

    const passwordInput = dialog.getByLabel(locale.strings.importSettingsDialog.filePassword);
    await expect(passwordInput).toBeVisible();
    await expect(includePasswords).toHaveCount(0);

    const footerButtons = dialog.locator('.modal-footer button');
    await expect(footerButtons).toHaveCount(2);
    const cancelButton = dialog.getByRole('button', {
      name: locale.strings.common.cancel,
      exact: true,
    });
    const importButton = dialog.getByRole('button', {
      name: locale.strings.importSettingsDialog.importAction,
      exact: true,
    });
    const [cancelBox, importBox] = await Promise.all([
      cancelButton.boundingBox(),
      importButton.boundingBox(),
    ]);
    expect(Math.abs(cancelBox!.y - importBox!.y)).toBeLessThan(2);
    await expect(importButton).toBeEnabled();
    await importButton.click();
    await expect(dialog.getByRole('alert')).toHaveText(
      locale.strings.importSettingsDialog.passwordRequired,
    );
    await dialog.screenshot({
      path: `test-results/import-settings-password-${locale.language}.png`,
    });

    // Submitting a file password while the vault is locked opens the vault
    // unlock prompt strictly above the import dialog so it stays clickable.
    await passwordInput.fill('export-file-password');
    await importButton.click();
    const unlockDialog = page.locator('.modal-vault-unlock');
    await expect(unlockDialog).toBeVisible();
    const unlockInput = unlockDialog.getByLabel(locale.strings.settings.security.masterPassword);
    await unlockInput.click();
    await unlockInput.fill('master-password');
    await unlockDialog
      .getByRole('button', { name: locale.strings.settings.security.unlock, exact: true })
      .click();
    await expect(unlockDialog).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
  }
});

test('double-clicking pane and section resizers resets them to default size', async ({ page }) => {
  await openHarness(page);
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
  await expect(page.locator('.log-panel')).toBeVisible();
  await waitForAnimations(page.locator('.log-panel'));

  const paneResizer = page.locator('.pane-resizer').first();
  const initialPaneX = (await paneResizer.boundingBox())!.x;
  await page.mouse.move(initialPaneX + 0.5, 300);
  await page.mouse.down();
  await page.mouse.move(400, 300, { steps: 5 });
  await page.mouse.up();
  const movedPaneX = (await paneResizer.boundingBox())!.x;
  expect(Math.abs(movedPaneX - initialPaneX)).toBeGreaterThan(100);
  await page.mouse.dblclick(movedPaneX + 0.5, 300);
  expect(Math.abs((await paneResizer.boundingBox())!.x - initialPaneX)).toBeLessThanOrEqual(1);

  const sectionResizers = page.locator('.section-resizer');
  await expect(sectionResizers).toHaveCount(2);
  for (const [index, deltaY] of [
    [0, -120],
    [1, -80],
  ] as const) {
    const resizer = sectionResizers.nth(index);
    const initialY = (await resizer.boundingBox())!.y;
    await page.mouse.move(400, initialY + 0.5);
    await page.mouse.down();
    await page.mouse.move(400, initialY + deltaY, { steps: 5 });
    await page.mouse.up();
    const movedY = (await resizer.boundingBox())!.y;
    expect(Math.abs(movedY - initialY)).toBeGreaterThan(40);
    await page.mouse.dblclick(400, movedY + 0.5);
    expect(Math.abs((await resizer.boundingBox())!.y - initialY)).toBeLessThanOrEqual(1);
  }
});

test('status bar stays anchored synchronously when shell compresses below section heights', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openHarness(page);
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
  await expect(page.locator('.log-panel')).toBeVisible();
  await waitForAnimations(page.locator('.log-panel'));

  const initial = await page.evaluate(() => {
    const transfers = document.querySelector<HTMLElement>('.transfer-queue')!;
    const log = document.querySelector<HTMLElement>('.log-panel')!;
    return {
      transfersHeight: transfers.getBoundingClientRect().height,
      transfersBasis: parseFloat(getComputedStyle(transfers).flexBasis),
      logHeight: log.getBoundingClientRect().height,
      logBasis: parseFloat(getComputedStyle(log).flexBasis),
    };
  });
  expect(Math.abs(initial.transfersHeight - initial.transfersBasis)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(initial.logHeight - initial.logBasis)).toBeLessThanOrEqual(0.5);

  // Shrink #root directly without dispatching window.resize so reconcileToWindow
  // cannot run: CSS flexbox alone must shrink sections and keep .status-bar inside .app-shell.
  const compressed = await page.evaluate(() => {
    const root = document.getElementById('root')!;
    root.style.height = '320px';
    const shell = document.querySelector('.app-shell')!.getBoundingClientRect();
    const status = document.querySelector('.status-bar')!.getBoundingClientRect();
    const transfers = document.querySelector('.transfer-queue')!.getBoundingClientRect();
    const log = document.querySelector('.log-panel')!.getBoundingClientRect();
    return {
      shellBottom: shell.bottom,
      statusBottom: status.bottom,
      transfersHeight: transfers.height,
      logHeight: log.height,
    };
  });
  expect(compressed.statusBottom).toBeLessThanOrEqual(compressed.shellBottom + 0.5);
  expect(compressed.transfersHeight).toBeLessThan(initial.transfersHeight);
  expect(compressed.transfersHeight).toBeGreaterThanOrEqual(28);
  expect(compressed.logHeight).toBeLessThan(initial.logHeight);
  expect(compressed.logHeight).toBeGreaterThanOrEqual(28);
});

test('tab rename keeps panes steady, closing search clears filter, and segmented hover stays isolated', async ({
  page,
}) => {
  await openHarness(page);

  // Right-clicking a tab to rename must not shift the workspace below.
  const panesTopBefore = await page
    .locator('.panes')
    .evaluate((el) => el.getBoundingClientRect().top);
  await page.locator('.tab-strip-item.active').click({ button: 'right' });
  const renameInput = page.locator('.tab-strip-rename-input');
  await expect(renameInput).toBeVisible();
  const panesTopDuring = await page
    .locator('.panes')
    .evaluate((el) => el.getBoundingClientRect().top);
  expect(Math.abs(panesTopDuring - panesTopBefore)).toBeLessThanOrEqual(0.5);
  await renameInput.press('Escape');
  await expect(renameInput).toHaveCount(0);

  // Closing pane search via its toggle button clears the query so rows are not left hidden.
  const firstPane = page.locator('.pane').first();
  const rowCountBefore = await firstPane.locator('.pane-list .row:not(.row-header)').count();
  const searchToggle = firstPane.locator('.pane-search-toggle');
  await searchToggle.click();
  await firstPane.locator('.pane-filter input').fill('release');
  await expect(firstPane.locator('.pane-list .row:not(.row-header)')).toHaveCount(1);
  await searchToggle.click();
  await expect(firstPane.locator('.pane-filter input')).toHaveValue('');
  await expect(firstPane.locator('.pane-list .row:not(.row-header)')).toHaveCount(rowCountBefore);

  // Hovering a non-first option in Settings SegmentedControl must not highlight the first button.
  await page.locator('.view-toolbar-settings').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: en.settings.categories.interface, exact: true }).click();
  const systemBtn = dialog.getByRole('radio', { name: en.settings.themeSystem, exact: true });
  const lightBtn = dialog.getByRole('radio', { name: en.settings.themeLight, exact: true });
  await systemBtn.hover();
  const hoverState = await Promise.all([
    systemBtn.evaluate((el) => el.matches(':hover')),
    lightBtn.evaluate((el) => el.matches(':hover')),
  ]);
  expect(hoverState).toEqual([true, false]);
});
