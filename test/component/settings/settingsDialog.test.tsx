import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UserEvent } from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import SettingsDialog from '../../../src/features/settings/SettingsDialog.tsx';
import type { SettingsDialogProps } from '../../../src/features/settings/SettingsDialog.tsx';
import {
  CommandFailure,
  MAX_TRANSFER_CONCURRENCY,
  MAX_TRANSFER_SPEED_LIMIT_KBPS,
} from '../../../src/platform/ipcContracts.ts';
import { vaultLockEvents } from '../helpers/vaultLocks.ts';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

function renderDialog(overrides: Partial<SettingsDialogProps> = {}) {
  const props: SettingsDialogProps = {
    concurrency: 0,
    connectTimeout: 0,
    notifyOnTransferComplete: false,
    preserveTimestamps: true,
    overwriteAction: 'ask',
    openWithUploadAction: 'ask',
    showTransferOverallProgress: true,
    transferOverallProgressDetails: [],
    compactTransferRows: false,
    ftpActiveMode: false,
    proxyEnabled: false,
    proxyType: 'socks5',
    proxyHost: '',
    proxyPort: 1080,
    proxyUsername: '',
    proxyPasswordSet: false,
    preventSleepDuringTransfers: true,
    transferSpeedLimitKBps: 0,
    openWithAssociations: {},
    theme: 'system',
    colorScheme: 'peach',
    language: 'en',
    interfaceScale: 100,
    fileListScale: 100,
    terminalFontSize: 12,
    dateFormat: 'locale',
    defaultLocalPath: '',
    showHiddenFiles: false,
    foldersFirst: true,
    coloredTabs: true,
    minimizeToTray: false,
    closeToTray: false,
    showMenuBarIcon: true,
    autoCheckUpdates: true,
    autoReconnectTabs: false,
    saveSessionOnExit: true,
    updateStatus: null,
    checkForUpdates: vi.fn(),
    onExportDiagnostics: vi.fn(async () => ({ ok: true })),
    logEnabled: false,
    logShowTimestamps: false,
    logToFile: false,
    extendedLogging: false,
    extendedLoggingUntil: null,
    logFolder: '',
    vaultAutoLockMinutes: 0,
    showSecurityConfirmations: true,
    strictHostKeyCheck: true,
    keyboardShortcuts: {},
    paneOrientation: 'vertical',
    narrow: false,
    onPreview: vi.fn(),
    onSave: vi.fn(),
    onClose: vi.fn(),
    onVaultUnlockRequired: vi.fn(),
    onVaultReset: vi.fn(),
    ...overrides,
  };
  return { ...render(<SettingsDialog {...props} />), props };
}

