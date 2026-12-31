import { inflateSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import en from '../../src/i18n/locales/en.json' with { type: 'json' };
import SETTINGS_DEFAULTS from '../../src/shared/settingsDefaults.ts';

type Rgb = [number, number, number];

interface DecodedPng {
  width: number;
  height: number;
  bpp: number;
  pixels: Uint8Array;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(buf: Buffer): DecodedPng {
  let offset = 8; // skip PNG signature
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idatChunks: Buffer[] = [];
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9]!;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const srcStart = y * (stride + 1) + 1;
    const dstStart = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[srcStart + i]!;
      const a = i >= bpp ? pixels[dstStart + i - bpp]! : 0;
      const b = y > 0 ? pixels[dstStart - stride + i]! : 0;
      const c = y > 0 && i >= bpp ? pixels[dstStart - stride + i - bpp]! : 0;
      let val = x;
      if (filter === 1) val = (x + a) & 0xff;
      else if (filter === 2) val = (x + b) & 0xff;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (x + paeth(a, b, c)) & 0xff;
      pixels[dstStart + i] = val;
    }
  }
  return { width, height, bpp, pixels };
}

function rgbDist(a: Rgb, b: Rgb): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

function rowModeRgb(png: DecodedPng, y: number, x0: number, x1: number): Rgb {
  const counts = new Map<number, number>();
  const start = Math.max(0, Math.floor(x0));
  const end = Math.min(png.width - 1, Math.floor(x1));
  const step = Math.max(1, Math.floor((end - start) / 48));
  let bestKey = 0;
  let bestCount = -1;
  for (let x = start; x <= end; x += step) {
    const idx = y * png.width * png.bpp + x * png.bpp;
    const key = (png.pixels[idx]! << 16) | (png.pixels[idx + 1]! << 8) | png.pixels[idx + 2]!;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (n > bestCount) {
      bestCount = n;
      bestKey = key;
    }
  }
  return [(bestKey >> 16) & 0xff, (bestKey >> 8) & 0xff, bestKey & 0xff];
}

async function readBorderColors(page: Page): Promise<Rgb[]> {
  return page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d')!;
    const read = (token: string): Rgb => {
      const probe = document.createElement('div');
      probe.style.backgroundColor = `var(${token})`;
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0]!, d[1]!, d[2]!];
    };
    return [read('--border-soft'), read('--divider-color')];
  });
}

interface SeamProbe {
  label: string;
  y: number;
  x0: number;
  x1: number;
}

async function assertNoDoubleBorderSeams(page: Page, scenario: string, seams: SeamProbe[]) {
  const [borderColors, { dpr, borderDevicePx }, screenshot] = await Promise.all([
    readBorderColors(page),
    page.evaluate(() => {
      const ratio = window.devicePixelRatio || 1;
      const probe = document.createElement('div');
      probe.style.cssText = 'position:fixed;top:-99px;height:0;border-top:1px solid transparent;';
      document.body.appendChild(probe);
      const h = probe.getBoundingClientRect().height;
      probe.remove();
      return { dpr: ratio, borderDevicePx: h * ratio };
    }),
    page.screenshot(),
  ]);
  const [borderSoft, dividerColor] = borderColors as [Rgb, Rgb];
  const png = decodePng(screenshot);
  const isBorderColor = (rgb: Rgb) => borderColors.some((b) => rgbDist(rgb, b) <= 2);
  const isDividerColor = (rgb: Rgb) => rgbDist(rgb, dividerColor) <= 2;
  const isBorderSoft = (rgb: Rgb) => rgbDist(rgb, borderSoft) <= 2;
  // On engines that snap 1px borders to floor(dpr) device pixels (WebKit, native WebView2),
  // a single border is strictly 1 device pixel. On Playwright's Chromium fractional DPR
  // emulation (borderDevicePx = 1.25 or 1.5), a single --divider-color border spills a
  // subpixel AA fringe (<= borderDevicePx - 1) into the adjacent background row, which in
  // warm-dark can coincide with --border-soft; recognize that exact AA blend while still
  // failing any real double border.
  const maxAllowedBorderRows = Math.max(1, Math.floor(dpr));
  const aaFraction = Math.max(0, borderDevicePx - Math.floor(borderDevicePx));
  const isDividerAaFringe = (fringe: Rgb, neighbor: Rgb, bg: Rgb) => {
    if (aaFraction < 0.05 || !isDividerColor(neighbor) || !isBorderSoft(fringe)) return false;
    const denom = neighbor[0] - bg[0];
    if (Math.abs(denom) < 8) return false;
    const alpha = (fringe[0] - bg[0]) / denom;
    if (alpha < 0.05 || alpha > aaFraction + 0.05) return false;
    const expected: Rgb = [
      Math.round(bg[0] + alpha * (neighbor[0] - bg[0])),
      Math.round(bg[1] + alpha * (neighbor[1] - bg[1])),
      Math.round(bg[2] + alpha * (neighbor[2] - bg[2])),
    ];
    return rgbDist(fringe, expected) <= 2;
  };

  const failures: string[] = [];
  for (const seam of seams) {
    const centerY = Math.round(seam.y * dpr);
    const x0 = Math.round((seam.x0 + (seam.x1 - seam.x0) * 0.25) * dpr);
    const x1 = Math.round((seam.x0 + (seam.x1 - seam.x0) * 0.75) * dpr);
    const yStart = Math.max(0, centerY - 3);
    const yEnd = Math.min(png.height - 1, centerY + 3);
    const rows: { y: number; rgb: Rgb; hit: boolean }[] = [];
    for (let y = yStart; y <= yEnd; y++) {
      const rgb = rowModeRgb(png, y, x0, x1);
      rows.push({ y, rgb, hit: isBorderColor(rgb) });
    }
    const effectiveHits = rows.map((row, idx) => {
      if (!row.hit) return false;
      const prev = rows[idx - 1];
      const next = rows[idx + 1];
      if (prev && next && isDividerAaFringe(row.rgb, prev.rgb, next.rgb)) return false;
      if (prev && next && isDividerAaFringe(row.rgb, next.rgb, prev.rgb)) return false;
      return true;
    });
    let consecutive = 0;
    let maxConsecutive = 0;
    const band = rows.map((row, idx) => {
      if (effectiveHits[idx]) {
        consecutive += 1;
        if (consecutive > maxConsecutive) maxConsecutive = consecutive;
      } else {
        consecutive = 0;
      }
      return `${row.y}:${row.rgb.join(',')}${effectiveHits[idx] ? '*' : ''}`;
    });
    if (maxConsecutive > maxAllowedBorderRows) {
      failures.push(
        `[${scenario}] double border at "${seam.label}" (y=${seam.y}, dpr=${dpr}): ${band.join(' ')}`,
      );
    }
  }
  expect(failures, failures.join('\n')).toEqual([]);
}

