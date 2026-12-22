import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

const propertiesLabel = (lang: 'en' | 'ar') =>
  (
    JSON.parse(
      readFileSync(new URL(`../../src/i18n/locales/${lang}.json`, import.meta.url), 'utf8'),
    ) as { paneMenu: { properties: string } }
  ).paneMenu.properties;

/* The section divider in Properties… is one continuous full-width line and
   both label/value groups share the same subgrid columns across LTR and RTL. */
for (const [label, lang] of [
  ['LTR', 'en'],
  ['RTL', 'ar'],
] as const) {
  test(`folder Properties divider is unbroken and columns stay aligned (${label})`, async ({
    page,
  }) => {
    await page.goto(`/test/visual/visual.html?lang=${lang}`);
    await page.evaluate(() => {
      window.api.fsLocal.folderStats = async () => ({
        ok: true,
        stats: {
          folders: 1,
          files: 7,
          totalBytes: 158_427_341,
          skippedLinks: 0,
          skippedUnreadable: 0,
          truncated: false,
        },
      });
    });

    const localPane = page.locator('.pane[data-side="a"]');
    await localPane.locator('[role="option"][data-name="Downloads"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: propertiesLabel(lang), exact: true }).click();

    const modal = page.locator('.modal-folder-properties');
    await expect(modal).toBeVisible();
    await expect(modal.locator('[data-action="folder-properties-close"]')).toBeVisible();

    const layout = await modal.evaluate((root) => {
      const grid = root.querySelector('.folder-props-grid')!.getBoundingClientRect();
      const sections = Array.from(root.querySelectorAll('.folder-props-section'));
      const sectionRect = sections[0]!.getBoundingClientRect();
      const sectionBorder = getComputedStyle(sections[0]!).borderTopWidth;
      const groups = Array.from(root.querySelectorAll('.folder-props-group'));
      const valueEdges = groups.map((group) =>
        Array.from(group.querySelectorAll('dd')).map((dd) => {
          const r = dd.getBoundingClientRect();
          return { left: r.left, right: r.right };
        }),
      );
      return {
        sectionCount: sections.length,
        sectionBorder,
        gridLeft: grid.left,
        gridRight: grid.right,
        sectionLeft: sectionRect.left,
        sectionRight: sectionRect.right,
        valueEdges,
      };
    });

    expect(layout.sectionCount).toBe(1);
    expect(layout.sectionBorder).toBe('1px');
    expect(Math.abs(layout.sectionLeft - layout.gridLeft)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(layout.sectionRight - layout.gridRight)).toBeLessThanOrEqual(0.5);

    const allValues = layout.valueEdges.flat();
    expect(allValues.length).toBeGreaterThanOrEqual(4);
    const first = allValues[0]!;
    for (const edge of allValues.slice(1)) {
      expect(Math.abs(edge.left - first.left)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(edge.right - first.right)).toBeLessThanOrEqual(0.5);
    }
  });
}