describe('SettingsDialog unsaved-changes gate', () => {
  test('active FTP mode is saved for connections and disabled with a proxy', async () => {
    const user = userEvent.setup({ delay: null });
    for (const proxyEnabled of [false, true]) {
      const h = renderDialog({ proxyEnabled });
      await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
      const active = screen.getByLabelText<HTMLInputElement>('settings.ftpActiveMode');
      expect(active.checked).toBe(false);
      if (proxyEnabled) {
        expect(active.disabled).toBe(true);
        expect(screen.getByText('settings.ftpActiveModeDisabledByProxy')).toBeTruthy();
      } else {
        await user.click(active);
        await user.click(screen.getByRole('button', { name: 'common.save' }));
        expect(h.props.onSave).toHaveBeenCalledWith({ ftpActiveMode: true });
      }
      h.unmount();
    }
  });
  test('previews and saves a palette independently of the theme', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog();
    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    await user.click(screen.getByRole('button', { name: 'settings.colorSchemeLabel' }));
    await user.click(screen.getByRole('option', { name: 'settings.colorSchemes.ocean' }));
    expect(props.onPreview).toHaveBeenLastCalledWith({ colorScheme: 'ocean' });
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith({ colorScheme: 'ocean' });
  });

  test('Cancel restores the palette before preview without closing', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog({ colorScheme: 'forest' });
    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    await user.click(screen.getByRole('button', { name: 'settings.colorSchemeLabel' }));
    await user.click(screen.getByRole('option', { name: 'settings.colorSchemes.graphite' }));
    await user.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(props.onPreview).toHaveBeenLastCalledWith({ colorScheme: 'forest' });
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'common.cancel' })).toBeNull();
  });

  test('awaits persistence, prevents duplicate saves and preserves the draft on failure', async () => {
    const user = userEvent.setup({ delay: null });
    let finish!: (_value: { ok: boolean; error?: string }) => void;
    const onSave = vi.fn(
      () =>
        new Promise<{ ok: boolean; error?: string }>((resolve) => {
          finish = resolve;
        }),
    );
    const { props } = renderDialog({ onSave });
    await toggleNotifyOnComplete(user);
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onClose).not.toHaveBeenCalled();
    expect(
      (screen.getByRole('button', { name: 'common.save' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(onSave).toHaveBeenCalledOnce();
    finish({ ok: false, error: 'Store is read-only' });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Store is read-only');
    expect(props.onClose).not.toHaveBeenCalled();
    expect(
      screen.getByRole<HTMLInputElement>('checkbox', { name: 'settings.notifyOnComplete' }).checked,
    ).toBe(true);
    // Retrying Save keeps the alert mounted until the save succeeds, avoiding layout jump.
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(screen.getByRole('alert')).toBe(alert);
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ notifyOnTransferComplete: true }),
    );
    finish({ ok: true });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'common.cancel' })).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
    expect(props.onClose).not.toHaveBeenCalled();
  });
  test('asks to unlock the vault and retries the same save', async () => {
    const user = userEvent.setup({ delay: null });
    const onSave = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'Vault is locked', errorCode: 'vaultLocked' })
      .mockResolvedValueOnce({ ok: true });
    const onVaultUnlockRequired = vi.fn();
    const { props } = renderDialog({ onSave, onVaultUnlockRequired });
    await toggleNotifyOnComplete(user);
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(onVaultUnlockRequired).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(props.onClose).not.toHaveBeenCalled();
    const [[retry]] = onVaultUnlockRequired.mock.calls as [[() => void]];
    retry();
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull());
    expect(props.onClose).not.toHaveBeenCalled();
    const [[firstPatch], [retriedPatch]] = onSave.mock.calls as [[unknown], [unknown]];
    expect(retriedPatch).toEqual(firstPatch);
  });
  test('a save refused by the locked vault asks to unlock it, whichever way it fails', async () => {
    const user = userEvent.setup({ delay: null });
    const onSave = vi
      .fn()
      .mockRejectedValueOnce(new CommandFailure('Vault is locked', 'vaultLocked'));
    const onVaultUnlockRequired = vi.fn();
    const { props } = renderDialog({ onSave, onVaultUnlockRequired });
    await toggleNotifyOnComplete(user);
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(onVaultUnlockRequired).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(props.onClose).not.toHaveBeenCalled();
  });
  let locks: ReturnType<typeof vaultLockEvents>;
  beforeEach(() => {
    locks = vaultLockEvents();
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        vault: {
          onLocked: locks.onLocked,
          onUnlocked: locks.onUnlocked,
          status: vi.fn(async () => ({
            configured: false,
            locked: true,
            systemUnlockAvailable: false,
            systemUnlockEnabled: false,
          })),
        },
        settings: {
          revealProxyPassword: vi.fn(),
          confirmSecurityChange: vi.fn(async () => ({ ok: true })),
          releaseSecurityChange: vi.fn(),
        },
      },
    });
  });

  test('closes immediately when nothing changed', () => {
    const { props } = renderDialog();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  test('selects and saves an explicit date/time format', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog();

    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    await user.click(screen.getByRole('button', { name: 'settings.dateFormatOnlyLabel' }));
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'settings.timeFormatLabel' }).disabled,
    ).toBe(true);
    await user.click(screen.getByRole('option', { name: 'DD/MM/YYYY' }));
    await user.click(screen.getByRole('button', { name: 'settings.timeFormatLabel' }));
    await user.click(screen.getByRole('option', { name: 'settings.timeFormat12Hour' }));
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ dateFormat: 'dd/MM/yyyy hh:mm a' }),
    );
  });

  test('keeps ISO 8601 available as a separate date/time format', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog();

    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    await user.click(screen.getByRole('button', { name: 'settings.dateFormatOnlyLabel' }));
    await user.click(screen.getByRole('option', { name: /settings\.dateFormatIso/ }));
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ dateFormat: 'iso' }));
  });

  test('keeps the language menu open when its list background is clicked', async () => {
    const user = userEvent.setup({ delay: null });
    renderDialog();

    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    await user.click(screen.getByRole('button', { name: 'settings.languageLabel' }));
    // Releasing a dragged scrollbar clicks the list itself, which the
    // surrounding <label> would otherwise forward to the menu's trigger.
    await user.click(screen.getByRole('listbox'));

    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  test('a language it does not know shows as English, the language the window falls back to', async () => {
    const user = userEvent.setup({ delay: null });
    renderDialog({ language: 'xx' });
    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));

    expect(screen.getByRole('button', { name: 'settings.languageLabel' }).textContent).toContain(
      'English',
    );
  });

  async function toggleNotifyOnComplete(user: UserEvent): Promise<void> {
    await user.click(screen.getByRole('button', { name: 'settings.categories.transfers' }));
    await user.click(screen.getByRole('checkbox', { name: 'settings.notifyOnComplete' }));
  }

  test('prompts to save when the close button is clicked after an edit', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog();

    await toggleNotifyOnComplete(user);
    await user.click(screen.getByRole('button', { name: 'common.close' }));
    expect(props.onClose).not.toHaveBeenCalled();

    const confirmDialog = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    await user.click(within(confirmDialog).getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ notifyOnTransferComplete: true }),
    );
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  test('prompts to save when the backdrop is clicked after an edit', async () => {
    const user = userEvent.setup({ delay: null });
    const { props, container } = renderDialog();

    await toggleNotifyOnComplete(user);
    fireEvent.mouseDown(container.querySelector('.modal-overlay')!);

    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeTruthy();
  });

  test('prompts to save when Escape is pressed after an edit', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog();

    await toggleNotifyOnComplete(user);
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeTruthy();

    // A second Escape dismisses only the prompt, leaving Settings open.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeNull();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'settings.title' })).toBeTruthy();
  });

  test('Cancel discards an edit without closing and swaps the footer back to Close', async () => {
    const user = userEvent.setup({ delay: null });
    const { container, props } = renderDialog();
    const footer = container.querySelector<HTMLElement>('.modal-settings .modal-footer')!;
    expect(screen.queryByRole('button', { name: 'common.cancel' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
    expect(within(footer).getByRole('button', { name: 'common.close' })).toBeTruthy();

    await toggleNotifyOnComplete(user);
    expect(within(footer).queryByRole('button', { name: 'common.close' })).toBeNull();
    const cancelBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'common.cancel' });
    const saveBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'common.save' });
    expect(cancelBtn.disabled).toBe(false);
    expect(saveBtn.disabled).toBe(false);

    await user.click(cancelBtn);

    expect(screen.queryByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeNull();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(
      screen.getByRole<HTMLInputElement>('checkbox', { name: 'settings.notifyOnComplete' }).checked,
    ).toBe(false);
    expect(props.onPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({ notifyOnTransferComplete: false }),
    );
    expect(screen.queryByRole('button', { name: 'common.cancel' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
    await user.click(within(footer).getByRole('button', { name: 'common.close' }));
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  test('Save keeps the dialog open and later Cancel reverts only edits since that save', async () => {
    const user = userEvent.setup({ delay: null });
    const { container, props } = renderDialog({ colorScheme: 'forest', theme: 'system' });
    const footer = container.querySelector<HTMLElement>('.modal-settings .modal-footer')!;

    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    await user.click(screen.getByRole('button', { name: 'settings.colorSchemeLabel' }));
    await user.click(screen.getByRole('option', { name: 'settings.colorSchemes.ocean' }));
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    expect(props.onSave).toHaveBeenCalledWith({ colorScheme: 'ocean' });
    expect(props.onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull());
    expect(screen.queryByRole('button', { name: 'common.cancel' })).toBeNull();
    expect(within(footer).getByRole('button', { name: 'common.close' })).toBeTruthy();

    await user.click(screen.getByRole('radio', { name: 'settings.themeDark' }));
    await user.click(screen.getByRole('button', { name: 'common.cancel' }));

    expect(props.onPreview).toHaveBeenLastCalledWith({ theme: 'system' });
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'common.cancel' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeNull();
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  test('"Don\'t Save" discards the edit, reverts the preview and closes', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog();

    await toggleNotifyOnComplete(user);
    await user.click(screen.getByRole('button', { name: 'common.close' }));

    const confirmDialog = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    await user.click(
      within(confirmDialog).getByRole('button', { name: 'settings.discardChanges' }),
    );
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(props.onPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({ notifyOnTransferComplete: false }),
    );
  });

  test('Cancel on the prompt keeps the dialog open', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog();

    await toggleNotifyOnComplete(user);
    await user.click(screen.getByRole('button', { name: 'common.close' }));

    const confirmDialog = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    await user.click(within(confirmDialog).getByRole('button', { name: 'common.cancel' }));

    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeNull();
    expect(
      screen.getByRole<HTMLInputElement>('checkbox', { name: 'settings.notifyOnComplete' }).checked,
    ).toBe(true);
  });

  test('editing the proxy password flags unsaved changes and is included in the save patch', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog({ proxyEnabled: true, proxyHost: '203.0.113.5' });

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    await user.type(screen.getByLabelText('settings.proxy.passwordLabel'), 'hunter2');

    await user.click(screen.getByRole('button', { name: 'common.close' }));
    const confirmDialog = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    await user.click(within(confirmDialog).getByRole('button', { name: 'common.save' }));

    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ proxyPassword: 'hunter2' }),
    );
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  test.each([false, true])(
    'extended logging can change from %s independently of protocol logging and manages its 24h TTL',
    async (enabled) => {
      const user = userEvent.setup({ delay: null });
      const before = Date.now();
      const { props } = renderDialog({
        extendedLogging: enabled,
        extendedLoggingUntil: enabled ? before + 10 * 60 * 60 * 1000 : null,
      });
      await user.click(screen.getByRole('button', { name: 'settings.categories.logging' }));
      const checkbox = screen.getByRole<HTMLInputElement>('checkbox', {
        name: 'settings.extendedLogging',
      });
      expect(checkbox.checked).toBe(enabled);
      expect(checkbox.disabled).toBe(false);
      if (enabled) {
        expect(screen.getByText(/settings\.extendedLoggingRemainingHours/)).toBeTruthy();
      }
      await user.click(checkbox);
      await user.click(screen.getByRole('button', { name: 'common.save' }));
      if (!enabled) {
        const after = Date.now();
        expect(props.onSave).toHaveBeenCalledOnce();
        const saved = (props.onSave as ReturnType<typeof vi.fn>).mock.calls[0]![0] as Record<
          string,
          unknown
        >;
        expect(saved.extendedLogging).toBe(true);
        expect(typeof saved.extendedLoggingUntil).toBe('number');
        const expectedMin = before + 24 * 60 * 60 * 1000;
        const expectedMax = after + 24 * 60 * 60 * 1000;
        expect(saved.extendedLoggingUntil as number).toBeGreaterThanOrEqual(expectedMin);
        expect(saved.extendedLoggingUntil as number).toBeLessThanOrEqual(expectedMax);
      } else {
        expect(props.onSave).toHaveBeenCalledWith({
          extendedLogging: false,
          extendedLoggingUntil: null,
        });
      }
    },
  );

  test('initialCategory="logging" opens the Logging tab directly and shows under-hour TTL hint', () => {
    renderDialog({
      initialCategory: 'logging',
      extendedLogging: true,
      extendedLoggingUntil: Date.now() + 20 * 60 * 1000,
    });
    expect(
      screen.getByRole<HTMLInputElement>('checkbox', { name: 'settings.extendedLogging' }).checked,
    ).toBe(true);
    expect(screen.getByText(/settings\.extendedLoggingRemainingUnderHour/)).toBeTruthy();
  });

  test('a chosen log folder is saved, reset to the default, and opened', async () => {
    const user = userEvent.setup({ delay: null });
    const openFolder = vi.fn(async () => ({ ok: true }));
    const selectDir = vi.fn(async () => 'D:/logs');
    Object.assign(window.api, { log: { openFolder }, fsLocal: { selectDir } });
    const { props } = renderDialog();

    await user.click(screen.getByRole('button', { name: 'settings.categories.logging' }));
    await user.click(screen.getByRole('button', { name: 'settings.chooseLogFolder' }));
    expect(
      screen.getByRole<HTMLInputElement>('textbox', { name: 'settings.logFolderLabel' }).value,
    ).toBe('D:/logs');
    // Open shows the folder in the field, saved or not.
    await user.click(screen.getByRole('button', { name: 'settings.openLogFolder' }));
    expect(openFolder).toHaveBeenLastCalledWith('D:/logs');

    await user.click(screen.getByRole('button', { name: 'common.close' }));
    const confirmDialog = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    await user.click(within(confirmDialog).getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ logFolder: 'D:/logs' }));
  });

  test('a reset log folder opens the default one before it is saved', async () => {
    const user = userEvent.setup({ delay: null });
    const openFolder = vi.fn(async () => ({ ok: true }));
    Object.assign(window.api, { log: { openFolder } });
    renderDialog({ logFolder: 'D:/logs' });

    await user.click(screen.getByRole('button', { name: 'settings.categories.logging' }));
    await user.click(screen.getByRole('button', { name: 'settings.resetLogFolder' }));
    await user.click(screen.getByRole('button', { name: 'settings.openLogFolder' }));
    expect(openFolder).toHaveBeenLastCalledWith('');
  });

  test('a proxy test error fades once a tested field changes', async () => {
    const user = userEvent.setup({ delay: null });
    const test = vi.fn(async () => ({ ok: false, error: 'Proxy refused the password' }));
    Object.assign(window.api, { proxy: { test } });
    renderDialog({ proxyEnabled: true, proxyHost: '203.0.113.5' });

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    await user.type(screen.getByLabelText('settings.proxy.testTargetLabel'), 'example.com');
    await user.type(screen.getAllByLabelText('settings.proxy.portLabel').at(-1)!, '80');
    await user.click(screen.getByRole('button', { name: 'settings.proxy.test' }));
    const error = await screen.findByRole('alert');
    expect(error.textContent).toBe('Proxy refused the password');
    expect(error.classList.contains('is-stale')).toBe(false);

    // The text stays for its fade-out; the class is what hides it.
    await user.type(screen.getByLabelText('settings.proxy.passwordLabel'), 'x');
    expect(error.classList.contains('is-stale')).toBe(true);
  });

  test('removing a saved proxy password flags unsaved changes and requests removal on save', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog({
      proxyEnabled: true,
      proxyHost: '203.0.113.5',
      proxyPasswordSet: true,
    });

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    await user.click(screen.getByRole('button', { name: 'settings.proxy.removeSavedPassword' }));

    await user.click(screen.getByRole('button', { name: 'common.close' }));
    const confirmDialog = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    await user.click(within(confirmDialog).getByRole('button', { name: 'common.save' }));

    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ removeProxyPassword: true }),
    );
  });

  test('clears a revealed saved proxy password on blur without persisting it', async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(window.api.settings.revealProxyPassword).mockResolvedValue('revealed-proxy-secret');
    const { props } = renderDialog({
      proxyEnabled: true,
      proxyHost: '203.0.113.5',
      proxyPasswordSet: true,
    });

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    const input = screen.getByLabelText<HTMLInputElement>('settings.proxy.passwordLabel');
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    expect(input.value).toBe('revealed-proxy-secret');

    window.dispatchEvent(new Event('blur'));
    await waitFor(() => expect(input.value).toBe(''));
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
    await user.click(screen.getByLabelText('settings.autoReconnectTabs'));
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith(
      expect.not.objectContaining({ proxyPassword: expect.anything() }),
    );
  });

  test('clears a revealed saved proxy password when the vault locks', async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(window.api.settings.revealProxyPassword).mockResolvedValue('revealed-proxy-secret');
    renderDialog({ proxyEnabled: true, proxyHost: '203.0.113.5', proxyPasswordSet: true });

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    const input = screen.getByLabelText<HTMLInputElement>('settings.proxy.passwordLabel');
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    expect(input.value).toBe('revealed-proxy-secret');

    act(() => locks.announce('windowHidden'));
    await waitFor(() => expect(input.value).toBe(''));
  });

  test('system protection says why it cannot be chosen while the vault is locked', async () => {
    const user = userEvent.setup({ delay: null });
    const status = { configured: true, locked: true };
    vi.mocked(window.api.vault.status).mockImplementation(async () => ({
      ...status,
      systemUnlockAvailable: false,
      systemUnlockEnabled: false,
    }));
    renderDialog();
    await user.click(screen.getByRole('button', { name: 'settings.categories.security' }));
    const option = await screen.findByRole<HTMLInputElement>('radio', {
      name: /settings\.security\.systemMode/,
    });
    await waitFor(() => expect(option.disabled).toBe(true));
    expect(option.closest('label')?.getAttribute('data-tooltip')).toBe(
      'settings.security.systemModeUnlockHint',
    );

    // Unlocked, it can be chosen and has nothing to explain.
    status.locked = false;
    act(() => locks.announce('user'));
    await waitFor(() => expect(option.disabled).toBe(false));
    expect(option.closest('label')?.hasAttribute('data-tooltip')).toBe(false);
  });

  test('a portable copy says where passwords stay until a master password is set', async () => {
    const user = userEvent.setup({ delay: null });
    const status = { configured: false, locked: true, portable: true };
    vi.mocked(window.api.vault.status).mockImplementation(async () => ({
      ...status,
      systemUnlockAvailable: false,
      systemUnlockEnabled: false,
    }));
    renderDialog();
    await user.click(screen.getByRole('button', { name: 'settings.categories.security' }));
    expect(await screen.findByText('settings.security.portableSystemModeHint')).toBeTruthy();

    // With a master password the passwords travel, and the line has nothing to say.
    status.configured = true;
    act(() => locks.announce('user'));
    await waitFor(() =>
      expect(screen.queryByText('settings.security.portableSystemModeHint')).toBeNull(),
    );
  });

  test('an installed copy shows no portable line', async () => {
    const user = userEvent.setup({ delay: null });
    renderDialog();
    await user.click(screen.getByRole('button', { name: 'settings.categories.security' }));
    await screen.findByRole('radio', { name: /settings\.security\.systemMode/ });
    expect(screen.queryByText('settings.security.portableSystemModeHint')).toBeNull();
  });

  test('a vault reset tells the owner that the saved secrets are gone', async () => {
    const user = userEvent.setup({ delay: null });
    Object.assign(window.api.vault, { reset: vi.fn(async () => ({ ok: true })) });
    vi.mocked(window.api.vault.status).mockResolvedValue({
      configured: true,
      locked: false,
      systemUnlockAvailable: false,
      systemUnlockEnabled: false,
    });
    const { props } = renderDialog();
    await user.click(screen.getByRole('button', { name: 'settings.categories.security' }));
    await user.click(await screen.findByRole('button', { name: 'settings.security.reset' }));
    await waitFor(() => expect(props.onVaultReset).toHaveBeenCalledOnce());
  });

  test('a damaged vault offers only to start over, through the reset', async () => {
    const user = userEvent.setup({ delay: null });
    const reset = vi.fn(async () => ({ ok: true }));
    Object.assign(window.api.vault, { reset });
    vi.mocked(window.api.vault.status).mockResolvedValue({
      configured: false,
      locked: true,
      systemUnlockAvailable: false,
      systemUnlockEnabled: false,
      damaged: true,
    });
    renderDialog();
    await user.click(screen.getByRole('button', { name: 'settings.categories.security' }));
    expect(await screen.findByText('settings.security.damaged')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.security.setup' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'settings.security.startOver' }));
    await waitFor(() => expect(reset).toHaveBeenCalledOnce());
  });

  test('Security walks from first setup through locking and changing the master password', async () => {
    const user = userEvent.setup({ delay: null });
    const status = {
      configured: false,
      locked: true,
      systemUnlockAvailable: false,
      systemUnlockEnabled: false,
    };
    vi.mocked(window.api.vault.status).mockImplementation(async () => ({ ...status }));
    Object.assign(window.api.vault, {
      setup: vi.fn(async () => {
        status.configured = true;
        status.locked = false;
        return { ok: true };
      }),
      lock: vi.fn(async () => {
        status.locked = true;
        return { ok: true };
      }),
      unlock: vi.fn(async () => {
        status.locked = false;
        return { ok: true };
      }),
      changePassword: vi.fn(async () => ({ ok: true })),
    });
    renderDialog();
    await user.click(screen.getByRole('button', { name: 'settings.categories.security' }));
    await user.click(
      await screen.findByRole('radio', { name: /settings.security.strongholdMode/ }),
    );
    expect(screen.getByText('settings.security.noRecovery')).toBeTruthy();
    await user.type(screen.getByLabelText('settings.security.masterPassword'), 'long-password-123');
    await user.type(screen.getByLabelText('settings.security.confirmPassword'), 'wrong');
    await user.click(screen.getByRole('button', { name: 'settings.security.setup' }));
    expect(window.api.vault.setup).not.toHaveBeenCalled();
    expect(screen.getByText('settings.security.passwordMismatch')).toBeTruthy();
    await user.clear(screen.getByLabelText('settings.security.confirmPassword'));
    await user.type(
      screen.getByLabelText('settings.security.confirmPassword'),
      'long-password-123',
    );
    await user.click(screen.getByRole('button', { name: 'settings.security.setup' }));
    await screen.findByRole('button', { name: 'settings.security.lockNow' });
    expect(window.api.vault.setup).toHaveBeenCalledWith('long-password-123');
    await user.click(screen.getByRole('button', { name: 'settings.security.lockNow' }));
    await user.type(
      await screen.findByLabelText('settings.security.masterPassword'),
      'long-password-123{Enter}',
    );
    await screen.findByRole('button', { name: 'settings.security.changePassword' });
    expect(window.api.vault.unlock).toHaveBeenCalledWith('long-password-123');
    await user.click(screen.getByRole('button', { name: 'settings.security.changePassword' }));
    await user.type(screen.getByLabelText('settings.security.oldPassword'), 'long-password-123');
    await user.type(screen.getByLabelText('settings.security.newPassword'), 'new-password-123');
    await user.type(screen.getByLabelText('settings.security.confirmPassword'), 'new-password-123');
    await user.click(screen.getByRole('button', { name: 'settings.security.change' }));
    await waitFor(() =>
      expect(window.api.vault.changePassword).toHaveBeenCalledWith(
        'long-password-123',
        'new-password-123',
      ),
    );
  });

  test('Interface saves a chosen language and text scale', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog();
    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    await user.click(screen.getByRole('button', { name: 'settings.languageLabel' }));
    await user.click(screen.getByRole('option', { name: 'Deutsch' }));
    fireEvent.change(screen.getByRole('slider', { name: 'settings.interfaceScaleLabel' }), {
      target: { value: '4' },
    });
    fireEvent.change(screen.getByRole('slider', { name: 'settings.fileListScaleLabel' }), {
      target: { value: '5' },
    });
    fireEvent.change(screen.getByRole('slider', { name: 'settings.terminalFontSizeLabel' }), {
      target: { value: '7' },
    });
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith({
      language: 'de',
      interfaceScale: 120,
      fileListScale: 130,
      terminalFontSize: 16,
    });
  });

  test('Transfers saves speed, concurrency and conflict handling and Updates checks on request', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog();
    await user.click(screen.getByRole('button', { name: 'settings.categories.transfers' }));
    for (const [name, value] of [
      ['settings.speedLimitLabel', '1024'],
      ['settings.concurrencyLabel', '2'],
    ]) {
      const input = screen.getByRole('spinbutton', { name: name! });
      await user.clear(input);
      await user.type(input, value!);
    }
    await user.click(screen.getByRole('radio', { name: 'settings.overwriteOverwrite' }));
    expect(screen.getByRole('radio', { name: 'settings.overwriteAlways' })).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: 'settings.overwriteIfNewer' }));
    expect(screen.getByText('settings.overwriteHintIfNewer')).toBeTruthy();
    await user.click(
      screen.getByRole('radio', { name: 'settings.overwriteIfNewerOrDifferentSize' }),
    );
    expect(screen.getByText('settings.overwriteHintIfNewerOrDifferentSize')).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: 'settings.overwriteSkip' }));
    expect(screen.queryByRole('radio', { name: 'settings.overwriteAlways' })).toBeNull();
    const preserveTimestamps = screen.getByRole<HTMLInputElement>('checkbox', {
      name: 'settings.preserveTimestamps',
    });
    expect(preserveTimestamps.checked).toBe(true);
    await user.click(preserveTimestamps);
    await user.click(screen.getByRole('button', { name: 'settings.categories.updates' }));
    await user.click(screen.getByRole('button', { name: 'settings.checkNow' }));
    expect(props.checkForUpdates).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('checkbox', { name: 'settings.autoCheckUpdates' }));
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith({
      transferSpeedLimitKBps: 1024,
      concurrency: 2,
      overwriteAction: 'skip',
      preserveTimestamps: false,
      autoCheckUpdates: false,
    });
  });

  test('saves only what the dialog changed, so a setting changed elsewhere is kept', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog({ transferSpeedLimitKBps: 512 });

    await toggleNotifyOnComplete(user);
    expect(props.onPreview).toHaveBeenLastCalledWith({ notifyOnTransferComplete: true });
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    expect(props.onSave).toHaveBeenCalledWith({ notifyOnTransferComplete: true });
  });

  test('a concurrency above ten is offered and saved as typed', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog({ concurrency: 3 });

    await user.click(screen.getByRole('button', { name: 'settings.categories.transfers' }));
    const input = screen.getByRole<HTMLInputElement>('spinbutton', {
      name: /settings\.concurrencyLabel/,
    });
    expect(input.max).toBe(String(MAX_TRANSFER_CONCURRENCY));
    await user.clear(input);
    await user.type(input, '64');
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    expect(props.onSave).toHaveBeenCalledWith({ concurrency: 64 });
  });

  test('a speed limit above the schema maximum blocks save inline instead of silently clamping', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog();

    await user.click(screen.getByRole('button', { name: 'settings.categories.transfers' }));
    const input = screen.getByRole<HTMLInputElement>('spinbutton', {
      name: /settings\.speedLimitLabel/,
    });
    expect(input.max).toBe(String(MAX_TRANSFER_SPEED_LIMIT_KBPS));
    await user.type(input, '9999999999');
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    expect(props.onSave).not.toHaveBeenCalled();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole('alert').textContent).toBe('settings.validation.rangeWithZero');

    await user.clear(input);
    await user.type(input, '512');
    expect(input.getAttribute('aria-invalid')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith({ transferSpeedLimitKBps: 512 });
  });

  test('an edit put back is previewed once more and hides Save and Cancel again', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog();

    await toggleNotifyOnComplete(user);
    await user.click(screen.getByRole('checkbox', { name: 'settings.notifyOnComplete' }));
    expect(props.onPreview).toHaveBeenLastCalledWith({ notifyOnTransferComplete: false });
    expect(screen.queryByRole('button', { name: 'common.cancel' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    await user.click(screen.getByLabelText('settings.ftpActiveMode'));
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith({ ftpActiveMode: true });
  });

  test('a change to one proxy setting saves the proxy settings together', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog({ proxyEnabled: true, proxyHost: '203.0.113.5' });

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    await user.type(screen.getByLabelText('settings.proxy.usernameLabel'), 'relay');
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    expect(props.onSave).toHaveBeenCalledWith({
      proxyEnabled: true,
      proxyType: 'socks5',
      proxyHost: '203.0.113.5',
      proxyPort: 1080,
      proxyUsername: 'relay',
    });
  });

  test('a text selection dragged out of a proxy port field keeps the focus there', async () => {
    const user = userEvent.setup({ delay: null });
    renderDialog({ proxyEnabled: true, proxyHost: '203.0.113.5' });

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    for (const port of screen.getAllByLabelText('settings.proxy.portLabel')) {
      await user.click(port);
      // A drag that ends outside the input fires its click on the shared row.
      fireEvent.click(port.parentElement!);
      expect(document.activeElement).toBe(port);
    }
  });

  test('exports diagnostics from the Logging settings category', async () => {
    const user = userEvent.setup({ delay: null });
    const onExportDiagnostics = vi.fn(async () => ({ ok: true }));
    renderDialog({ onExportDiagnostics });

    await user.click(screen.getByRole('button', { name: 'settings.categories.logging' }));
    await user.click(screen.getByRole('button', { name: 'settings.exportDiagnostics' }));

    expect(onExportDiagnostics).toHaveBeenCalledOnce();
  });

  test('confirms turning the security confirmations off at the switch, not at save', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog();

    await user.click(screen.getByRole('button', { name: 'settings.categories.security' }));
    await user.click(screen.getByRole('checkbox', { name: 'settings.security.showConfirmations' }));

    expect(window.api.settings.confirmSecurityChange).toHaveBeenCalledWith({
      showSecurityConfirmations: false,
    });
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ showSecurityConfirmations: false }),
    );
  });

  test('re-enabling one protected switch releases only that switch confirmation', async () => {
    const user = userEvent.setup({ delay: null });
    renderDialog();

    await user.click(screen.getByRole('button', { name: 'settings.categories.security' }));
    const confirmationsToggle = screen.getByRole('checkbox', {
      name: 'settings.security.showConfirmations',
    });
    const hostKeyToggle = screen.getByRole('checkbox', {
      name: 'settings.security.strictHostKey',
    });
    await user.click(confirmationsToggle);
    await user.click(hostKeyToggle);
    await user.click(confirmationsToggle);

    expect(window.api.settings.releaseSecurityChange).toHaveBeenCalledWith(
      'showSecurityConfirmations',
    );
  });

  test('a declined confirmation leaves the switch on and says nothing', async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(window.api.settings.confirmSecurityChange).mockResolvedValue({
      ok: false,
      error: 'Operation was cancelled',
      errorCode: 'cancelled',
    });
    const { props } = renderDialog();

    await user.click(screen.getByRole('button', { name: 'settings.categories.security' }));
    const toggle = screen.getByRole<HTMLInputElement>('checkbox', {
      name: 'settings.security.showConfirmations',
    });
    await user.click(toggle);

    await waitFor(() => expect(toggle.checked).toBe(true));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
    expect(props.onSave).not.toHaveBeenCalled();
  });

  test('a save cancelled in the confirmation window reports nothing and keeps the dialog', async () => {
    const user = userEvent.setup({ delay: null });
    const onSave = vi.fn(async () => ({
      ok: false,
      error: 'Operation was cancelled',
      errorCode: 'cancelled' as const,
    }));
    const { props } = renderDialog({ onSave });

    await toggleNotifyOnComplete(user);
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  test('Interface settings show the menu bar icon toggle on macOS instead of tray toggles', async () => {
    const user = userEvent.setup({ delay: null });
    const uaSpy = vi
      .spyOn(navigator, 'userAgent', 'get')
      .mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
    try {
      const { props } = renderDialog({ showMenuBarIcon: true });
      await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
      expect(screen.queryByLabelText('settings.minimizeToTray')).toBeNull();
      expect(screen.queryByLabelText('settings.closeToTray')).toBeNull();
      const toggle = screen.getByLabelText<HTMLInputElement>('settings.showMenuBarIcon');
      expect(toggle.checked).toBe(true);
      await user.click(toggle);
      await user.click(screen.getByRole('button', { name: 'common.save' }));
      expect(props.onSave).toHaveBeenCalledWith({ showMenuBarIcon: false });
    } finally {
      uaSpy.mockRestore();
    }
  });

  test('hides the Updates category in store-managed builds', () => {
    const standard = renderDialog({ updateStatus: null });
    expect(screen.getByRole('button', { name: 'settings.categories.updates' })).toBeTruthy();
    standard.unmount();

    renderDialog({ updateStatus: { state: 'store-managed' } });
    expect(screen.queryByRole('button', { name: 'settings.categories.updates' })).toBeNull();
  });

  test('closing with proxy enabled and an empty host validates inline when Save is clicked in UnsavedChangesDialog', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog({ proxyEnabled: false, proxyHost: '' });
    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    await user.click(screen.getByRole('checkbox', { name: 'settings.proxy.enable' }));
    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));

    await user.click(screen.getByRole('button', { name: 'common.close' }));
    const confirmDialog = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    const saveButtons = screen.getAllByRole<HTMLButtonElement>('button', { name: 'common.save' });
    expect(saveButtons.length).toBeGreaterThanOrEqual(2);
    expect(saveButtons.every((button) => !button.disabled)).toBe(true);

    await user.click(within(confirmDialog).getByRole('button', { name: 'common.save' }));
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    const hostInput = screen.getByLabelText<HTMLInputElement>('settings.proxy.hostLabel');
    expect(hostInput.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(hostInput);
    expect(screen.getByRole('alert').textContent).toBe('settings.proxy.hostRequired');
  });

  test('stacks dialog save errors outside the category panel and lets users page or dismiss them', async () => {
    const user = userEvent.setup({ delay: null });
    const onSave = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'First store failure' })
      .mockResolvedValueOnce({ ok: false, error: 'Second store failure' });
    const { container } = renderDialog({ onSave });

    await toggleNotifyOnComplete(user);
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('First store failure');
    expect(alert.closest('.settings-panel')).toBeNull();
    expect(alert.closest('.modal-body')).toBe(container.querySelector('.modal-body'));

    // Switching categories keeps the dialog-level strip outside the tab panel.
    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    expect(screen.getByRole('alert')).toBe(alert);
    expect(alert.closest('.settings-panel')).toBeNull();

    // A second save failure stacks on top with pager controls and individual dismissal.
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(alert.textContent).toContain('Second store failure'));
    expect(alert.textContent).toContain('1/2');

    await user.click(within(alert).getByRole('button', { name: 'common.next' }));
    expect(alert.textContent).toContain('First store failure');
    expect(alert.textContent).toContain('2/2');

    await user.click(within(alert).getByRole('button', { name: 'common.close' }));
    expect(alert.textContent).toContain('Second store failure');
    expect(within(alert).queryByRole('button', { name: 'common.next' })).toBeNull();

    await user.click(within(alert).getByRole('button', { name: 'common.close' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
  test('empty proxy port saves as default 1080 while port 0 blocks save inline', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog({
      proxyEnabled: true,
      proxyHost: '203.0.113.5',
      proxyPort: 8080,
    });

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    const portInput = screen.getAllByLabelText<HTMLInputElement>('settings.proxy.portLabel')[0]!;

    await user.clear(portInput);
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenLastCalledWith(expect.objectContaining({ proxyPort: 1080 }));
    await waitFor(() => expect(portInput.value).toBe('1080'));

    await user.clear(portInput);
    await user.type(portInput, '3128');
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenLastCalledWith(expect.objectContaining({ proxyPort: 3128 }));

    vi.mocked(props.onSave).mockClear();
    await user.clear(portInput);
    await user.type(portInput, '0');
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).not.toHaveBeenCalled();
    expect(portInput.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(portInput);
    expect(screen.getByRole('alert').textContent).toBe('siteManagerDialog.validation.invalidPort');
  });

  test('connection timeout stepper steps between 0 and 5 without landing on 1–4', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog({ connectTimeout: 0 });

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    const timeoutInput = screen.getByRole<HTMLInputElement>('spinbutton', {
      name: 'settings.connectTimeoutLabel',
    });
    const stepper = timeoutInput.closest('.number-stepper') as HTMLElement;
    const increase = within(stepper).getByRole('button', { name: 'common.increase' });
    const decrease = within(stepper).getByRole('button', { name: 'common.decrease' });

    await user.click(increase);
    expect(timeoutInput.value).toBe('5');
    await user.click(increase);
    expect(timeoutInput.value).toBe('6');
    await user.click(decrease);
    expect(timeoutInput.value).toBe('5');
    await user.click(decrease);
    expect(timeoutInput.value).toBe('0');

    fireEvent.keyDown(timeoutInput, { key: 'ArrowUp' });
    expect(timeoutInput.value).toBe('5');
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenLastCalledWith({ connectTimeout: 5000 });

    fireEvent.keyDown(timeoutInput, { key: 'ArrowDown' });
    expect(timeoutInput.value).toBe('0');
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenLastCalledWith({ connectTimeout: 0 });
  });

  test('typing a timeout of 1–4 blocks save inline instead of silently clamping to 5', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog({ connectTimeout: 0 });

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    const timeoutInput = screen.getByRole<HTMLInputElement>('spinbutton', {
      name: 'settings.connectTimeoutLabel',
    });
    await user.type(timeoutInput, '3');

    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    expect(props.onSave).not.toHaveBeenCalled();
    const focusedInput = screen.getByRole<HTMLInputElement>('spinbutton', {
      name: 'settings.connectTimeoutLabel',
    });
    expect(focusedInput.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(focusedInput);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe('settings.validation.rangeWithZero');
    expect(alert.closest('.settings-panel')).not.toBeNull();

    // Closing and confirming Save in UnsavedChangesDialog also keeps Settings open.
    fireEvent.keyDown(document, { key: 'Escape' });
    const confirmDialog = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    await user.click(within(confirmDialog).getByRole('button', { name: 'common.save' }));
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();

    await user.clear(focusedInput);
    await user.type(focusedInput, '5');
    expect(focusedInput.getAttribute('aria-invalid')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith({ connectTimeout: 5000 });
  });

  test('invalid or duplicate Open With associations block save inline instead of disappearing', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderDialog({ openWithAssociations: {} });

    await user.click(screen.getByRole('button', { name: 'settings.categories.transfers' }));
    await user.click(screen.getByRole('button', { name: 'settings.openWithAssociations.add' }));
    await user.type(
      screen.getByRole('textbox', { name: 'settings.openWithAssociations.extension' }),
      'bad/ext',
    );

    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    expect(props.onSave).not.toHaveBeenCalled();
    const extInput = screen.getByRole<HTMLInputElement>('textbox', {
      name: 'settings.openWithAssociations.extension',
    });
    const appInput = screen.getByRole<HTMLInputElement>('textbox', {
      name: 'settings.openWithAssociations.application',
    });
    expect(extInput.value).toBe('bad/ext');
    expect(extInput.getAttribute('aria-invalid')).toBe('true');
    expect(appInput.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(extInput);
    const alerts = screen.getAllByRole('alert');
    expect(alerts.map((node) => node.textContent)).toEqual([
      'settings.openWithAssociations.incomplete',
      'settings.openWithAssociations.invalidExtension',
    ]);
    expect(alerts.every((node) => node.closest('.settings-panel') !== null)).toBe(true);

    // Fix row 0 and add a duplicate row 1 to verify duplicate detection.
    await user.clear(extInput);
    await user.type(extInput, '.MD');
    await user.type(appInput, 'code.exe');
    await user.click(screen.getByRole('button', { name: 'settings.openWithAssociations.add' }));
    const extInputs = screen.getAllByRole<HTMLInputElement>('textbox', {
      name: 'settings.openWithAssociations.extension',
    });
    const appInputs = screen.getAllByRole<HTMLInputElement>('textbox', {
      name: 'settings.openWithAssociations.application',
    });
    await user.type(extInputs[1]!, 'md');
    await user.type(appInputs[1]!, 'notepad.exe');
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    expect(props.onSave).not.toHaveBeenCalled();
    expect(extInputs[1]!.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toBe(
      'settings.openWithAssociations.duplicateExtension',
    );

    // Remove the duplicate row and leave an untouched blank row; Save should succeed.
    const removeButtons = screen.getAllByRole('button', {
      name: 'settings.openWithAssociations.remove',
    });
    await user.click(removeButtons[1]!);
    await user.click(screen.getByRole('button', { name: 'settings.openWithAssociations.add' }));
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    expect(props.onSave).toHaveBeenCalledWith({
      openWithAssociations: { md: 'code.exe' },
    });
  });
  test('preserves a typed proxy password across category switches, clears a revealed one on switch, and clears secrets on vault lock', async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(window.api.settings.revealProxyPassword).mockResolvedValue('revealed-proxy-secret');
    const { props } = renderDialog({
      proxyEnabled: true,
      proxyHost: '203.0.113.5',
      proxyPasswordSet: true,
    });

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    const revealedInput = screen.getByLabelText<HTMLInputElement>('settings.proxy.passwordLabel');
    expect(revealedInput.value).toBe('revealed-proxy-secret');
    expect(revealedInput.type).toBe('text');

    // Window blur clears the revealed secret and restores password masking.
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    await waitFor(() => {
      expect(revealedInput.value).toBe('');
      expect(revealedInput.type).toBe('password');
    });

    // Reveal again, then switch away from Connection: the detached node is scrubbed and value resets.
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    expect(revealedInput.value).toBe('revealed-proxy-secret');
    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    expect(revealedInput.value).toBe('');
    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    const inputAfterReveal = screen.getByLabelText<HTMLInputElement>(
      'settings.proxy.passwordLabel',
    );
    expect(inputAfterReveal.value).toBe('');
    expect(inputAfterReveal.type).toBe('password');

    // A typed password survives switching tabs and can be saved from another tab.
    await user.type(inputAfterReveal, 'new-proxy-pass');
    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    expect(screen.getByLabelText<HTMLInputElement>('settings.proxy.passwordLabel').value).toBe(
      'new-proxy-pass',
    );

    // Locking the vault wipes typed passwords, masks the input, and resets the dirty flag.
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    expect(screen.getByLabelText<HTMLInputElement>('settings.proxy.passwordLabel').type).toBe(
      'text',
    );
    act(() => locks.announce('user'));
    await waitFor(() => {
      const lockedInput = screen.getByLabelText<HTMLInputElement>('settings.proxy.passwordLabel');
      expect(lockedInput.value).toBe('');
      expect(lockedInput.type).toBe('password');
    });
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();

    // Typing again and saving from another tab sends the typed password, and a second edit saves cleanly.
    await user.type(
      screen.getByLabelText<HTMLInputElement>('settings.proxy.passwordLabel'),
      'saved-from-other-tab',
    );
    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith({ proxyPassword: 'saved-from-other-tab' });

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    const secondInput = screen.getByLabelText<HTMLInputElement>('settings.proxy.passwordLabel');
    expect(secondInput.value).toBe('');
    await user.type(secondInput, 'second-proxy-pass');
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenLastCalledWith({ proxyPassword: 'second-proxy-pass' });
  });

  test('clears revealed proxy password on fold, drops in-flight reveal on tab switch, and resets dirty state when cleared', async () => {
    const user = userEvent.setup({ delay: null });
    let resolvePendingReveal!: (_value: string) => void;
    const pendingReveal = new Promise<string>((resolve) => {
      resolvePendingReveal = resolve;
    });
    vi.mocked(window.api.settings.revealProxyPassword)
      .mockResolvedValueOnce('revealed-before-fold')
      .mockReturnValueOnce(pendingReveal)
      .mockResolvedValueOnce('revealed-then-edited');
    const { props } = renderDialog({
      proxyEnabled: true,
      proxyHost: '203.0.113.5',
      proxyPasswordSet: true,
    });

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));

    // Folding proxy off clears a revealed secret immediately without waiting for animationend.
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    const input = screen.getByLabelText<HTMLInputElement>('settings.proxy.passwordLabel');
    expect(input.value).toBe('revealed-before-fold');
    expect(input.type).toBe('text');

    const proxyToggle = screen.getByLabelText<HTMLInputElement>('settings.proxy.enable');
    await user.click(proxyToggle);
    await waitFor(() => {
      expect(input.value).toBe('');
      expect(input.type).toBe('password');
    });

    // Turn proxy back on; start reveal and switch categories before it resolves.
    await user.click(proxyToggle);
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    await act(async () => {
      resolvePendingReveal('late-secret-after-switch');
      await pendingReveal;
    });
    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    const inputAfterLateReveal = screen.getByLabelText<HTMLInputElement>(
      'settings.proxy.passwordLabel',
    );
    expect(inputAfterLateReveal.value).toBe('');
    expect(inputAfterLateReveal.type).toBe('password');

    // Revealing and editing turns the secret into a draft that survives blur and category switches.
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    expect(inputAfterLateReveal.value).toBe('revealed-then-edited');
    await user.type(inputAfterLateReveal, '!');
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(inputAfterLateReveal.value).toBe('revealed-then-edited!');
    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    const editedInput = screen.getByLabelText<HTMLInputElement>('settings.proxy.passwordLabel');
    expect(editedInput.value).toBe('revealed-then-edited!');

    // Clearing the typed draft back to empty returns the dialog to clean without sending { proxyPassword: '' }.
    expect(screen.getByRole('button', { name: 'common.save' })).toBeTruthy();
    await user.clear(editedInput);
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();

    // Removing the saved password then typing a replacement preserves the replacement across tabs.
    await user.click(screen.getByRole('button', { name: 'settings.proxy.removeSavedPassword' }));
    const inputAfterRemove = screen.getByLabelText<HTMLInputElement>(
      'settings.proxy.passwordLabel',
    );
    expect(inputAfterRemove.value).toBe('');
    await user.type(inputAfterRemove, 'replacement-secret');
    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    expect(screen.getByLabelText<HTMLInputElement>('settings.proxy.passwordLabel').value).toBe(
      'replacement-secret',
    );
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith({ proxyPassword: 'replacement-secret' });
  });

  test('disables lockVault and changePassword while a vault action is busy', async () => {
    const user = userEvent.setup({ delay: null });
    let resolveLock!: (_value: { ok: true }) => void;
    vi.mocked(window.api.vault.status).mockResolvedValue({
      configured: true,
      locked: false,
      systemUnlockAvailable: false,
      systemUnlockEnabled: false,
    });
    const lockMock = vi.fn(
      () =>
        new Promise<{ ok: true }>((resolve) => {
          resolveLock = resolve;
        }),
    );
    window.api.vault.lock = lockMock;

    renderDialog();
    await user.click(screen.getByRole('button', { name: 'settings.categories.security' }));
    const lockButton = await screen.findByRole<HTMLButtonElement>('button', {
      name: 'settings.security.lockNow',
    });
    const changeButton = screen.getByRole<HTMLButtonElement>('button', {
      name: 'settings.security.changePassword',
    });
    expect(lockButton.disabled).toBe(false);
    expect(changeButton.disabled).toBe(false);

    await user.click(lockButton);
    expect(lockButton.disabled).toBe(true);
    expect(changeButton.disabled).toBe(true);
    await user.click(lockButton);
    expect(lockMock).toHaveBeenCalledTimes(1);

    vi.mocked(window.api.vault.status).mockResolvedValue({
      configured: true,
      locked: true,
      systemUnlockAvailable: false,
      systemUnlockEnabled: false,
    });
    await act(async () => {
      resolveLock({ ok: true });
    });
    await screen.findByRole('button', { name: 'settings.security.unlock' });
  });

  test('proxy test button stays enabled and validates empty host/target/port inline', async () => {
    const user = userEvent.setup({ delay: null });
    const proxyTestMock = vi.fn(async () => ({ ok: true }));
    window.api.proxy = { ...window.api.proxy, test: proxyTestMock };
    renderDialog({ proxyEnabled: true, proxyHost: '', proxyPort: 1080 });

    await user.click(screen.getByRole('button', { name: 'settings.categories.connection' }));
    const testButton = screen.getByRole<HTMLButtonElement>('button', {
      name: 'settings.proxy.test',
    });
    expect(testButton.disabled).toBe(false);

    await user.click(testButton);
    expect(proxyTestMock).not.toHaveBeenCalled();
    const hostInput = screen.getByLabelText<HTMLInputElement>('settings.proxy.hostLabel');
    expect(hostInput.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(hostInput);
    expect(screen.getAllByRole('alert').map((node) => node.textContent)).toContain(
      'settings.proxy.hostRequired',
    );

    await user.type(hostInput, '127.0.0.1');
    await user.click(testButton);
    expect(proxyTestMock).not.toHaveBeenCalled();
    const testHostInput = screen.getByLabelText<HTMLInputElement>('settings.proxy.testTargetLabel');
    expect(testHostInput.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(testHostInput);
    expect(screen.getAllByRole('alert').map((node) => node.textContent)).toEqual([
      'siteManagerDialog.validation.addressRequired',
      'siteManagerDialog.validation.invalidPort',
    ]);

    const [proxyPortInput, testPortInput] = screen.getAllByLabelText<HTMLInputElement>(
      'settings.proxy.portLabel',
    );
    await user.clear(proxyPortInput!);
    await user.type(testHostInput, 'example.com');
    await user.type(testPortInput!, '22');
    await user.click(testButton);
    expect(proxyTestMock).toHaveBeenCalledWith(
      expect.objectContaining({ proxyHost: '127.0.0.1', proxyPort: 1080, targetPort: 22 }),
    );
  });

  test('failed diagnostics export announces an inline alert in Logging settings', async () => {
    const user = userEvent.setup({ delay: null });
    const onExportDiagnostics = vi.fn(async () => ({ ok: false }));
    renderDialog({ onExportDiagnostics });

    await user.click(screen.getByRole('button', { name: 'settings.categories.logging' }));
    await user.click(screen.getByRole('button', { name: 'settings.exportDiagnostics' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('settings.exportDiagnosticsFailed');
  });

  test('security settings uses caution styling, secondary inline buttons, and inline auto-lock validation', async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(window.api.vault.status).mockResolvedValue({
      configured: false,
      locked: false,
      systemUnlockAvailable: false,
      systemUnlockEnabled: false,
    });
    const first = renderDialog();
    await user.click(screen.getByRole('button', { name: 'settings.categories.security' }));
    await user.click(
      await screen.findByRole('radio', { name: /settings\.security\.strongholdMode/ }),
    );
    const caution = screen.getByText('settings.security.noRecovery');
    expect(caution.className).toContain('settings-caution');
    const setupButton = screen.getByRole('button', { name: 'settings.security.setup' });
    expect(setupButton.className).not.toContain('btn-primary');
    first.unmount();

    vi.mocked(window.api.vault.status).mockResolvedValue({
      configured: true,
      locked: false,
      systemUnlockAvailable: false,
      systemUnlockEnabled: false,
    });
    const { props } = renderDialog({ vaultAutoLockMinutes: 0 });
    await user.click(screen.getByRole('button', { name: 'settings.categories.security' }));
    await user.click(
      await screen.findByRole('button', { name: 'settings.security.changePassword' }),
    );
    const changeSubmit = screen.getByRole('button', { name: 'settings.security.change' });
    expect(changeSubmit.className).not.toContain('btn-primary');

    const autoLockInput = screen.getByRole<HTMLInputElement>('spinbutton', {
      name: 'settings.security.autoLock',
    });
    await user.clear(autoLockInput);
    await user.type(autoLockInput, '2000');
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    expect(props.onSave).not.toHaveBeenCalled();
    expect(autoLockInput.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(autoLockInput);
    expect(screen.getByRole('alert').textContent).toBe('settings.validation.rangeWithZero');
  });

  test('locked vault unlock in Security settings reports blank password with aria-invalid and alert', async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(window.api.vault.status).mockResolvedValue({
      configured: true,
      locked: true,
      systemUnlockAvailable: false,
      systemUnlockEnabled: false,
    });
    renderDialog();
    await user.click(screen.getByRole('button', { name: 'settings.categories.security' }));
    const unlockBtn = await screen.findByRole('button', { name: 'settings.security.unlock' });
    await user.click(unlockBtn);

    const passwordInput = screen.getByLabelText<HTMLInputElement>(
      'settings.security.masterPassword',
    );
    expect(passwordInput.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(passwordInput);
    expect(screen.getByRole('alert').textContent).toBe('settings.security.enterMasterPassword');
  });

  test('overall progress toggle and metric chips preview live, save changes, and revert on Cancel', async () => {
    const user = userEvent.setup({ delay: null });
    const { container, props, unmount } = renderDialog({
      showTransferOverallProgress: true,
      transferOverallProgressDetails: [],
    });
    await user.click(screen.getByRole('button', { name: 'settings.categories.transfers' }));

    const speedChip = screen.getByRole('button', {
      name: 'settings.transferOverallProgressDetailSpeed',
    });
    const countChip = screen.getByRole('button', {
      name: 'settings.transferOverallProgressDetailCount',
    });
    expect(speedChip.getAttribute('aria-pressed')).toBe('false');
    expect(
      container.querySelectorAll('.settings-overall-preview .transfer-overall-stat'),
    ).toHaveLength(0);

    // Toggling speed then count keeps canonical order ['count', 'speed'] and updates the preview.
    await user.click(speedChip);
    await user.click(countChip);
    expect(speedChip.getAttribute('aria-pressed')).toBe('true');
    expect(countChip.getAttribute('aria-pressed')).toBe('true');
    expect(props.onPreview).toHaveBeenLastCalledWith({
      transferOverallProgressDetails: ['count', 'speed'],
    });
    expect(
      container.querySelectorAll('.settings-overall-preview .transfer-overall-stat'),
    ).toHaveLength(2);

    await user.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(props.onPreview).toHaveBeenLastCalledWith({ transferOverallProgressDetails: [] });
    expect(props.onSave).not.toHaveBeenCalled();

    const showToggle = screen.getByLabelText<HTMLInputElement>(
      'settings.transferOverallProgressShow',
    );
    await user.click(showToggle);
    expect(container.querySelector('.settings-overall-preview')).toBeNull();
    expect(props.onPreview).toHaveBeenLastCalledWith({ showTransferOverallProgress: false });
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith({ showTransferOverallProgress: false });
    unmount();
  });

  test('compact transfer rows toggle previews live, reverts on Cancel, and saves', async () => {
    const user = userEvent.setup({ delay: null });
    const { props, unmount } = renderDialog({ compactTransferRows: false });
    await user.click(screen.getByRole('button', { name: 'settings.categories.transfers' }));

    const compactToggle = screen.getByLabelText<HTMLInputElement>(
      'settings.compactTransferRowsShow',
    );
    expect(compactToggle.checked).toBe(false);

    await user.click(compactToggle);
    expect(compactToggle.checked).toBe(true);
    expect(props.onPreview).toHaveBeenLastCalledWith({ compactTransferRows: true });

    await user.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(props.onPreview).toHaveBeenLastCalledWith({ compactTransferRows: false });
    expect(props.onSave).not.toHaveBeenCalled();

    await user.click(compactToggle);
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith({ compactTransferRows: true });
    unmount();
  });

  test('switches edited server files policy in Transfers and saves only openWithUploadAction', async () => {
    const user = userEvent.setup({ delay: null });
    const { props, unmount } = renderDialog();

    await user.click(screen.getByRole('button', { name: 'settings.categories.transfers' }));
    const group = screen.getByRole('radiogroup', { name: 'settings.openWithUploadActionLabel' });
    const askBtn = within(group).getByRole('radio', { name: 'settings.overwriteAsk' });
    const uploadBtn = within(group).getByRole('radio', { name: 'settings.openWithUploadUpload' });
    expect(askBtn.getAttribute('aria-checked')).toBe('true');
    expect(uploadBtn.getAttribute('aria-checked')).toBe('false');

    await user.click(uploadBtn);
    expect(uploadBtn.getAttribute('aria-checked')).toBe('true');
    expect(props.onPreview).toHaveBeenLastCalledWith({ openWithUploadAction: 'upload' });

    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith({ openWithUploadAction: 'upload' });
    unmount();
  });

  test('toggles Folders always on top in Interface settings with live preview, cancel revert, and save', async () => {
    const user = userEvent.setup({ delay: null });
    const { props, unmount } = renderDialog();

    await user.click(screen.getByRole('button', { name: 'settings.categories.interface' }));
    const toggle = screen.getByLabelText<HTMLInputElement>('settings.foldersFirst');
    expect(toggle.checked).toBe(true);

    await user.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(props.onPreview).toHaveBeenLastCalledWith({ foldersFirst: false });

    await user.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(toggle.checked).toBe(true);
    expect(props.onPreview).toHaveBeenLastCalledWith({ foldersFirst: true });
    expect(props.onSave).not.toHaveBeenCalled();

    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith({ foldersFirst: false });
    unmount();
  });
});
