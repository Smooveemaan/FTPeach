import { act, render, renderHook, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  masterPasswordStrength,
  useVaultSettings,
} from '../../../src/features/settings/hooks/useVaultSettings.ts';
import { vaultLockEvents } from '../helpers/vaultLocks.ts';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const unlocked = {
  configured: true,
  locked: false,
  systemUnlockAvailable: true,
  systemUnlockEnabled: false,
};
let vault: ReturnType<typeof makeVault>;
let locks: ReturnType<typeof vaultLockEvents>;
function makeVault() {
  locks = vaultLockEvents();
  return {
    onLocked: locks.onLocked,
    onUnlocked: locks.onUnlocked,
    status: vi.fn().mockResolvedValue(unlocked),
    setup: vi.fn().mockResolvedValue({ ok: true }),
    unlock: vi.fn().mockResolvedValue({ ok: true }),
    unlockSystem: vi.fn().mockResolvedValue({ ok: false, errorCode: 'cancelled' }),
    lock: vi.fn().mockResolvedValue({ ok: true }),
    changePassword: vi.fn().mockResolvedValue({ ok: true }),
    reset: vi.fn().mockResolvedValue({ ok: true }),
    useSystemProtection: vi.fn().mockResolvedValue({ ok: true }),
    enableSystemUnlock: vi.fn().mockResolvedValue({ ok: true }),
    disableSystemUnlock: vi.fn().mockResolvedValue({ ok: true }),
  };
}
beforeEach(() => {
  vault = makeVault();
  window.api = { vault } as unknown as Window['api'];
});
afterEach(() => vi.useRealTimers());

function Form() {
  const model = useVaultSettings();
  return (
    <>
      <input
        aria-label="password"
        ref={model.masterPasswordRef}
        onChange={(event) => model.setPasswordStrength(masterPasswordStrength(event.target.value))}
      />
      <input aria-label="confirmation" ref={model.masterPasswordConfirmRef} />
      <input aria-label="old password" ref={model.oldMasterPasswordRef} />
      <button onClick={() => void model.setupVault()}>setup</button>
      <button onClick={() => void model.unlockVault()}>unlock</button>
      <button onClick={() => void model.unlockVaultWithSystem()}>hello</button>
      <button onClick={() => void model.changeVaultPassword()}>change</button>
      <output>{model.vaultMessage}</output>
      <span data-testid="strength">{model.passwordStrength}</span>
      <span data-testid="invalid">{String(model.vaultUnlockInvalid)}</span>
      <span data-testid="busy">{String(model.vaultBusy)}</span>
    </>
  );
}
const input = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } });

test.each([
  ['', ''],
  ['short', 'tooShort'],
  ['😀'.repeat(6), 'tooShort'],
  ['a'.repeat(12), 'acceptable'],
  ['a'.repeat(16), 'acceptable'],
  ['Abcdefghijklmnop1', 'strong'],
  ['界'.repeat(12), 'acceptable'],
])('password strength counts Unicode characters: %s', (value, expected) => {
  expect(masterPasswordStrength(value)).toBe(expected);
});

test.each(['setup', 'change'])(
  '%s validates before sending passwords and clears fields after success',
  async (action) => {
    render(<Form />);
    await waitFor(() => expect(vault.status).toHaveBeenCalledOnce());
    input('password', 'short');
    fireEvent.click(screen.getByText(action, { selector: 'button' }));
    expect(screen.getByText('settings.security.passwordTooShort')).toBeTruthy();
    input('password', 'long-password-123');
    input('confirmation', 'different');
    fireEvent.click(screen.getByText(action, { selector: 'button' }));
    expect(screen.getByText('settings.security.passwordMismatch')).toBeTruthy();
    expect(vault.setup).not.toHaveBeenCalled();
    expect(vault.changePassword).not.toHaveBeenCalled();
    input('confirmation', 'long-password-123');
    input('old password', 'previous-password');
    fireEvent.click(screen.getByText(action, { selector: 'button' }));
    await waitFor(() => expect(vault.status).toHaveBeenCalledTimes(2));
    if (action === 'setup') expect(vault.setup).toHaveBeenCalledWith('long-password-123');
    else
      expect(vault.changePassword).toHaveBeenCalledWith('previous-password', 'long-password-123');
    for (const label of ['password', 'confirmation', 'old password']) {
      expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe('');
    }
    expect(screen.getByTestId('strength').textContent).toBe('');
  },
);

