import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { useSiteSecrets } from '../../../src/features/sites/useSiteSecrets.ts';
import { tauriApi } from '../../../src/platform/tauriApi.ts';
import { vaultLockEvents } from '../helpers/vaultLocks.ts';

describe('useSiteSecrets focus-loss handling', () => {
  let locks: ReturnType<typeof vaultLockEvents>;

  beforeEach(() => {
    locks = vaultLockEvents();
    window.api = {
      ...tauriApi,
      vault: { ...tauriApi.vault, onLocked: locks.onLocked },
      sites: { ...tauriApi.sites, revealSecret: vi.fn() },
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('keeps manually typed passwords and initialSecrets across window blur and hide', () => {
    const setError = vi.fn();
    const { result } = renderHook(() =>
      useSiteSecrets({
        editingId: '__new__',
        initialSecrets: { password: 'from-connection', keyPassphrase: '' },
        revealFailedMessage: 'reveal failed',
        setError,
      }),
    );

    const passwordInput = document.createElement('input');
    const passphraseInput = document.createElement('input');
    result.current.passwordRef.current = passwordInput;
    result.current.keyPassphraseRef.current = passphraseInput;
    passwordInput.value = 'from-connection';
    passphraseInput.value = 'typed-passphrase';

    act(() => {
      window.dispatchEvent(new Event('blur'));
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    });

    expect(result.current.readSecrets()).toEqual({
      password: 'from-connection',
      keyPassphrase: 'typed-passphrase',
    });

    // Vault lock still clears all secrets in the editor.
    act(() => locks.announce('user'));
    expect(result.current.readSecrets()).toEqual({ password: '', keyPassphrase: '' });
  });

  test('clears only the vault-revealed secret on blur while preserving another typed secret', async () => {
    vi.mocked(window.api.sites.revealSecret).mockResolvedValue({
      ok: true,
      value: 'saved-password',
    });
    const setError = vi.fn();
    const { result } = renderHook(() =>
      useSiteSecrets({
        editingId: 'site-1',
        revealFailedMessage: 'reveal failed',
        setError,
      }),
    );

    const passwordInput = document.createElement('input');
    const passphraseInput = document.createElement('input');
    result.current.passwordRef.current = passwordInput;
    result.current.keyPassphraseRef.current = passphraseInput;

    await act(async () => {
      await result.current.revealSavedSecret('password');
    });
    await waitFor(() => expect(passwordInput.value).toBe('saved-password'));

    passphraseInput.value = 'typed-passphrase';

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });

    expect(result.current.readSecrets()).toEqual({
      password: '',
      keyPassphrase: 'typed-passphrase',
    });
  });
});
