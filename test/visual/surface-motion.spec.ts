import { expect, test, type Page } from '@playwright/test';

type WaapiWindow = Window & { __waapiStarted?: Element[] };

async function installWaapiRecorder(page: Page) {
  await page.addInitScript(() => {
    const started: Element[] = [];
    (window as WaapiWindow).__waapiStarted = started;
    const orig = Element.prototype.animate;
    Element.prototype.animate = function (
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: number | KeyframeAnimationOptions,
    ) {
      const anim = orig.call(this, keyframes, options);
      started.push(this);
      return anim;
    };
  });
}

async function clearWaapiRecorder(page: Page) {
  await page.evaluate(() => {
    const started = (window as WaapiWindow).__waapiStarted;
    if (started) started.length = 0;
  });
}

async function countStartedWaapi(page: Page, selector: string): Promise<number> {
  return page.evaluate((sel) => {
    const started = (window as WaapiWindow).__waapiStarted ?? [];
    return started.filter((el) => el.matches(sel)).length;
  }, selector);
}

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`MOT-01: modal entrance animates with ${reducedMotion} without blocking focus or Escape`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion });
    await page.goto('/test/visual/visual.html');
    await expect(page.locator('.view-toolbar-settings')).toBeVisible();

    await page.locator('.view-toolbar-settings').click();
    const overlay = page.locator('.modal-overlay');
    const modal = page.locator('.modal-overlay > .modal');
    await expect(modal).toBeVisible();

    const styles = await page.evaluate(() => {
      const ov = document.querySelector<HTMLElement>('.modal-overlay')!;
      const titleBar = document.querySelector<HTMLElement>('.title-bar')!;
      const dlg = document.querySelector<HTMLElement>('.modal-overlay > .modal')!;
      const ovStyle = getComputedStyle(ov, '::before');
      const titleBarScrim = getComputedStyle(titleBar, '::after');
      const dlgStyle = getComputedStyle(dlg);
      return {
        overlayName: ovStyle.animationName,
        overlayDuration: ovStyle.animationDuration,
        titleBarScrimName: titleBarScrim.animationName,
        titleBarScrimTransition: titleBarScrim.transitionDuration,
        modalName: dlgStyle.animationName,
        modalDuration: dlgStyle.animationDuration,
        focusInside: dlg.contains(document.activeElement),
      };
    });

    expect(styles.focusInside).toBe(true);
    expect(styles.titleBarScrimTransition).toBe('0s');
    if (reducedMotion === 'reduce') {
      expect(styles.overlayName).toBe('none');
      expect(styles.titleBarScrimName).toBe('none');
      expect(styles.modalName).toBe('none');
    } else {
      expect(styles.overlayName).toBe('modal-overlay-in');
      expect(styles.overlayDuration).toBe('0.12s');
      expect(styles.titleBarScrimName).toBe('modal-overlay-in');
      expect(styles.modalName).toBe('modal-dialog-in');
      expect(styles.modalDuration).toBe('0.14s');
    }

    // Wait for animations to finish and verify no residual transform stays on the dialog.
    const settledTransform = await modal.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((a) => a.finished));
      return getComputedStyle(el).transform;
    });
    expect(settledTransform).toBe('none');

    // Escape closes immediately.
    await page.keyboard.press('Escape');
    await expect(overlay).toBeHidden();
  });

  test(`MOT-02: dropdowns, context menus, and pickers respect direction and ${reducedMotion}`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion });
    await page.goto('/test/visual/visual.html');
    await expect(page.locator('.pane[data-side="a"] .pane-source')).toBeVisible();

    // Open PaneSourceSwitcher dropdown (downward).
    await page.locator('.pane[data-side="a"] .pane-source').click();
    const sourceMenu = page.locator('.pane-source-menu.menu-dropdown');
    await expect(sourceMenu).toBeVisible();
    const menuStyle = await sourceMenu.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        name: cs.animationName,
        duration: cs.animationDuration,
        originY: parseFloat(cs.transformOrigin.split(' ')[1] ?? '0'),
      };
    });
    if (reducedMotion === 'reduce') {
      expect(menuStyle.name).toBe('none');
    } else {
      expect(menuStyle.name).toBe('menu-popover-in-down');
      expect(menuStyle.duration).toBe('0.11s');
      expect(menuStyle.originY).toBe(0);
    }
    await page.keyboard.press('Escape');

    // Open a file context menu.
    await page.locator('.pane-list[data-side="a"] .row').first().click({ button: 'right' });
    const ctx = page.locator('.context-menu');
    await expect(ctx).toBeVisible();
    const ctxStyle = await ctx.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { name: cs.animationName, duration: cs.animationDuration };
    });
    if (reducedMotion === 'reduce') {
      expect(ctxStyle.name).toBe('none');
    } else {
      expect(ctxStyle.name).toBe('menu-popover-in-down');
      expect(ctxStyle.duration).toBe('0.11s');
    }
    await page.keyboard.press('Escape');

    // Open SiteManager via the cross-platform pane header button, select a bookmark, and open its icon picker.
    await page.getByRole('button', { name: 'Manage Bookmarks…' }).click();
    await expect(page.locator('.modal-site-manager')).toBeVisible();
    await page.locator('.site-manage-row:not(.is-folder)').first().click();
    const iconTrigger = page.locator('.site-appearance-trigger').first();
    await expect(iconTrigger).toBeVisible();
    await iconTrigger.click();
    const picker = page.locator('.site-icon-dropdown');
    await expect(picker).toBeVisible();
    const pickerStyle = await picker.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { name: cs.animationName, duration: cs.animationDuration };
    });
    if (reducedMotion === 'reduce') {
      expect(pickerStyle.name).toBe('none');
    } else {
      expect(pickerStyle.name).toBe('menu-popover-in-down');
      expect(pickerStyle.duration).toBe('0.11s');
    }
  });

  test(`MOT-03: tooltip fades on first show and switches instantly on adjacent buttons (${reducedMotion})`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion });
    await page.goto('/test/visual/visual.html');
    const settingsBtn = page.locator('.view-toolbar-settings');
    const refreshBtn = page.locator('.view-toolbar button[data-tooltip]').first();
    await expect(settingsBtn).toBeVisible();
    await expect(refreshBtn).toBeVisible();

    // First hover waits ~500ms and fades in (90ms) when motion is enabled.
    await refreshBtn.hover();
    const tooltip = page.locator('.floating-tooltip');
    await expect(tooltip).toHaveClass(/\bvisible\b/, { timeout: 2000 });
    const firstStyle = await tooltip.evaluate((el) => ({
      instant: el.classList.contains('instant'),
      duration: getComputedStyle(el).transitionDuration,
      text: el.textContent,
    }));
    expect(firstStyle.instant).toBe(false);
    expect(firstStyle.duration).toBe(reducedMotion === 'reduce' ? '0s' : '0.09s');

    // Moving to an adjacent toolbar button switches immediately with 0ms transition.
    await settingsBtn.hover();
    const secondStyle = await tooltip.evaluate((el) => ({
      visible: el.classList.contains('visible'),
      instant: el.classList.contains('instant'),
      duration: getComputedStyle(el).transitionDuration,
      text: el.textContent,
    }));
    expect(secondStyle.visible).toBe(true);
    expect(secondStyle.instant).toBe(true);
    expect(secondStyle.duration).toBe('0s');
    expect(secondStyle.text).not.toBe(firstStyle.text);
  });
}

