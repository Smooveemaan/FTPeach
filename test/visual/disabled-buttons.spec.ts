import { expect, test } from '@playwright/test';
import type { Locator } from 'playwright-core';
import en from '../../src/i18n/locales/en.json' with { type: 'json' };

interface ButtonVisuals {
  opacity: number;
  backgroundColor: string;
  borderTopColor: string;
  borderBottomColor: string;
  color: string;
  cursor: string;
}

async function readVisuals(locator: Locator): Promise<ButtonVisuals> {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      opacity: Number(style.opacity),
      backgroundColor: style.backgroundColor,
      borderTopColor: style.borderTopColor,
      borderBottomColor: style.borderBottomColor,
      color: style.color,
      cursor: style.cursor,
    };
  });
}

async function readColor(locator: Locator): Promise<string> {
  return locator.evaluate((element) => getComputedStyle(element).color);
}

for (const theme of ['dark', 'light'] as const) {
  test(`disabled buttons share consistent border, surface, and dimmed content in ${theme} theme`, async ({
    page,
  }) => {
    await page.goto('/test/visual/visual.html');
    await expect(page.locator('.pane-list').first()).toBeVisible();
    await page.evaluate((value) => {
      const root = document.documentElement;
      root.setAttribute('data-appearance-switching', '');
      root.setAttribute('data-theme', value);
      void root.offsetHeight;
      root.removeAttribute('data-appearance-switching');
    }, theme);

    // Empty the transfer queue so standalone Clear sits right beside the
    // disabled Pause | Stop button group in the Transfers header.
    await page.evaluate(() => {
      const store = (
        window as unknown as {
          transferStore: { setTransfersStore: (_items: Record<string, unknown>) => void };
        }
      ).transferStore;
      store.setTransfersStore({});
    });
    const clearCompleted = page.locator(
      '.transfer-queue-header button[data-action="transfer-clear-completed"]',
    );
    const stopAll = page.locator('.transfer-queue-header button[data-action="transfer-stop-all"]');
    const pauseAll = page.locator(
      '.transfer-queue-header button[data-action="transfer-pause-all"]',
    );
    const toolbarPauseAll = page.locator('.view-toolbar button[data-action="transfer-pause-all"]');
    const toolbarStopAll = page.locator('.view-toolbar button[data-action="transfer-stop-all"]');

    const leftPane = page.locator('.pane[data-side="a"]');
    const backBtn = leftPane.getByRole('button', { name: en.paneToolbar.back, exact: true });
    const homeBtn = leftPane.getByRole('button', { name: en.filePane.homeFolder, exact: true });

    await expect(clearCompleted).toBeDisabled();
    await expect(pauseAll).toBeDisabled();
    await expect(stopAll).toBeDisabled();
    await expect(toolbarPauseAll).toBeDisabled();
    await expect(toolbarStopAll).toBeDisabled();
    await expect(backBtn).toBeDisabled();
    await expect(homeBtn).toBeEnabled();

    const homeStyle = await readVisuals(homeBtn);
    const backStyle = await readVisuals(backBtn);
    expect(backStyle.opacity).toBe(1);
    expect(backStyle.borderTopColor).toBe(homeStyle.borderTopColor);
    expect(backStyle.borderBottomColor).toBe(homeStyle.borderBottomColor);
    expect(backStyle.backgroundColor).toBe(homeStyle.backgroundColor);
    expect(backStyle.color).not.toBe(homeStyle.color);
    expect(backStyle.cursor).toBe('not-allowed');

    // ViewToolbar queue controls share the bordered disabled chrome with pane
    // toolbar icons; flush section-header cells dim only their icon with no
    // top/bottom border or opaque tile fill.
    for (const control of [toolbarPauseAll, toolbarStopAll]) {
      await expect.poll(() => readVisuals(control)).toEqual(backStyle);
    }
    for (const control of [clearCompleted, pauseAll, stopAll]) {
      await expect
        .poll(() =>
          control.evaluate((element) => {
            const style = getComputedStyle(element);
            return {
              opacity: Number(style.opacity),
              backgroundColor: style.backgroundColor,
              borderTopWidth: style.borderTopWidth,
              borderBottomWidth: style.borderBottomWidth,
              color: style.color,
              cursor: style.cursor,
            };
          }),
        )
        .toEqual({
          opacity: 1,
          backgroundColor: 'rgba(0, 0, 0, 0)',
          borderTopWidth: '0px',
          borderBottomWidth: '0px',
          color: backStyle.color,
          cursor: 'not-allowed',
        });
    }

    // Active-disabled toggle button preserves active chrome while dimming its icon.
    const hideRightPane = page.getByRole('button', {
      name: en.viewToolbar.toggleRightPane,
      exact: true,
    });
    const leftPaneToggle = page.getByRole('button', {
      name: en.viewToolbar.toggleLeftPane,
      exact: true,
    });
    const queueToggle = page.getByRole('button', {
      name: en.viewToolbar.toggleTransferQueue,
      exact: true,
    });

    await hideRightPane.click();
    await expect(leftPaneToggle).toBeDisabled();
    await expect(leftPaneToggle).toHaveClass(/\bactive\b/);
    await expect(queueToggle).toBeEnabled();
    await expect(queueToggle).toHaveClass(/\bactive\b/);

    const activeEnabledStyle = await readVisuals(queueToggle);
    await expect
      .poll(() => readVisuals(leftPaneToggle))
      .toMatchObject({
        opacity: 1,
        borderTopColor: activeEnabledStyle.borderTopColor,
        backgroundColor: activeEnabledStyle.backgroundColor,
        cursor: 'not-allowed',
      });
    await expect.poll(() => readColor(leftPaneToggle)).not.toBe(activeEnabledStyle.color);
    await hideRightPane.click();

    // Select triggers, ghost buttons, danger/vault controls, and modal footer
    // buttons in Settings follow the unified disabled rules.
    await page.locator('.view-toolbar-settings').click();
    const settingsDialog = page.locator('.modal-settings');
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.locator('.settings-nav-item[data-category="interface"]').click();

    const dateTrigger = settingsDialog.getByRole('button', {
      name: en.settings.dateFormatOnlyLabel,
      exact: true,
    });
    const timeTrigger = settingsDialog.getByRole('button', {
      name: en.settings.timeFormatLabel,
      exact: true,
    });
    await expect(dateTrigger).toBeEnabled();
    await expect(timeTrigger).toBeDisabled();

    const dateStyle = await readVisuals(dateTrigger);
    const timeStyle = await readVisuals(timeTrigger);
    expect(timeStyle.opacity).toBe(1);
    expect(timeStyle.borderTopColor).toBe(dateStyle.borderTopColor);
    expect(timeStyle.backgroundColor).toBe(dateStyle.backgroundColor);
    expect(timeStyle.color).not.toBe(dateStyle.color);
    expect(timeStyle.cursor).toBe('not-allowed');
    expect(await readColor(timeTrigger.locator('.language-select-caret'))).not.toBe(
      await readColor(dateTrigger.locator('.language-select-caret')),
    );

    await settingsDialog.locator('.settings-nav-item[data-category="shortcuts"]').click();
    const resetAllBtn = settingsDialog.getByRole('button', {
      name: en.settings.shortcuts.resetAll,
      exact: true,
    });
    await expect(resetAllBtn).toBeDisabled();
    const ghostDisabledStyle = await readVisuals(resetAllBtn);
    expect(ghostDisabledStyle.opacity).toBeCloseTo(0.38, 2);
    expect(ghostDisabledStyle.cursor).toBe('not-allowed');

    // Make settings dirty so Cancel + Save appear, then hold a vault operation
    // open in Security so Cancel (.btn), Save (.btn-primary), Reset (.btn-danger),
    // and Lock now (.vault-lock-toggle.is-unlocked) are all disabled together.
    await settingsDialog.locator('.settings-nav-item[data-category="connection"]').click();
    await settingsDialog
      .getByRole('checkbox', { name: en.settings.saveSessionOnExit, exact: true })
      .click();
    await settingsDialog.locator('.settings-nav-item[data-category="security"]').click();

    const footer = settingsDialog.locator('.modal-footer');
    const cancelBtn = footer.getByRole('button', { name: en.common.cancel, exact: true });
    const saveBtn = footer.getByRole('button', { name: en.common.save, exact: true });
    const resetVaultBtn = settingsDialog.getByRole('button', {
      name: en.settings.security.reset,
      exact: true,
    });
    const lockVaultBtn = settingsDialog.getByRole('button', {
      name: en.settings.security.lockNow,
      exact: true,
    });

    await expect(cancelBtn).toBeEnabled();
    await expect(saveBtn).toBeEnabled();
    await expect(resetVaultBtn).toBeEnabled();
    await expect(lockVaultBtn).toBeEnabled();

    const enabledCancelStyle = await readVisuals(cancelBtn);
    const enabledSaveStyle = await readVisuals(saveBtn);
    const enabledResetStyle = await readVisuals(resetVaultBtn);
    const enabledLockStyle = await readVisuals(lockVaultBtn);

    await page.evaluate(() => {
      window.api.vault.lock = () => new Promise(() => {});
    });
    await lockVaultBtn.click();

    await expect(cancelBtn).toBeDisabled();
    await expect(saveBtn).toBeDisabled();
    await expect(resetVaultBtn).toBeDisabled();
    await expect(lockVaultBtn).toBeDisabled();

    // Neutral secondary button keeps its outline/surface and dims only text.
    await expect
      .poll(() => readVisuals(cancelBtn))
      .toMatchObject({
        opacity: 1,
        borderTopColor: enabledCancelStyle.borderTopColor,
        backgroundColor: enabledCancelStyle.backgroundColor,
        cursor: 'not-allowed',
      });
    await expect.poll(() => readColor(cancelBtn)).not.toBe(enabledCancelStyle.color);

    // Filled primary CTA dims as a whole pill while keeping its accent-fill ink.
    await expect
      .poll(() => readVisuals(saveBtn))
      .toMatchObject({
        color: enabledSaveStyle.color,
        cursor: 'not-allowed',
      });
    expect((await readVisuals(saveBtn)).opacity).toBeCloseTo(0.45, 2);

    // Danger button keeps its opaque tinted surface/outline and dims only text.
    await expect
      .poll(() => readVisuals(resetVaultBtn))
      .toMatchObject({
        opacity: 1,
        borderTopColor: enabledResetStyle.borderTopColor,
        backgroundColor: enabledResetStyle.backgroundColor,
        cursor: 'not-allowed',
      });
    await expect.poll(() => readColor(resetVaultBtn)).not.toBe(enabledResetStyle.color);

    // Unlocked vault toggle keeps neutral outline/surface and dims its green icon.
    await expect
      .poll(() => readVisuals(lockVaultBtn))
      .toMatchObject({
        opacity: 1,
        borderTopColor: enabledLockStyle.borderTopColor,
        backgroundColor: enabledLockStyle.backgroundColor,
        cursor: 'not-allowed',
      });
    await expect.poll(() => readColor(lockVaultBtn)).not.toBe(enabledLockStyle.color);
  });
}
