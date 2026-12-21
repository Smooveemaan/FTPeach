import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import AboutDialog from '../../../src/components/AboutDialog.tsx';
import ConfirmDialog from '../../../src/components/ConfirmDialog.tsx';
import PromptDialog from '../../../src/components/PromptDialog.tsx';
import VaultUnlockDialog from '../../../src/components/VaultUnlockDialog.tsx';
import { setAsyncFailureSink } from '../../../src/shared/asyncFailure.ts';
import i18n from '../../../src/i18n/index.ts';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
});

describe('dialog async failures', () => {
  test('About displays the installed app version', async () => {
    render(
      <AboutDialog
        onClose={vi.fn()}
        appApi={{
          version: vi.fn().mockResolvedValue('0.5.0'),
          openExternal: vi.fn(),
        }}
      />,
    );
    expect(await screen.findByText('v0.5.0')).toBeTruthy();
  });

  test('About offers a permanent Ways to help link', () => {
    const openExternal = vi.fn().mockResolvedValue({ ok: true });
    render(
      <AboutDialog
        onClose={vi.fn()}
        appApi={{
          version: vi.fn().mockResolvedValue('0.5.0'),
          openExternal,
        }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'aboutDialog.waysToHelp' }));
    expect(openExternal).toHaveBeenCalledWith('https://ftpeach.com/#support');
  });

  test('reports a failed version lookup while keeping About open', async () => {
    const failure = new Error('version unavailable');
    const sink = vi.fn();
    dispose = setAsyncFailureSink(sink);
    render(
      <AboutDialog
        onClose={vi.fn()}
        appApi={{
          version: vi.fn().mockRejectedValue(failure),
          openExternal: vi.fn(),
        }}
      />,
    );
    await waitFor(() => expect(sink).toHaveBeenCalledWith(failure));
    expect(sink).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  test('reports a confirmation failure after closing the dialog', async () => {
    const failure = new Error('delete failed');
    const sink = vi.fn();
    dispose = setAsyncFailureSink(sink);
    const close = vi.fn();
    render(
      <ConfirmDialog
        title="Delete item"
        message="Delete?"
        confirmLabel="Delete item"
        onConfirm={vi.fn().mockRejectedValue(failure)}
        onClose={close}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete item' }));
    expect(close).toHaveBeenCalledOnce();
    await waitFor(() => expect(sink).toHaveBeenCalledWith(failure));
    expect(sink).toHaveBeenCalledTimes(1);
  });

  test('reports a vault status failure and preserves password unlocking', async () => {
    const failure = new Error('status unavailable');
    const sink = vi.fn();
    dispose = setAsyncFailureSink(sink);
    render(
      <VaultUnlockDialog
        onClose={vi.fn()}
        onUnlocked={vi.fn()}
        vaultApi={{
          status: vi.fn().mockRejectedValue(failure),
          unlock: vi.fn(),
          unlockSystem: vi.fn(),
        }}
      />,
    );
    await waitFor(() => expect(sink).toHaveBeenCalledWith(failure));
    expect(await screen.findByLabelText('settings.security.masterPassword')).toBeTruthy();
  });

  test('skips prompting when the vault is already unlocked', async () => {
    const onUnlocked = vi.fn();
    const unlockSystem = vi.fn();
    render(
      <VaultUnlockDialog
        onClose={vi.fn()}
        onUnlocked={onUnlocked}
        vaultApi={{
          status: vi.fn().mockResolvedValue({
            configured: true,
            locked: false,
            systemUnlockAvailable: true,
            systemUnlockEnabled: true,
          }),
          unlock: vi.fn(),
          unlockSystem,
        }}
      />,
    );
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    expect(unlockSystem).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('a refused master password is said in the user’s language, not the backend’s', async () => {
    const backendText = 'Vault authentication failed or temporarily unavailable';
    render(
      <VaultUnlockDialog
        onClose={vi.fn()}
        onUnlocked={vi.fn()}
        vaultApi={{
          status: vi.fn().mockResolvedValue({}),
          unlock: vi
            .fn()
            .mockResolvedValue({ ok: false, errorCode: 'vaultAuthFailed', error: backendText }),
          unlockSystem: vi.fn(),
        }}
      />,
    );
    fireEvent.input(await screen.findByLabelText('settings.security.masterPassword'), {
      target: { value: 'wrong' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.security.unlock' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(i18n.t('settings.security.unlockRefused'));
    expect(alert.textContent).not.toBe(backendText);
  });

  test('blank master password submission reports inline and focuses the password input', async () => {
    const unlock = vi.fn();
    render(
      <VaultUnlockDialog
        onClose={vi.fn()}
        onUnlocked={vi.fn()}
        vaultApi={{
          status: vi.fn().mockResolvedValue({}),
          unlock,
          unlockSystem: vi.fn(),
        }}
      />,
    );
    const input = await screen.findByLabelText<HTMLInputElement>(
      'settings.security.masterPassword',
    );
    fireEvent.click(screen.getByRole('button', { name: 'settings.security.unlock' }));
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe('settings.security.enterMasterPassword');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(input);
    expect(unlock).not.toHaveBeenCalled();

    unlock.mockResolvedValueOnce({ ok: false, error: 'Wrong password' });
    fireEvent.change(input, { target: { value: 'wrong' } });
    const unlockBtn = screen.getByRole('button', { name: 'settings.security.unlock' });
    unlockBtn.focus();
    fireEvent.click(unlockBtn);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Wrong password'));
    expect(document.activeElement).toBe(input);
  });

  test('PromptDialog rejects blank values inline with alert and focus, then clears on edit', () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    render(
      <PromptDialog title="New Folder" label="Folder name" onSubmit={onSubmit} onClose={onClose} />,
    );
    const input = screen.getByLabelText<HTMLInputElement>('Folder name');
    fireEvent.click(screen.getByRole('button', { name: 'promptDialog.confirmLabel' }));
    expect(screen.getByRole('alert').textContent).toBe('promptDialog.valueRequired');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(input);
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: 'docs' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(input.getAttribute('aria-invalid')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'promptDialog.confirmLabel' }));
    expect(onSubmit).toHaveBeenCalledWith('docs');
    expect(onClose).toHaveBeenCalledOnce();
  });

  test('Windows Hello comes first, with no dialog behind it', async () => {
    const onUnlocked = vi.fn();
    render(
      <VaultUnlockDialog
        onClose={vi.fn()}
        onUnlocked={onUnlocked}
        vaultApi={{
          status: vi
            .fn()
            .mockResolvedValue({ systemUnlockAvailable: true, systemUnlockEnabled: true }),
          unlock: vi.fn(),
          unlockSystem: vi.fn().mockResolvedValue({ ok: true }),
        }}
      />,
    );
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('the unlock dialog shows when Windows Hello does not confirm, and can ask it again', async () => {
    let refuse: (_result: { ok: false }) => void = () => undefined;
    const unlockSystem = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => (refuse = resolve)));
    const onUnlocked = vi.fn();
    render(
      <VaultUnlockDialog
        onClose={vi.fn()}
        onUnlocked={onUnlocked}
        vaultApi={{
          status: vi
            .fn()
            .mockResolvedValue({ systemUnlockAvailable: true, systemUnlockEnabled: true }),
          unlock: vi.fn().mockResolvedValue({ ok: true }),
          unlockSystem,
        }}
      />,
    );
    await waitFor(() => expect(unlockSystem).toHaveBeenCalledOnce());
    expect(screen.queryByRole('dialog')).toBeNull();
    refuse({ ok: false });
    expect(await screen.findByText('securityConfirmation.systemUnlockFailed')).toBeTruthy();
    expect(onUnlocked).not.toHaveBeenCalled();

    // Asked again from its button, it confirms.
    unlockSystem.mockResolvedValueOnce({ ok: true });
    fireEvent.click(screen.getByRole('button', { name: 'settings.security.unlockWithSystem' }));
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    expect(unlockSystem).toHaveBeenCalledTimes(2);
  });
});