async function collectWorkspaceSeams(page: Page): Promise<SeamProbe[]> {
  return page.evaluate(() => {
    const seams: SeamProbe[] = [];
    const addBottomSeam = (selector: string, label: string) => {
      const el = document.querySelector<HTMLElement>(selector);
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 1) return;
      seams.push({ label, y: r.bottom, x0: r.left, x1: r.right });
    };
    const addTopSeam = (selector: string, label: string) => {
      const el = document.querySelector<HTMLElement>(selector);
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 1) return;
      seams.push({ label, y: r.top, x0: r.left, x1: r.right });
    };

    addBottomSeam('.title-bar', 'title-bar bottom');
    addBottomSeam('.menu-bar', 'menu-bar bottom');
    addBottomSeam('.tab-strip', 'tab-strip bottom');
    addBottomSeam('.view-toolbar', 'view-toolbar bottom');
    addBottomSeam('.pane[data-side="a"] .pane-titlebar', 'pane-a titlebar bottom');
    addBottomSeam('.pane[data-side="b"] .pane-titlebar', 'pane-b titlebar bottom');
    addBottomSeam('.pane[data-side="a"] .pane-path', 'pane-a path bottom');
    addBottomSeam('.pane[data-side="b"] .pane-path', 'pane-b path bottom');
    addBottomSeam('.pane[data-side="a"]', 'pane-a bottom');
    addBottomSeam('.pane[data-side="b"]', 'pane-b bottom');
    addTopSeam('.pane[data-side="a"] .pane-error-bar', 'pane-a error top');
    addBottomSeam('.pane[data-side="a"] .pane-error-bar', 'pane-a error bottom');
    addTopSeam('.pane[data-side="b"] .pane-error-bar', 'pane-b error top');
    addBottomSeam('.pane[data-side="b"] .pane-error-bar', 'pane-b error bottom');
    addTopSeam('.pane[data-side="b"] .terminal-panel', 'pane-b terminal top');
    addBottomSeam('.pane[data-side="b"] .terminal-panel', 'pane-b terminal bottom');
    addTopSeam('.pane[data-side="a"] .terminal-panel', 'pane-a terminal top');
    addBottomSeam('.pane[data-side="a"] .terminal-panel', 'pane-a terminal bottom');
    addTopSeam('.transfer-queue', 'transfers top');
    addBottomSeam('.transfer-queue', 'transfers bottom');
    addTopSeam('.log-panel', 'log top');
    addBottomSeam('.log-panel', 'log bottom');
    addTopSeam('.narrow-sections', 'narrow-sections top');
    addBottomSeam('.narrow-sections', 'narrow-sections bottom');
    document
      .querySelectorAll<HTMLElement>('.app-banners > .status-strip-error')
      .forEach((el, i) => {
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 1) return;
        seams.push({ label: `banner-${i} top`, y: r.top, x0: r.left, x1: r.right });
        seams.push({ label: `banner-${i} bottom`, y: r.bottom, x0: r.left, x1: r.right });
      });
    addTopSeam('.status-bar', 'status-bar top');
    return seams;
  });
}

async function triggerMenuAction(page: Page, menuId: string, actionId: string) {
  const trigger = page.locator(`.menu-bar-trigger[data-menu="${menuId}"]`);
  if (await trigger.isVisible()) {
    await trigger.click();
    await page.locator(`.menu-item[data-action="${actionId}"]`).click();
  } else {
    await page.evaluate((id) => {
      (window as unknown as { triggerAppMenuAction: (_id: string) => void }).triggerAppMenuAction(
        id,
      );
    }, actionId);
  }
}

async function waitForDockAnimations(page: Page) {
  await page.evaluate(() =>
    Promise.all(
      Array.from(document.querySelectorAll('.transfer-queue, .log-panel')).flatMap((el) =>
        el.getAnimations().map((animation) => animation.finished.catch(() => {})),
      ),
    ),
  );
}

async function dragResizerTo(page: Page, selector: string, targetY: number) {
  await waitForDockAnimations(page);
  const resizer = page.locator(selector);
  const box = (await resizer.boundingBox())!;
  await page.mouse.move(box.x + Math.min(200, box.width / 2), box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + Math.min(200, box.width / 2), targetY, { steps: 10 });
  await page.mouse.up();
}

async function triggerAppError(page: Page, errorText = 'Unexpected error occurred.') {
  await page.evaluate((msg) => {
    window.api.vault.lock = async () => {
      throw new Error(msg);
    };
  }, errorText);
  await page.locator(`[data-tooltip="${en.viewToolbar.lockVault}"]`).first().click();
  const alert = page.locator('.app-error-bar[role="alert"]');
  await expect(alert).toBeVisible();
  await expect(alert).not.toHaveClass(/is-opening/);
}

async function triggerPaneError(page: Page, side: 'a' | 'b') {
  await page.evaluate((paneSide) => {
    if (paneSide === 'a') {
      window.api.fsLocal.list = async () => ({
        ok: false,
        path: '',
        entries: [],
        error: 'Local read failed',
      });
    } else {
      window.api.session.list = async () => ({
        ok: false,
        entries: [],
        error: 'Remote list failed',
      });
    }
  }, side);
  await page
    .locator(`.pane[data-side="${side}"] button[data-tooltip="${en.filePane.homeFolder}"]`)
    .click();
  const alert = page.locator(`.pane[data-side="${side}"] .pane-error-bar`);
  await expect(alert).toBeVisible();
  await expect(alert).not.toHaveClass(/is-opening/);
}