test.each(['setup', 'change'])(
  '%s keeps typed passwords and strength on failure, rejection or cancellation, then clears them on retry success',
  async (action) => {
    const targetMock = action === 'setup' ? vault.setup : vault.changePassword;
    targetMock
      .mockResolvedValueOnce({ ok: false, error: 'wrong old password' })
      .mockResolvedValueOnce({ ok: false, errorCode: 'cancelled' })
      .mockRejectedValueOnce(new Error('IPC lost'))
      .mockResolvedValueOnce({ ok: true });

    render(<Form />);
    await waitFor(() => expect(vault.status).toHaveBeenCalledOnce());
    input('password', 'StrongPassword1234');
    input('confirmation', 'StrongPassword1234');
    input('old password', 'wrong-old-pass');
    expect(screen.getByTestId('strength').textContent).toBe('strong');

    fireEvent.click(screen.getByText(action, { selector: 'button' }));
    await screen.findByText('wrong old password');
    expect((screen.getByLabelText('password') as HTMLInputElement).value).toBe(
      'StrongPassword1234',
    );
    expect((screen.getByLabelText('confirmation') as HTMLInputElement).value).toBe(
      'StrongPassword1234',
    );
    expect((screen.getByLabelText('old password') as HTMLInputElement).value).toBe(
      'wrong-old-pass',
    );
    expect(screen.getByTestId('strength').textContent).toBe('strong');

    fireEvent.click(screen.getByText(action, { selector: 'button' }));
    await waitFor(() => expect(vault.status).toHaveBeenCalledTimes(3));
    expect(screen.queryByText('wrong old password')).toBeNull();
    expect((screen.getByLabelText('password') as HTMLInputElement).value).toBe(
      'StrongPassword1234',
    );
    expect((screen.getByLabelText('confirmation') as HTMLInputElement).value).toBe(
      'StrongPassword1234',
    );
    expect(screen.getByTestId('strength').textContent).toBe('strong');

    fireEvent.click(screen.getByText(action, { selector: 'button' }));
    await screen.findByText('IPC lost');
    expect((screen.getByLabelText('password') as HTMLInputElement).value).toBe(
      'StrongPassword1234',
    );
    expect((screen.getByLabelText('confirmation') as HTMLInputElement).value).toBe(
      'StrongPassword1234',
    );
    expect(screen.getByTestId('strength').textContent).toBe('strong');

    // Busy lock was released after rejection, so retrying succeeds and clears all fields.
    fireEvent.click(screen.getByText(action, { selector: 'button' }));
    await waitFor(() => expect(vault.status).toHaveBeenCalledTimes(4));
    for (const label of ['password', 'confirmation', 'old password']) {
      expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe('');
    }
    expect(screen.getByTestId('strength').textContent).toBe('');
  },
);

test('unlock requires a password, retains rejected input, and clears it after success', async () => {
  render(<Form />);
  await waitFor(() => expect(vault.status).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByText('unlock', { selector: 'button' }));
  expect(vault.unlock).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByLabelText('password'));
  expect(screen.getByTestId('invalid').textContent).toBe('true');
  vault.unlock.mockResolvedValueOnce({ ok: false, error: 'wrong password' });
  input('password', 'wrong');
  fireEvent.click(screen.getByText('unlock', { selector: 'button' }));
  await screen.findByText('wrong password');
  expect((screen.getByLabelText('password') as HTMLInputElement).value).toBe('wrong');
  input('password', 'correct');
  fireEvent.click(screen.getByText('unlock', { selector: 'button' }));
  await waitFor(() => expect(vault.status).toHaveBeenCalledTimes(2));
  expect((screen.getByLabelText('password') as HTMLInputElement).value).toBe('');
  expect(screen.getByTestId('invalid').textContent).toBe('false');
  expect(screen.getByTestId('busy').textContent).toBe('false');
});

test('a refused Windows Hello asks for the password, ready to type, and a later success clears unlockInvalid', async () => {
  render(<Form />);
  await waitFor(() => expect(vault.status).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByText('unlock', { selector: 'button' }));
  expect(screen.getByTestId('invalid').textContent).toBe('true');

  fireEvent.click(screen.getByText('hello', { selector: 'button' }));
  await screen.findByText('securityConfirmation.systemUnlockFailed');
  expect(document.activeElement).toBe(screen.getByLabelText('password'));

  vault.unlockSystem.mockResolvedValueOnce({ ok: true });
  fireEvent.click(screen.getByText('hello', { selector: 'button' }));
  await waitFor(() => expect(screen.getByTestId('invalid').textContent).toBe('false'));
});

