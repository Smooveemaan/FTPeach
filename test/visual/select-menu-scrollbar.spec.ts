import { expect, test } from '@playwright/test';

for (const language of ['en', 'he']) {
  test(`settings language menu scrollbar can be dragged (${language})`, async ({ page }) => {
    await page.goto(`/test/visual/visual.html?lang=${language}`);
    await expect(page.locator('html')).toHaveAttribute('lang', language);
    await expect(page.locator('html')).toHaveAttribute('dir', language === 'he' ? 'rtl' : 'ltr');
    await page.locator('.view-toolbar-settings').click();
    await page.locator('.settings-nav-item[data-category="interface"]').click();
    await page.locator('.interface-language-select > .language-select-trigger').click();

    const dropdown = page.locator(
      '.language-select-dropdown:not(.select-menu-sizer) > .menu-items',
    );
    await expect(dropdown).toBeVisible();
    const grip = await dropdown.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const rtl = getComputedStyle(element).direction === 'rtl';
      const x = rtl ? bounds.left + 4 : bounds.right - 4;
      // Opening the menu scrolls the active language into view, so the thumb
      // is not necessarily at the top. Grab its current midpoint and drag
      // toward whichever side of the track has room.
      const maxScroll = element.scrollHeight - element.clientHeight;
      const thumbRatio = element.clientHeight / element.scrollHeight;
      const thumbHeight = Math.max(20, bounds.height * thumbRatio);
      const trackTravel = bounds.height - thumbHeight;
      const scrollFraction = maxScroll > 0 ? element.scrollTop / maxScroll : 0;
      const thumbMidY = bounds.top + scrollFraction * trackTravel + thumbHeight / 2;
      const dragDown = element.scrollTop <= maxScroll / 2;
      const target = document.elementFromPoint(x, thumbMidY);
      return {
        x,
        y: thumbMidY,
        targetY: thumbMidY + (dragDown ? 60 : -60),
        dragDown,
        before: element.scrollTop,
        hitsDropdown:
          target !== null &&
          (element.contains(target) || Boolean(target.closest('.app-scrollbar'))),
      };
    });
    expect(grip.hitsDropdown).toBe(true);

    await page.mouse.move(grip.x, grip.y);
    const hitsOverlayTrack = await page.evaluate(({ x, y }) => {
      const target = document.elementFromPoint(x, y);
      return Boolean(target?.closest('.app-scrollbar.is-vertical.is-visible'));
    }, grip);
    expect(hitsOverlayTrack).toBe(true);

    await page.mouse.down();
    await page.mouse.move(grip.x, grip.targetY, { steps: 6 });
    await page.mouse.up();

    await expect(dropdown).toBeVisible();
    const after = await dropdown.evaluate((element) => element.scrollTop);
    if (grip.dragDown) {
      expect(after).toBeGreaterThan(grip.before);
    } else {
      expect(after).toBeLessThan(grip.before);
    }
  });
}