async function runTopCollapseAndAllSeams(page: Page, labelPrefix: string) {
  await page.goto('/test/visual/visual.html');
  await expect(page.locator('.pane-list').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  const viewportHeight = page.viewportSize()!.height;

  // Open Log alongside Transfers, then drag Log all the way UP across fractional shell
  // heights (matching Windows DPI where physical window height / DPR is not an integer).
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
  await expect(page.locator('.log-panel')).toBeVisible();
  const dpr = await page.evaluate(() => window.devicePixelRatio || 1);
  const pxStep = 1 / dpr;
  const phases = dpr === 1 ? [0] : [0, 1, 2, 3, 4];
  for (const step of phases) {
    const topPad = step * pxStep;
    const bottomOffset = ((step * 2) % 5) * pxStep;
    await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', viewportHeight);
    await dragResizerTo(page, '.section-resizer:has(+ .transfer-queue)', viewportHeight);
    await page.evaluate(
      ({ h, pad }) => {
        const root = document.getElementById('root')!;
        root.style.height = `${h}px`;
        document.querySelector<HTMLElement>('.app-shell')!.style.paddingTop = `${pad}px`;
      },
      { h: viewportHeight - 4 + bottomOffset, pad: topPad },
    );
    await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', 0);
    const clip = await page.evaluate(() => {
      const pane = document
        .querySelector<HTMLElement>('.pane[data-side="a"]')!
        .getBoundingClientRect();
      const rowHeader = document
        .querySelector<HTMLElement>('.pane[data-side="a"] .row-header')!
        .getBoundingClientRect();
      return { paneHeight: pane.height, paneBottom: pane.bottom, rowHeaderTop: rowHeader.top };
    });
    expect(
      clip.paneBottom,
      `${labelPrefix} step=${step}: collapsed pane must clip .row-header (${JSON.stringify(clip)})`,
    ).toBeLessThanOrEqual(clip.rowHeaderTop);
    await assertNoDoubleBorderSeams(
      page,
      `${labelPrefix}: log dragged to top (step=${step})`,
      await collectWorkspaceSeams(page),
    );
  }
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('.app-shell')!.style.paddingTop = '';
  });
  await page.evaluate(() => {
    document.getElementById('root')!.style.height = '';
  });

  // Drag Transfers all the way UP while Log is visible.
  await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', viewportHeight);
  await dragResizerTo(page, '.section-resizer:has(+ .transfer-queue)', 0);
  await assertNoDoubleBorderSeams(
    page,
    `${labelPrefix}: transfers dragged to top (log visible)`,
    await collectWorkspaceSeams(page),
  );

  // Disconnect remote pane (form open on right, connected path on left) + drag Log all the way UP.
  await dragResizerTo(page, '.section-resizer:has(+ .transfer-queue)', viewportHeight);
  await page.locator('.pane[data-side="b"] .connect-toggle-btn.state-connected').click();
  await expect(page.locator('.pane[data-side="b"] .connection-bar')).toBeVisible();
  await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', 0);
  await assertNoDoubleBorderSeams(
    page,
    `${labelPrefix}: log dragged to top (left connected, right disconnected)`,
    await collectWorkspaceSeams(page),
  );

  // Open a second tab so .tab-strip is visible, then collapse panes from Log.
  await triggerMenuAction(page, 'file', 'new-tab');
  await expect(page.locator('.tab-strip')).toBeVisible();
  await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', 0);
  await assertNoDoubleBorderSeams(
    page,
    `${labelPrefix}: tab-strip visible + log dragged to top`,
    await collectWorkspaceSeams(page),
  );

  // AppErrorBar visible + Log dragged all the way UP.
  await triggerAppError(page);
  await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', 0);
  await assertNoDoubleBorderSeams(
    page,
    `${labelPrefix}: tab-strip + app error + log dragged to top`,
    await collectWorkspaceSeams(page),
  );

  // Hide Transfers -> Log alone dragged all the way UP.
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleTransferQueue}"]`).first().click();
  await expect(page.locator('.transfer-queue')).toHaveCount(0);
  await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', 0);
  await assertNoDoubleBorderSeams(
    page,
    `${labelPrefix}: log alone dragged to top`,
    await collectWorkspaceSeams(page),
  );

  // Restore Transfers, switch to vertical panes, test top-collapse AND vertical divider extremes.
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleTransferQueue}"]`).first().click();
  await page.locator(`[data-tooltip="${en.viewToolbar.orientationToStacked}"]`).first().click();
  await expect(page.locator('.panes.vertical')).toBeVisible();
  await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', 0);
  await assertNoDoubleBorderSeams(
    page,
    `${labelPrefix}: vertical panes + log dragged to top`,
    await collectWorkspaceSeams(page),
  );

  await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', viewportHeight);
  await dragResizerTo(page, '.section-resizer:has(+ .transfer-queue)', viewportHeight);
  await dragResizerTo(page, '.pane-resizer.vertical', 0);
  await assertNoDoubleBorderSeams(
    page,
    `${labelPrefix}: vertical panes top pane collapsed via divider`,
    await collectWorkspaceSeams(page),
  );
  await dragResizerTo(page, '.pane-resizer.vertical', viewportHeight);
  await assertNoDoubleBorderSeams(
    page,
    `${labelPrefix}: vertical panes bottom pane collapsed via divider`,
    await collectWorkspaceSeams(page),
  );

  // Narrow viewport (720x720): drag narrow-sections all the way UP and all the way DOWN.
  await page.setViewportSize({ width: 720, height: 720 });
  await expect(page.locator('.narrow-sections')).toBeVisible();
  await dragResizerTo(page, '.section-resizer:has(+ .narrow-sections)', 0);
  await assertNoDoubleBorderSeams(
    page,
    `${labelPrefix}: narrow sections dragged to top`,
    await collectWorkspaceSeams(page),
  );
  await dragResizerTo(page, '.section-resizer:has(+ .narrow-sections)', 720);
  await assertNoDoubleBorderSeams(
    page,
    `${labelPrefix}: narrow sections dragged to bottom`,
    await collectWorkspaceSeams(page),
  );

  // Settings dialog seams in narrow mode and desktop mode.
  await triggerMenuAction(page, 'edit', 'open-settings');
  const settingsDialog = page.getByRole('dialog');
  await expect(settingsDialog).toBeVisible();
  const collectSettingsSeams = () =>
    settingsDialog.evaluate((el) => {
      const out: SeamProbe[] = [];
      for (const [sel, label] of [
        ['.modal-header', 'settings header bottom'],
        ['.settings-nav', 'settings nav bottom'],
        ['.modal-footer', 'settings footer top'],
      ] as const) {
        const node = el.querySelector<HTMLElement>(sel);
        if (!node) continue;
        const r = node.getBoundingClientRect();
        if (r.width < 40 || r.height < 1) continue;
        out.push({ label, y: label.endsWith('top') ? r.top : r.bottom, x0: r.left, x1: r.right });
      }
      return out;
    });
  await assertNoDoubleBorderSeams(
    page,
    `${labelPrefix}: settings dialog (narrow)`,
    await collectSettingsSeams(),
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await assertNoDoubleBorderSeams(
    page,
    `${labelPrefix}: settings dialog (desktop)`,
    await collectSettingsSeams(),
  );
  await page.keyboard.press('Escape');
  await expect(settingsDialog).toHaveCount(0);
}