test('MOT-02: flipped upward SelectMenu anchors transform-origin at bottom in RTL too', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 960, height: 520 });
  await page.goto('/test/visual/visual.html?lang=he');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');

  await page.locator('.view-toolbar-settings').click();
  await page.locator('.settings-nav-item[data-category="interface"]').click();
  const trigger = page.locator('.interface-language-select > .language-select-trigger');
  await trigger.scrollIntoViewIfNeeded();
  await trigger.click();

  const dropdown = page.locator('.language-select-dropdown.select-menu-portal');
  await expect(dropdown).toBeVisible();
  const origin = await dropdown.evaluate((el: HTMLElement) => {
    const cs = getComputedStyle(el);
    const [x, y] = cs.transformOrigin.split(' ').map(parseFloat);
    return {
      openAbove: el.classList.contains('open-above'),
      animationName: cs.animationName,
      x: x ?? 0,
      y: y ?? 0,
      width: el.offsetWidth,
      height: el.offsetHeight,
    };
  });
  // In RTL, origin X anchors to the right edge (~width).
  expect(Math.abs(origin.x - origin.width)).toBeLessThanOrEqual(1);
  if (origin.openAbove) {
    expect(origin.animationName).toBe('menu-popover-in-up');
    expect(Math.abs(origin.y - origin.height)).toBeLessThanOrEqual(1);
  } else {
    expect(origin.animationName).toBe('menu-popover-in-down');
    expect(origin.y).toBe(0);
  }
});