test('an unlock error stays until the next attempt', async () => {
  vi.useFakeTimers();
  vault.unlock.mockRejectedValue(new Error('offline'));
  const { unmount } = render(<Form />);
  await act(async () => {});
  input('password', 'secret');
  await act(async () => fireEvent.click(screen.getByText('unlock', { selector: 'button' })));
  expect(screen.getByText('offline')).toBeTruthy();
  await act(async () => vi.advanceTimersByTime(60_000));
  expect(screen.getByText('offline')).toBeTruthy();
  expect(screen.getByTestId('invalid').textContent).toBe('true');
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

test.each([
  [{ ok: false, errorCode: 'cancelled' as const }, ''],
  [{ ok: false, error: 'disk full' }, 'disk full'],
  [{ ok: false }, 'settings.security.failed'],
])('vault actions distinguish cancellation and failure: %j', async (response, message) => {
  const { result } = renderHook(useVaultSettings);
  await act(async () => {});
  await act(async () => {
    expect(await result.current.runVaultAction(async () => response)).toBe(false);
  });
  expect(result.current.vaultMessage).toBe(message);
  expect(result.current.vaultBusy).toBe(false);
  expect(vault.status).toHaveBeenCalledTimes(2);
});

test('vault actions stay busy until settled and recover from rejected IPC', async () => {
  const { result } = renderHook(useVaultSettings);
  await act(async () => {});
  let reject!: (_error: Error) => void;
  let pending!: Promise<boolean>;
  act(() => {
    pending = result.current.runVaultAction(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
  });
  expect(result.current.vaultBusy).toBe(true);
  await act(async () => {
    reject(new Error('unavailable'));
    expect(await pending).toBe(false);
  });
  expect(result.current.vaultMessage).toBe('unavailable');
  expect(result.current.vaultBusy).toBe(false);

  // Follow-up action succeeds, proving busyRef was released.
  await act(async () => {
    expect(await result.current.lockVault()).toBe(true);
  });
  expect(vault.lock).toHaveBeenCalledOnce();
});

test('ignores overlapping vault actions and double-clicks across runVaultAction, unlockVault, setup/change and toggleSystemUnlock', async () => {
  let resolveLock!: (_value: { ok: true }) => void;
  vault.lock.mockImplementationOnce(
    () =>
      new Promise<{ ok: true }>((resolve) => {
        resolveLock = resolve;
      }),
  );
  let resolveUnlock!: (_value: { ok: true }) => void;
  vault.unlock.mockImplementationOnce(
    () =>
      new Promise<{ ok: true }>((resolve) => {
        resolveUnlock = resolve;
      }),
  );
  let resolveEnable!: (_value: { ok: true }) => void;
  vault.enableSystemUnlock.mockImplementationOnce(
    () =>
      new Promise<{ ok: true }>((resolve) => {
        resolveEnable = resolve;
      }),
  );

  const { result } = renderHook(useVaultSettings);
  await act(async () => {});
  const pwInput = document.createElement('input');
  pwInput.value = 'short';
  result.current.masterPasswordRef.current = pwInput;

  // Double-clicking lockVault invokes IPC only once and ignores overlapping calls without running validation.
  let firstLock!: Promise<boolean>;
  let secondLock = true;
  let overlappedUnlock = true;
  let overlappedHello = true;
  await act(async () => {
    firstLock = result.current.lockVault();
    secondLock = await result.current.lockVault();
    overlappedUnlock = await result.current.unlockVault();
    overlappedHello = await result.current.unlockVaultWithSystem();
    void result.current.setupVault();
    await result.current.changeVaultPassword();
  });
  expect(vault.lock).toHaveBeenCalledTimes(1);
  expect(vault.unlock).not.toHaveBeenCalled();
  expect(vault.unlockSystem).not.toHaveBeenCalled();
  expect(vault.setup).not.toHaveBeenCalled();
  expect(vault.changePassword).not.toHaveBeenCalled();
  expect(secondLock).toBe(false);
  expect(overlappedUnlock).toBe(false);
  expect(overlappedHello).toBe(false);
  expect(result.current.vaultMessage).toBe('');
  expect(result.current.vaultBusy).toBe(true);

  await act(async () => {
    resolveLock({ ok: true });
    expect(await firstLock).toBe(true);
  });
  expect(result.current.vaultBusy).toBe(false);

  // Double-clicking unlockVault invokes IPC only once and blocks overlapping runVaultAction.
  pwInput.value = 'master-password-123';
  let firstUnlock!: Promise<boolean>;
  let secondUnlock = true;
  let overlappedLock = true;
  await act(async () => {
    firstUnlock = result.current.unlockVault();
    secondUnlock = await result.current.unlockVault();
    overlappedLock = await result.current.lockVault();
  });
  expect(vault.unlock).toHaveBeenCalledTimes(1);
  expect(vault.lock).toHaveBeenCalledTimes(1);
  expect(secondUnlock).toBe(false);
  expect(overlappedLock).toBe(false);

  await act(async () => {
    resolveUnlock({ ok: true });
    expect(await firstUnlock).toBe(true);
  });
  expect(result.current.vaultBusy).toBe(false);

  // Overlapping toggleSystemUnlock does not clear enablingSystemUnlock before the first call settles.
  let firstEnable!: Promise<boolean>;
  let secondEnable = true;
  await act(async () => {
    firstEnable = result.current.toggleSystemUnlock();
    secondEnable = await result.current.toggleSystemUnlock();
  });
  expect(vault.enableSystemUnlock).toHaveBeenCalledTimes(1);
  expect(secondEnable).toBe(false);
  expect(result.current.enablingSystemUnlock).toBe(true);

  await act(async () => {
    resolveEnable({ ok: true });
    expect(await firstEnable).toBe(true);
  });
  expect(result.current.enablingSystemUnlock).toBe(false);
  expect(result.current.vaultBusy).toBe(false);
});

test('a successful reset still runs onVaultReset even if refreshing vault status fails', async () => {
  const onVaultReset = vi.fn();
  const { result } = renderHook(() => useVaultSettings(onVaultReset));
  await act(async () => {});
  vault.status.mockRejectedValueOnce(new Error('status ipc down'));
  await act(async () => {
    await result.current.resetVault();
  });
  expect(onVaultReset).toHaveBeenCalledOnce();
  expect(result.current.vaultMessage).toBe('settings.security.unavailable');
});

test('a lock refreshes status, reports unavailable status and removes its listener', async () => {
  const { result, unmount } = renderHook(useVaultSettings);
  await act(async () => {});
  expect(result.current.vaultStatus?.locked).toBe(false);
  vault.status.mockResolvedValueOnce({ ...unlocked, locked: true });
  await act(async () => {
    locks.announce('idle');
  });
  expect(result.current.vaultStatus?.locked).toBe(true);
  vault.status.mockRejectedValueOnce(new Error('unavailable'));
  await act(async () => {
    locks.announce('idle');
  });
  expect(result.current.vaultMessage).toBe('settings.security.unavailable');
  unmount();
  expect(locks.listening()).toBe(0);
  expect(vault.status).toHaveBeenCalledTimes(3);
});

test('an unlock made elsewhere refreshes status', async () => {
  vault.status.mockResolvedValueOnce({ ...unlocked, locked: true });
  const { result } = renderHook(useVaultSettings);
  await act(async () => {});
  expect(result.current.vaultStatus?.locked).toBe(true);
  // The confirmation window or the unlock prompt opened the vault.
  await act(async () => {
    locks.announceUnlocked();
  });
  expect(result.current.vaultStatus?.locked).toBe(false);
});

test('protection changes refresh status and cancelled resets preserve the setup form', async () => {
  const onVaultReset = vi.fn();
  const { result } = renderHook(() => useVaultSettings(onVaultReset));
  await act(async () => {});
  act(() => result.current.setStrongholdSetupArmed(true));
  vault.reset.mockResolvedValueOnce({ ok: false, errorCode: 'cancelled' });
  await act(async () => result.current.resetVault());
  expect(result.current.strongholdSetupArmed).toBe(true);
  expect(onVaultReset).not.toHaveBeenCalled();
  await act(async () => result.current.resetVault());
  expect(result.current.strongholdSetupArmed).toBe(false);
  // The secrets are gone; whoever shows them as saved is told to look again.
  expect(onVaultReset).toHaveBeenCalledOnce();
  await act(async () => {
    await result.current.lockVault();
    await result.current.selectSystemProtection();
  });
  expect(vault.lock).toHaveBeenCalledOnce();
  expect(vault.useSystemProtection).toHaveBeenCalledOnce();
  // Leaving enhanced protection in the session that set it up selects system protection.
  act(() => result.current.setStrongholdSetupArmed(true));
  await act(async () => {
    await result.current.selectSystemProtection();
  });
  expect(result.current.strongholdSetupArmed).toBe(false);
  vault.status.mockResolvedValue({ ...unlocked, systemUnlockEnabled: true });
  await act(async () => {
    await result.current.toggleSystemUnlock();
  });
  expect(vault.enableSystemUnlock).toHaveBeenCalledOnce();
  await act(async () => {
    await result.current.toggleSystemUnlock();
  });
  expect(vault.disableSystemUnlock).toHaveBeenCalledOnce();
});