test('collapsed log keeps a single seam, centered header buttons, and no footer scrollbar', async ({
  page,
}) => {
  await page.goto('/test/visual/visual.html');
  await expect(page.locator('.pane-list').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
  await expect(page.locator('.log-panel')).toBeVisible();
  await waitForDockAnimations(page);

  const expanded = await page.evaluate(() => {
    const measureButtons = (selector: string) => {
      const header = document.querySelector<HTMLElement>(selector)!;
      const hRect = header.getBoundingClientRect();
      return {
        borderBottom: getComputedStyle(header).borderBottomWidth,
        nextBorderTop: getComputedStyle(header.nextElementSibling as HTMLElement).borderTopWidth,
        gaps: Array.from(header.querySelectorAll<HTMLElement>('.header-icon-btn')).map((btn) => {
          const r = btn.getBoundingClientRect();
          return { top: r.top - hRect.top, bottom: hRect.bottom - r.bottom };
        }),
      };
    };
    return {
      log: measureButtons('.log-panel-header'),
      transfers: measureButtons('.transfer-queue-header'),
    };
  });

  for (const panel of [expanded.log, expanded.transfers]) {
    expect(panel.borderBottom).toBe('0px');
    expect(panel.nextBorderTop).toBe('1px');
    expect(panel.gaps.length).toBeGreaterThan(0);
    for (const gap of panel.gaps) {
      expect(Math.abs(gap.top - gap.bottom)).toBeLessThanOrEqual(0.5);
    }
  }

  const viewportHeight = page.viewportSize()!.height;
  await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', viewportHeight);

  const collapsed = await page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>('.log-panel')!;
    const header = document.querySelector<HTMLElement>('.log-panel-header')!;
    const statusBar = document.querySelector<HTMLElement>('.status-bar')!;
    const panelRect = panel.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    const statusRect = statusBar.getBoundingClientRect();
    return {
      panelHeight: panelRect.height,
      headerBorderBottom: getComputedStyle(header).borderBottomWidth,
      statusBorderTop: getComputedStyle(statusBar).borderTopWidth,
      seamGap: Math.abs(headerRect.bottom - statusRect.top),
      gaps: Array.from(header.querySelectorAll<HTMLElement>('.header-icon-btn')).map((btn) => {
        const r = btn.getBoundingClientRect();
        return { top: r.top - headerRect.top, bottom: headerRect.bottom - r.bottom };
      }),
    };
  });

  expect(Math.abs(collapsed.panelHeight - 28)).toBeLessThanOrEqual(0.5);
  expect(collapsed.headerBorderBottom).toBe('0px');
  expect(collapsed.statusBorderTop).toBe('1px');
  expect(collapsed.seamGap).toBeLessThanOrEqual(0.5);
  for (const gap of collapsed.gaps) {
    expect(Math.abs(gap.top - gap.bottom)).toBeLessThanOrEqual(0.5);
  }

  // Scrolling the clipped log body while collapsed must never render an overlay
  // scrollbar over the status bar below.
  const scrollbarCheck = await page.evaluate(() => {
    const body = document.querySelector<HTMLElement>('.log-panel-body')!;
    const filler = document.createElement('div');
    filler.style.height = '400px';
    body.appendChild(filler);
    const overflows = body.scrollHeight > body.clientHeight;
    body.scrollTop = body.scrollHeight;
    body.dispatchEvent(new Event('scroll', { bubbles: false }));
    const visibleTracks = document.querySelectorAll('.app-scrollbar.is-visible').length;
    filler.remove();
    return { overflows, visibleTracks };
  });

  expect(scrollbarCheck.overflows).toBe(true);
  expect(scrollbarCheck.visibleTracks).toBe(0);
});