test('MOT-02: folder submenu escapes parent dropdown overflow and stays clickable', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/test/visual/visual.html?folderAudit');

  // Open the Bookmarks dropdown via MenuBar when present (Windows/Linux),
  // otherwise via pane B's cross-platform source menu (WebKit/macOS).
  const bookmarksMenu = page.locator('.menu-bar-trigger[data-menu="bookmarks"]');
  if (await bookmarksMenu.isVisible()) {
    await bookmarksMenu.click();
  } else {
    await page.locator('.pane[data-side="b"] .pane-source').click();
  }
  const dropdown = page.locator('.menu-dropdown').first();
  await expect(dropdown).toBeVisible();
  await dropdown.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((a) => a.finished));
  });

  const folderItem = dropdown.locator('.menu-item[aria-haspopup="menu"]').first();
  await expect(folderItem).toBeVisible();
  await folderItem.hover();

  const submenu = page.locator('.context-submenu').first();
  await expect(submenu).toBeVisible();
  await submenu.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((a) => a.finished));
  });

  const hit = await page.evaluate(() => {
    const parent = document.querySelector<HTMLElement>('.menu-dropdown')!;
    const sub = document.querySelector<HTMLElement>('.context-submenu')!;
    const pRect = parent.getBoundingClientRect();
    const sRect = sub.getBoundingClientRect();
    // Probe a point well outside the parent dropdown's overflow clip box.
    const probeX = sRect.right > pRect.right ? sRect.right - 16 : sRect.left + 16;
    const probeY = sRect.top + sRect.height / 2;
    const target = document.elementFromPoint(probeX, probeY);
    return {
      parentWillChange: getComputedStyle(parent).willChange,
      escapesHorizontally: sRect.right > pRect.right + 50 || sRect.left < pRect.left - 50,
      clickable: target !== null && sub.contains(target),
    };
  });
  expect(hit.parentWillChange).toBe('auto');
  expect(hit.escapesHorizontally).toBe(true);
  expect(hit.clickable).toBe(true);
});

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`MOT-04: switching tabs stays 0ms while closing a tab FLIPs neighbors (${reducedMotion})`, async ({
    page,
  }) => {
    await installWaapiRecorder(page);
    await page.emulateMedia({ reducedMotion });
    await page.goto('/test/visual/visual.html');
    const addBtn = page.locator('.tab-strip-add');
    await expect(addBtn).toBeVisible();

    // Add a 3rd tab so closing the middle tab shifts the trailing tab and "+" button.
    await addBtn.click();
    await expect(page.locator('.tab-strip-item')).toHaveCount(3);

    // Switching active tab must trigger zero animations (Frequency Law: 0ms).
    await clearWaapiRecorder(page);
    await page.locator('.tab-strip-item').first().click();
    const switchAnims = await countStartedWaapi(page, '.tab-strip-item, .tab-strip-add');
    expect(switchAnims).toBe(0);

    // Close the first tab via its close button and inspect WAAPI FLIP animations.
    const firstTab = page.locator('.tab-strip-item').first();
    await firstTab.hover();
    await clearWaapiRecorder(page);
    await firstTab.locator('.tab-strip-close').click();
    await expect(page.locator('.tab-strip-item')).toHaveCount(2);

    const closeFlips = await countStartedWaapi(page, '.tab-strip-item, .tab-strip-add');
    if (reducedMotion === 'reduce') {
      expect(closeFlips).toBe(0);
    } else {
      expect(closeFlips).toBeGreaterThan(0);
    }
  });

  test(`MOT-05 & MOT-06: bookmark folders, advanced details, and search bars honor ${reducedMotion}`, async ({
    page,
  }) => {
    await installWaapiRecorder(page);
    await page.emulateMedia({ reducedMotion });
    await page.goto('/test/visual/visual.html?folderAudit');

    // MOT-06: File pane inline filter bar sweeps in on open.
    await page.locator('.pane[data-side="a"] .pane-search-toggle').click();
    const paneFilter = page.locator('.pane[data-side="a"] .pane-filter');
    await expect(paneFilter).toBeVisible();
    const filterAnim = await paneFilter.evaluate((el) => getComputedStyle(el).animationName);
    expect(filterAnim).toBe(reducedMotion === 'reduce' ? 'none' : 'toolbar-search-in');

    // Open SiteManager via cross-platform pane header button.
    await page.getByRole('button', { name: 'Manage Bookmarks…' }).click();
    await expect(page.locator('.modal-site-manager')).toBeVisible();

    // MOT-05: Expand the Archive folder and verify height reveal (0 in reduced motion).
    const folderChevron = page.locator('.site-manage-folder-group .site-manage-chevron').first();
    await expect(folderChevron).toBeVisible();
    // Collapse first if already expanded, then expand cleanly.
    if ((await folderChevron.getAttribute('aria-expanded')) === 'true') {
      await folderChevron.click();
    }
    await clearWaapiRecorder(page);
    await folderChevron.click();
    const folderAnims = await countStartedWaapi(page, '.site-manage-folder-children');
    if (reducedMotion === 'reduce') {
      expect(folderAnims).toBe(0);
    } else {
      expect(folderAnims).toBeGreaterThan(0);
    }

    // Switching scope (Servers -> Local Paths) must NOT animate folder expansion.
    await clearWaapiRecorder(page);
    await page.locator('.bm-scope-tab[data-scope="localPaths"]').click();
    const scopeSwitchAnims = await countStartedWaapi(
      page,
      '.site-manage-folder-children, [data-row-id]',
    );
    expect(scopeSwitchAnims).toBe(0);

    // Switch back to Servers, select a site, and expand <details class="site-advanced">.
    await page.locator('.bm-scope-tab[data-scope="bookmarks"]').click();
    await page.locator('.site-manage-row.is-site').first().click();
    const advancedSummary = page.locator('.site-advanced > summary');
    await expect(advancedSummary).toBeVisible();
    const details = page.locator('.site-advanced');
    const toggleDetailsAndWait = async () => {
      const toggled = details.evaluate(
        (el) =>
          new Promise<void>((resolve) =>
            el.addEventListener('toggle', () => resolve(), { once: true }),
          ),
      );
      await advancedSummary.click();
      await toggled;
    };
    if (await details.evaluate((el: HTMLDetailsElement) => el.open)) {
      await toggleDetailsAndWait();
    }
    await clearWaapiRecorder(page);
    await toggleDetailsAndWait();
    const detailsAnims = await countStartedWaapi(page, '.site-advanced-body');
    if (reducedMotion === 'reduce') {
      expect(detailsAnims).toBe(0);
    } else {
      expect(detailsAnims).toBeGreaterThan(0);
    }

    // MOT-06: Bookmark search input animates open.
    await page.locator('.site-manage-search-toggle').click();
    const bmSearchAnim = await page
      .locator('.site-manage-search')
      .evaluate((el) => getComputedStyle(el).animationName);
    expect(bmSearchAnim).toBe(reducedMotion === 'reduce' ? 'none' : 'toolbar-search-in');
  });

  test(`MOT-07: bottom dock panels do not animate on load and slide cleanly on open/close (${reducedMotion})`, async ({
    page,
  }) => {
    await installWaapiRecorder(page);
    await page.emulateMedia({ reducedMotion });
    await page.goto('/test/visual/visual.html');
    await expect(page.locator('.transfer-queue')).toBeVisible();

    // No startup entrance animation on the initially mounted transfer queue.
    const loadAnims = await countStartedWaapi(page, '.transfer-queue');
    expect(loadAnims).toBe(0);

    // Toggle Log panel open via ViewToolbar button: slides in without opacity dimming.
    const logToggle = page.getByRole('button', { name: 'Show/hide log' });
    await clearWaapiRecorder(page);
    await logToggle.click();
    const logPanel = page.locator('.log-panel');
    await expect(logPanel).toBeVisible();
    const openOpacity = await logPanel.evaluate((el) => getComputedStyle(el).opacity);
    const openAnims = await countStartedWaapi(page, '.log-panel');
    expect(openOpacity).toBe('1');
    if (reducedMotion === 'reduce') {
      expect(openAnims).toBe(0);
    } else {
      expect(openAnims).toBeGreaterThan(0);
    }

    // Wait for open animation to settle, then toggle Log off: slides out smoothly and unmounts.
    await logPanel.evaluate((el) =>
      Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {}))),
    );
    await clearWaapiRecorder(page);
    await logToggle.click();
    await expect(logPanel).toHaveCount(0);
    const closeAnims = await countStartedWaapi(page, '.log-panel');
    if (reducedMotion === 'reduce') {
      expect(closeAnims).toBe(0);
    } else {
      expect(closeAnims).toBeGreaterThan(0);
    }
  });

  test(`MOT-08..MOT-15: progress scaleX, refresh spin, segmented slider, and checkboxes honor ${reducedMotion}`, async ({
    page,
  }) => {
    await installWaapiRecorder(page);
    await page.emulateMedia({ reducedMotion });
    await page.goto('/test/visual/visual.html');
    await expect(page.locator('.transfer-queue')).toBeVisible();

    // MOT-08: Determinate transfer progress bar uses transform transition (none in reduce).
    const progressFill = page.locator('.transfer-item .p-fill:not(.is-indeterminate)').first();
    await expect(progressFill).toBeAttached();
    const fillTransition = await progressFill.evaluate((el) => ({
      prop: getComputedStyle(el).transitionProperty,
      duration: getComputedStyle(el).transitionDuration,
      transform: (el as HTMLElement).style.transform,
    }));
    expect(fillTransition.transform).toMatch(/^scaleX\(/);
    if (reducedMotion === 'reduce') {
      expect(fillTransition.duration).toBe('0s');
    } else {
      expect(fillTransition.prop).toContain('transform');
    }

    // MOT-09: Clicking Refresh rotates its SVG once (0 animations in reduce).
    const refreshBtn = page.locator('[data-action="refresh-panes"]');
    await expect(refreshBtn).toBeVisible();
    await clearWaapiRecorder(page);
    await refreshBtn.click();
    const refreshAnims = await countStartedWaapi(page, '[data-action="refresh-panes"] svg');
    if (reducedMotion === 'reduce') {
      expect(refreshAnims).toBe(0);
    } else {
      expect(refreshAnims).toBeGreaterThan(0);
    }

    // MOT-11 & MOT-15: SegmentedControl slides indicator on switch; checkboxes honor reduce.
    await page.locator('.view-toolbar-settings').click();
    const settingsModal = page.locator('.modal-settings');
    await expect(settingsModal).toBeVisible();
    await settingsModal.evaluate((el) =>
      Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {}))),
    );

    const checkbox = settingsModal.locator('.secure-toggle input[type="checkbox"]').first();
    await expect(checkbox).toBeVisible();
    const cbDuration = await checkbox.evaluate((el) => getComputedStyle(el).transitionDuration);
    if (reducedMotion === 'reduce') {
      expect(cbDuration).toBe('0s');
    } else {
      expect(cbDuration).toContain('0.09s');
    }

    await settingsModal.locator('.settings-nav-item[data-category="interface"]').click();
    const segGroup = settingsModal.locator('.settings-segmented').first();
    await expect(segGroup).toBeVisible();
    const radios = segGroup.locator('button[role="radio"]');
    const inactiveIndex = await radios.evaluateAll((els) =>
      els.findIndex((el) => el.getAttribute('aria-checked') === 'false'),
    );
    expect(inactiveIndex).toBeGreaterThanOrEqual(0);
    const inactiveRadio = radios.nth(inactiveIndex);
    await clearWaapiRecorder(page);
    await inactiveRadio.click();
    await expect(inactiveRadio).toHaveAttribute('aria-checked', 'true');
    const sliderAnims = await countStartedWaapi(page, '.settings-segmented-slider');
    if (reducedMotion === 'reduce') {
      expect(sliderAnims).toBe(0);
    } else {
      expect(sliderAnims).toBeGreaterThan(0);
    }
  });
}
