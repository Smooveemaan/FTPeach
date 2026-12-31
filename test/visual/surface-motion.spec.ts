import { expect, test } from '@playwright/test';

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