test('stacked and collapsed panel combinations never produce double-pixel seams', async ({
  page,
}) => {
  await page.goto('/test/visual/visual.html');
  await expect(page.locator('.pane-list').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  const viewportHeight = page.viewportSize()!.height;

  // 1. Both Transfers and Log open & collapsed above StatusBar.
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
  await expect(page.locator('.log-panel')).toBeVisible();
  await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', viewportHeight);
  await dragResizerTo(page, '.section-resizer:has(+ .transfer-queue)', viewportHeight);
  await assertNoDoubleBorderSeams(
    page,
    'collapsed transfers + collapsed log + status bar',
    await collectWorkspaceSeams(page),
  );

  // 2. Stack AppErrorBar below collapsed Log + collapsed Transfers.
  await triggerAppError(page);
  await assertNoDoubleBorderSeams(
    page,
    'collapsed transfers + collapsed log + app error + status bar',
    await collectWorkspaceSeams(page),
  );

  // 3. Empty Transfers + empty Log collapsed above AppErrorBar + StatusBar.
  await page.evaluate(() => {
    (
      window as unknown as {
        transferStore: { setTransfersStore: (_m: Record<string, never>) => void };
      }
    ).transferStore.setTransfersStore({});
  });
  await assertNoDoubleBorderSeams(
    page,
    'empty collapsed transfers + collapsed log + app error + status bar',
    await collectWorkspaceSeams(page),
  );

  // 4. Hide Transfers -> collapsed Log + AppErrorBar + StatusBar.
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleTransferQueue}"]`).first().click();
  await expect(page.locator('.transfer-queue')).toHaveCount(0);
  await assertNoDoubleBorderSeams(
    page,
    'collapsed log + app error + status bar',
    await collectWorkspaceSeams(page),
  );

  // 5. Show Transfers, hide Log -> collapsed Transfers + AppErrorBar + StatusBar.
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleTransferQueue}"]`).first().click();
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
  await expect(page.locator('.log-panel')).toHaveCount(0);
  await dragResizerTo(page, '.section-resizer:has(+ .transfer-queue)', viewportHeight);
  await assertNoDoubleBorderSeams(
    page,
    'collapsed transfers + app error + status bar',
    await collectWorkspaceSeams(page),
  );

  // 6. Drag Transfers all the way up so connected panes collapse to their floor.
  await dragResizerTo(page, '.section-resizer:has(+ .transfer-queue)', 0);
  await assertNoDoubleBorderSeams(
    page,
    'collapsed connected panes + transfers + app error',
    await collectWorkspaceSeams(page),
  );

  // 7. Disconnect remote pane (form open) and collapse panes to floor.
  await dragResizerTo(page, '.section-resizer:has(+ .transfer-queue)', viewportHeight);
  await page.locator('.pane[data-side="b"] .connect-toggle-btn.state-connected').click();
  await expect(page.locator('.pane[data-side="b"] .connection-bar')).toBeVisible();
  await dragResizerTo(page, '.section-resizer:has(+ .transfer-queue)', 0);
  await assertNoDoubleBorderSeams(
    page,
    'collapsed disconnected pane (form open) + transfers',
    await collectWorkspaceSeams(page),
  );
});

test('in-pane terminal, pane error, vertical split, and narrow side-by-side seams stay 1px', async ({
  page,
}) => {
  await page.goto('/test/visual/visual.html');
  await expect(page.locator('.pane-list').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  const viewportHeight = page.viewportSize()!.height;

  // Open terminal in remote pane, trigger pane error + app error, collapse log & transfers.
  await page.locator('.pane[data-side="b"] .terminal-toggle-btn').click();
  await expect(page.locator('.pane[data-side="b"] .terminal-panel')).toBeVisible();
  await triggerPaneError(page, 'b');
  await triggerAppError(page);
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
  await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', viewportHeight);
  await dragResizerTo(page, '.section-resizer:has(+ .transfer-queue)', viewportHeight);

  // Split terminal + pane error + collapsed transfers + collapsed log + app error.
  await assertNoDoubleBorderSeams(
    page,
    'pane error + split terminal + collapsed transfers/log + app error',
    await collectWorkspaceSeams(page),
  );

  // Collapse terminal -> pane error + collapsed terminal + collapsed transfers/log + app error.
  await page.locator('.pane[data-side="b"] button[data-action="terminal-collapse"]').click();
  await expect(page.locator('.pane[data-side="b"] .terminal-panel')).toHaveAttribute(
    'data-terminal-mode',
    'collapsed',
  );
  await assertNoDoubleBorderSeams(
    page,
    'pane error + collapsed terminal + collapsed transfers/log + app error',
    await collectWorkspaceSeams(page),
  );

  // Hide both Transfers & Log -> collapsed terminal sits directly above AppErrorBar + StatusBar.
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleTransferQueue}"]`).first().click();
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
  await expect(page.locator('.transfer-queue, .log-panel')).toHaveCount(0);
  await assertNoDoubleBorderSeams(
    page,
    'pane error + collapsed terminal directly above app error + status bar',
    await collectWorkspaceSeams(page),
  );

  // Restore Transfers & Log (collapsed) and maximize terminal -> pane error + maximized terminal.
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleTransferQueue}"]`).first().click();
  await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
  await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', viewportHeight);
  await dragResizerTo(page, '.section-resizer:has(+ .transfer-queue)', viewportHeight);
  await page.locator('.pane[data-side="b"] button[data-action="terminal-maximize"]').click();
  await expect(page.locator('.pane[data-side="b"] .terminal-panel')).toHaveAttribute(
    'data-terminal-mode',
    'maximized',
  );
  await assertNoDoubleBorderSeams(
    page,
    'pane error + maximized terminal + collapsed transfers/log + app error',
    await collectWorkspaceSeams(page),
  );

  // Also drag Log all the way UP while terminal is maximized, then restore both sections.
  await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', 0);
  await assertNoDoubleBorderSeams(
    page,
    'pane error + maximized terminal + log dragged to top',
    await collectWorkspaceSeams(page),
  );
  await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', viewportHeight);
  await dragResizerTo(page, '.section-resizer:has(+ .transfer-queue)', viewportHeight);

  // Dock terminal into opposite pane and verify its seams.
  await page.locator('.pane[data-side="b"] button[data-action="terminal-move-pane"]').click();
  await expect(page.locator('.pane[data-side="a"] .terminal-panel')).toBeVisible();
  await assertNoDoubleBorderSeams(
    page,
    'terminal docked in opposite pane + pane error + collapsed sections + app error',
    await collectWorkspaceSeams(page),
  );
  await page.locator('.pane[data-side="a"] button[data-action="terminal-move-pane"]').click();
  await expect(page.locator('.pane[data-side="b"] .terminal-panel')).toBeVisible();

  // Collapse terminal and switch to vertical panes orientation with errors in both panes.
  await page.locator('.pane[data-side="b"] button[data-action="terminal-collapse"]').click();
  await page.locator(`[data-tooltip="${en.viewToolbar.orientationToStacked}"]`).first().click();
  await expect(page.locator('.panes.vertical')).toBeVisible();
  await triggerPaneError(page, 'a');
  await assertNoDoubleBorderSeams(
    page,
    'vertical panes + pane errors + collapsed terminal + collapsed sections',
    await collectWorkspaceSeams(page),
  );

  // Drag vertical pane resizer up so top pane collapses to floor above bottom pane.
  await dragResizerTo(page, '.pane-resizer.vertical', 0);
  await assertNoDoubleBorderSeams(
    page,
    'vertical panes top collapsed + bottom pane + collapsed terminal + collapsed sections',
    await collectWorkspaceSeams(page),
  );

  // Narrow viewport (side-by-side Transfers + Log) collapsed above app error + status bar.
  await page.setViewportSize({ width: 720, height: 720 });
  await expect(page.locator('.narrow-sections')).toBeVisible();
  await dragResizerTo(page, '.section-resizer:has(+ .narrow-sections)', 720);
  await assertNoDoubleBorderSeams(
    page,
    'narrow side-by-side collapsed transfers+log + app error + status bar',
    await collectWorkspaceSeams(page),
  );
});

