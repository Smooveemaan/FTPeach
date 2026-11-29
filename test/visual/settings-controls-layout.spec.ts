import { expect, test } from '@playwright/test';

test('settings sliders keep fixed track width across value lengths and inline path fields stay on one row', async ({
  page,
}) => {
  await page.goto('/test/visual/visual.html');
  await page.evaluate(() => document.fonts.ready);
  await page.locator('.view-toolbar-settings').click();
  await expect(page.locator('.modal-settings')).toBeVisible();

  await page.locator('.settings-nav-item[data-category="interface"]').click();

  // Every step slider must keep its 148px track and 38px value column even when
  // its formatted label shrinks (e.g. "100%" -> "90%" or "12 px" -> "9 px").
  for (const label of ['Interface scale', 'File list size', 'Terminal font size']) {
    const input = page.getByRole('slider', { name: label });
    const row = page.locator('.step-slider', { has: input });
    const readMetrics = () =>
      row.evaluate((element) => ({
        trackWidth: element.querySelector('.step-slider-track')!.getBoundingClientRect().width,
        scaleWidth: element.querySelector('.step-slider-scale')!.getBoundingClientRect().width,
        valueWidth: element.querySelector('.step-slider-value')!.getBoundingClientRect().width,
      }));

    const initial = await readMetrics();
    expect(initial.trackWidth).toBeCloseTo(148, 0.5);
    expect(initial.scaleWidth).toBeCloseTo(140, 0.5);
    expect(initial.valueWidth).toBeCloseTo(38, 0.5);

    // Step left into shorter 2-digit / 1-digit values.
    await input.focus();
    for (let step = 0; step < 3; step += 1) {
      await page.keyboard.press('ArrowLeft');
    }

    const afterStep = await readMetrics();
    expect(afterStep.trackWidth).toBeCloseTo(148, 0.5);
    expect(afterStep.scaleWidth).toBeCloseTo(140, 0.5);
    expect(afterStep.valueWidth).toBeCloseTo(38, 0.5);
  }

  // Inline path fields must stay beside their label instead of wrapping due to
  // browser-dependent default input widths (WebKit size=20).
  const checkInlinePathField = async (ariaLabel: string) => {
    const input = page.locator(`input[aria-label="${ariaLabel}"]`);
    await expect(input).toBeVisible();
    const layout = await input.evaluate((element) => {
      const field = element.closest('.settings-field')!;
      const labelSpan = field.querySelector(':scope > span')!.getBoundingClientRect();
      const control = field.querySelector('.saved-secret-control')!.getBoundingClientRect();
      const inputBox = element.getBoundingClientRect();
      return {
        wrapped: control.top >= labelSpan.bottom - 1,
        inputWidth: inputBox.width,
      };
    });
    expect(layout.wrapped, `${ariaLabel} should remain inline with its label`).toBe(false);
    expect(layout.inputWidth).toBeGreaterThan(100);
  };

  await checkInlinePathField('Default folder for Computer');

  await page.locator('.settings-nav-item[data-category="logging"]').click();
  await checkInlinePathField('Log folder');

  // Direct-child input rule must not collapse nested PasswordInput in Proxy settings.
  await page.locator('.settings-nav-item[data-category="connection"]').click();
  const proxyToggle = page.getByRole('checkbox', { name: 'Use a proxy for connections' });
  if (!(await proxyToggle.isChecked())) {
    await proxyToggle.click();
  }
  const proxyPassword = page.locator(
    '.settings-panel .saved-secret-control .password-input > input',
  );
  await expect(proxyPassword).toBeVisible();
  expect((await proxyPassword.boundingBox())!.width).toBeGreaterThan(120);
});