test('top-collapsed panes, vertical extremes, narrow, and settings seams stay 1px at 1.0x DPR', async ({
  page,
}) => {
  await runTopCollapseAndAllSeams(page, '1.0x DPR');
});

test('site manager error strip above modal footer stays 1px', async ({ page }) => {
  await page.goto('/test/visual/visual.html');
  await expect(page.locator('.pane-list').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  await triggerMenuAction(page, 'bookmarks', 'manage-bookmarks');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();

  await page.evaluate(() => {
    window.api.sites.saveFolder = async () => ({ ok: false, error: 'Folder save failed' });
  });
  await dialog.locator('button[data-action="add-folder"]').click();
  const input = dialog.getByRole('textbox', { name: en.siteManagerDialog.folderNamePlaceholder });
  await input.fill('Broken');
  await input.press('Enter');

  const alert = dialog.getByRole('alert');
  await expect(alert).toContainText('Folder save failed');
  await expect(alert).not.toHaveClass(/is-opening/);

  const seams = await dialog.evaluate((el) => {
    const out: SeamProbe[] = [];
    for (const [sel, label] of [
      ['.modal-header', 'modal header bottom'],
      ['.site-manage-toolbar', 'site-manage toolbar bottom'],
      ['.bm-scope-switch', 'scope switch top'],
      ['.modal-footer', 'modal footer top'],
      ['.site-manager-error', 'site-manager error top'],
    ] as const) {
      const node = el.querySelector<HTMLElement>(sel);
      if (!node) continue;
      const r = node.getBoundingClientRect();
      out.push({ label, y: label.endsWith('top') ? r.top : r.bottom, x0: r.left, x1: r.right });
    }
    return out;
  });
  await assertNoDoubleBorderSeams(page, 'site manager error + modal footer', seams);
});

test.describe('125% Windows DPI scaling', () => {
  test.use({ deviceScaleFactor: 1.25 });

  test('collapsed panels + app error + status bar stay strictly 1px and centered at 1.25x DPR', async ({
    page,
  }) => {
    await page.goto('/test/visual/visual.html');
    await expect(page.locator('.pane-list').first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready);

    const viewportHeight = page.viewportSize()!.height;
    await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
    await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', viewportHeight);
    await dragResizerTo(page, '.section-resizer:has(+ .transfer-queue)', viewportHeight);
    await triggerAppError(page);

    await assertNoDoubleBorderSeams(
      page,
      '1.25x DPR collapsed transfers + log + app error + status bar',
      await collectWorkspaceSeams(page),
    );

    const buttonGaps = await page.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.log-panel-header')!;
      const hRect = header.getBoundingClientRect();
      return Array.from(header.querySelectorAll<HTMLElement>('.header-icon-btn')).map((btn) => {
        const r = btn.getBoundingClientRect();
        return { top: r.top - hRect.top, bottom: hRect.bottom - r.bottom };
      });
    });
    for (const gap of buttonGaps) {
      expect(Math.abs(gap.top - gap.bottom)).toBeLessThanOrEqual(0.5);
    }

    const helpMenu = page.locator('.menu-bar-trigger[data-menu="help"]');
    if (await helpMenu.isVisible()) {
      await helpMenu.click();
      const dropdownLocator = page.locator('.menu-bar .menu-dropdown');
      await expect(dropdownLocator).toBeVisible();
      await dropdownLocator.evaluate((el) =>
        Promise.all(el.getAnimations().map((animation) => animation.finished.catch(() => {}))),
      );
      const clearance = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('.menu-bar')!.getBoundingClientRect();
        const dropdown = document
          .querySelector<HTMLElement>('.menu-bar .menu-dropdown')!
          .getBoundingClientRect();
        return dropdown.top - bar.bottom;
      });
      expect(clearance).toBeGreaterThanOrEqual(1.5);
    }
  });

  test('top-collapsed panes, vertical extremes, narrow, and settings seams stay 1px at 1.25x DPR', async ({
    page,
  }) => {
    await runTopCollapseAndAllSeams(page, '1.25x DPR');
  });
});

test.describe('150% Windows DPI scaling', () => {
  test.use({ deviceScaleFactor: 1.5 });

  test('top-collapsed panes, vertical extremes, narrow, and settings seams stay 1px at 1.5x DPR', async ({
    page,
  }) => {
    await runTopCollapseAndAllSeams(page, '1.5x DPR');
  });
});

test('reset layout fits exactly two transfers flush on a 1px seam with equal log height', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1180, height: 740 });
  await page.goto('/test/visual/visual.html');
  await expect(page.locator('.transfer-item').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  await page.locator(`[data-tooltip="${en.viewToolbar.toggleLog}"]`).first().click();
  await expect(page.locator('.log-panel')).toBeVisible();

  // Disturb both section heights first, then run Reset Layout and Cache.
  await dragResizerTo(page, '.section-resizer:has(+ .log-panel)', 520);
  await dragResizerTo(page, '.section-resizer:has(+ .transfer-queue)', 360);
  await triggerMenuAction(page, 'edit', 'reset-layout');
  const confirmDialog = page.getByRole('alertdialog');
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: en.common.reset }).click();
  await expect(confirmDialog).toHaveCount(0);

  for (const platform of ['windows', 'linux'] as const) {
    await page.evaluate((plat) => {
      document.documentElement.dataset.platform = plat;
    }, platform);
    await page.evaluate(() => document.fonts.ready);

    const metrics = await page.evaluate(() => {
      const transfers = document
        .querySelector<HTMLElement>('.transfer-queue')!
        .getBoundingClientRect();
      const log = document.querySelector<HTMLElement>('.log-panel')!.getBoundingClientRect();
      const list = document.querySelector<HTMLElement>('.transfer-list')!.getBoundingClientRect();
      const items = Array.from(document.querySelectorAll<HTMLElement>('.transfer-item')).map((el) =>
        el.getBoundingClientRect(),
      );
      const resizer = document
        .querySelector<HTMLElement>('.section-resizer:has(+ .log-panel)')!
        .getBoundingClientRect();
      return {
        transfersHeight: transfers.height,
        logHeight: log.height,
        listTop: list.top,
        listBottom: list.bottom,
        firstTop: items[0]?.top ?? -1,
        secondBottom: items[1]?.bottom ?? -1,
        thirdTop: items[2]?.top ?? -1,
        resizerTop: resizer.top,
        resizerHeight: resizer.height,
      };
    });

    expect(metrics.transfersHeight).toBe(SETTINGS_DEFAULTS.transferQueueHeight);
    expect(metrics.logHeight).toBe(SETTINGS_DEFAULTS.logPanelHeight);
    expect(metrics.logHeight).toBe(metrics.transfersHeight);
    expect(metrics.firstTop).toBe(metrics.listTop);
    // Row 2 clips only its 1px inset bottom shadow so the 1px section resizer forms a single seam.
    expect(metrics.secondBottom - metrics.listBottom).toBe(1);
    expect(metrics.thirdTop).toBeGreaterThan(metrics.listBottom);
    expect(metrics.resizerTop).toBe(metrics.listBottom);
    expect(metrics.resizerHeight).toBe(1);

    await assertNoDoubleBorderSeams(
      page,
      `reset layout transfers/log seam (${platform})`,
      await collectWorkspaceSeams(page),
    );
  }
});

test('narrow side-by-side Transfers header keeps flush Clear and Pause/Stop unclipped at the trailing edge', async ({
  page,
}) => {
  for (const lang of ['en', 'de'] as const) {
    await page.setViewportSize({ width: 560, height: 720 });
    await page.goto(`/test/visual/visual.html?lang=${lang}`);
    await expect(page.locator('.transfer-item').first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready);

    // Open Log so Transfers shares the narrow row side-by-side (~275px wide).
    await page.locator('.view-toolbar button[data-action="toggle-log"]').click();
    await expect(page.locator('.narrow-sections')).toBeVisible();

    const measureHeaderControls = () =>
      page.evaluate(() => {
        const header = document.querySelector<HTMLElement>('.transfer-queue-header')!;
        const right = header.querySelector<HTMLElement>('.transfer-queue-header-right')!;
        const clear = header.querySelector<HTMLElement>(
          '[data-action="transfer-clear-completed"]',
        )!;
        const retry = header.querySelector<HTMLElement>('[data-action="retry-all"]');
        const retryLabel = retry?.querySelector<HTMLElement>('.transfer-retry-all-label') ?? null;
        const pause = header.querySelector<HTMLElement>('[data-action="transfer-pause-all"]')!;
        const stop = header.querySelector<HTMLElement>('[data-action="transfer-stop-all"]')!;
        const overall = header.querySelector<HTMLElement>('.transfer-overall');
        const track = header.querySelector<HTMLElement>('.transfer-overall-track');
        const pct = header.querySelector<HTMLElement>('.transfer-overall-pct');
        const h = header.getBoundingClientRect();
        const rightRect = right.getBoundingClientRect();
        const c = clear.getBoundingClientRect();
        const r = retry?.getBoundingClientRect() ?? null;
        const p = pause.getBoundingClientRect();
        const s = stop.getBoundingClientRect();
        const overallRect = overall?.getBoundingClientRect() ?? null;
        const pctRect = pct?.getBoundingClientRect() ?? null;
        return {
          trailingInset: h.right - rightRect.right,
          clearWidth: c.width,
          retryWidth: r ? r.width : null,
          retryBeforeClear:
            r !== null && overallRect !== null && r.left >= overallRect.right && r.right <= c.left,
          retryCompact: retryLabel !== null && getComputedStyle(retryLabel).display === 'none',
          pauseWidth: p.width,
          stopWidth: s.width,
          stopInsideHeader: s.right <= h.right + 0.5 && s.left >= h.left,
          trackHidden: track ? getComputedStyle(track).display === 'none' : false,
          pctUnclipped:
            overallRect !== null &&
            pctRect !== null &&
            pctRect.right <= overallRect.right + 0.5 &&
            pctRect.left >= overallRect.left - 0.5,
        };
      });

    // Active transfer + overall progress only.
    const activeMetrics = await measureHeaderControls();
    expect(activeMetrics.stopInsideHeader, `${lang} active`).toBe(true);
    expect(
      Math.abs(activeMetrics.trailingInset - 12),
      `${lang} active chrome inset`,
    ).toBeLessThanOrEqual(1);
    expect(activeMetrics.clearWidth, `${lang} clear width`).toBe(28);
    expect(activeMetrics.pauseWidth, `${lang} pause width`).toBe(28);
    expect(activeMetrics.stopWidth, `${lang} stop width`).toBe(28);

    // Active transfer + failed transfer (prepends compact Retry cell before
    // Clear + Pause | Stop without shifting their trailing alignment).
    await page.evaluate(() => {
      const store = (
        window as unknown as {
          transferStore: {
            setTransfersStore: (_updater: (_prev: Record<string, unknown>) => unknown) => void;
          };
        }
      ).transferStore;
      store.setTransfersStore((prev) => ({
        ...prev,
        failedRow: {
          id: 'failedRow',
          name: 'archive.tar.gz',
          direction: 'up',
          protocol: 'sftp',
          connectionId: 'visual-remote',
          localFile: 'C:/archive.tar.gz',
          remoteTarget: '/archive.tar.gz',
          status: 'error',
          bytes: 0,
          total: 1024,
          startedAt: Date.now(),
        },
      }));
    });
    await expect(page.locator('.transfer-queue-header [data-action="retry-all"]')).toBeVisible();

    const withRetryMetrics = await measureHeaderControls();
    expect(withRetryMetrics.stopInsideHeader, `${lang} retry+active`).toBe(true);
    expect(
      Math.abs(withRetryMetrics.trailingInset - 12),
      `${lang} retry+active chrome inset`,
    ).toBeLessThanOrEqual(1);
    expect(withRetryMetrics.clearWidth).toBe(28);
    expect(withRetryMetrics.retryWidth).toBe(28);
    expect(withRetryMetrics.retryBeforeClear, `${lang} retry sits between overall and Clear`).toBe(
      true,
    );
    expect(withRetryMetrics.retryCompact, `${lang} retry folds to square 28x28 icon cell`).toBe(
      true,
    );
    // Pause and Stop keep their fixed geometry untouched when Retry appears before Clear.
    expect(withRetryMetrics.pauseWidth).toBe(28);
    expect(withRetryMetrics.stopWidth).toBe(28);
    expect(withRetryMetrics.trackHidden, `${lang} compact track hidden`).toBe(true);
    expect(withRetryMetrics.pctUnclipped, `${lang} pct unclipped`).toBe(true);
  }

  // Long locale right above the fold thresholds (content box > 540px active, > 440px idle)
  // keeps Retry labeled without clipping overall percentage or Clear + Pause | Stop.
  await page.setViewportSize({ width: 568, height: 720 });
  await page.goto('/test/visual/visual.html?lang=pt-BR');
  await expect(page.locator('.transfer-item').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => {
    const store = (
      window as unknown as {
        transferStore: {
          setTransfersStore: (_updater: (_prev: Record<string, unknown>) => unknown) => void;
        };
      }
    ).transferStore;
    store.setTransfersStore((prev) => ({
      ...prev,
      failedRow: {
        id: 'failedRow',
        name: 'archive.tar.gz',
        direction: 'up',
        protocol: 'sftp',
        connectionId: 'visual-remote',
        localFile: 'C:/archive.tar.gz',
        remoteTarget: '/archive.tar.gz',
        status: 'error',
        bytes: 0,
        total: 1024,
        startedAt: Date.now(),
      },
    }));
  });
  await expect(page.locator('.transfer-queue-header [data-action="retry-all"]')).toBeVisible();

  const measureFullHeader = () =>
    page.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.transfer-queue-header')!;
      const right = header.querySelector<HTMLElement>('.transfer-queue-header-right')!;
      const clear = header.querySelector<HTMLElement>('[data-action="transfer-clear-completed"]')!;
      const retry = header.querySelector<HTMLElement>('[data-action="retry-all"]')!;
      const retryLabel = retry.querySelector<HTMLElement>('.transfer-retry-all-label')!;
      const overall = header.querySelector<HTMLElement>('.transfer-overall');
      const pct = header.querySelector<HTMLElement>('.transfer-overall-pct');
      const h = header.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      const c = clear.getBoundingClientRect();
      const r = retry.getBoundingClientRect();
      const overallRect = overall?.getBoundingClientRect() ?? null;
      const pctRect = pct?.getBoundingClientRect() ?? null;
      return {
        trailingInset: h.right - rightRect.right,
        labelVisible: getComputedStyle(retryLabel).display !== 'none',
        labelUnclipped: retryLabel.scrollWidth <= retryLabel.clientWidth + 1,
        retryFitsBeforeClear: r.right <= c.left,
        pctUnclipped:
          overallRect === null ||
          (pctRect !== null &&
            pctRect.right <= overallRect.right + 0.5 &&
            pctRect.left >= overallRect.left - 0.5),
      };
    });

  const ptActive = await measureFullHeader();
  expect(ptActive.labelVisible, 'pt-BR active above 540px keeps label').toBe(true);
  expect(ptActive.labelUnclipped, 'pt-BR active label is not ellipsized').toBe(true);
  expect(ptActive.retryFitsBeforeClear, 'pt-BR active retry clears right buttons').toBe(true);
  expect(ptActive.pctUnclipped, 'pt-BR active pct unclipped').toBe(true);
  expect(Math.abs(ptActive.trailingInset - 12), 'pt-BR active chrome inset').toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 468, height: 720 });
  await page.evaluate(() => {
    const store = (
      window as unknown as {
        transferStore: {
          setTransfersStore: (_updater: (_prev: Record<string, unknown>) => unknown) => void;
        };
      }
    ).transferStore;
    store.setTransfersStore((prev) =>
      Object.fromEntries(
        Object.entries(prev).filter(([, row]) => (row as { status?: string }).status === 'error'),
      ),
    );
  });
  await expect(page.locator('.transfer-overall')).toHaveCount(0);
  const ptIdle = await measureFullHeader();
  expect(ptIdle.labelVisible, 'pt-BR idle above 440px keeps label').toBe(true);
  expect(ptIdle.labelUnclipped, 'pt-BR idle label is not ellipsized').toBe(true);
  expect(ptIdle.retryFitsBeforeClear, 'pt-BR idle retry clears right buttons').toBe(true);
  expect(Math.abs(ptIdle.trailingInset - 12), 'pt-BR idle chrome inset').toBeLessThanOrEqual(1);
});
