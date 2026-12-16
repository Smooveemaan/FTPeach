import { act, render, renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import VaultUnlockDialog from '../../../src/components/VaultUnlockDialog.tsx';
import { useVaultState } from '../../../src/app/useVaultState.ts';
import { vaultLockEvents } from '../helpers/vaultLocks.ts';

vi.mock('../../../src/platform/api/index.ts', () => ({ api: {} }));

function setup() {
  const state = { configured: true, locked: false };
  const locks = vaultLockEvents();
  const status = vi.fn(async () => ({
    ...state,
    systemUnlockAvailable: false,
    systemUnlockEnabled: false,
  }));
  const lockState = vi.fn(async () => ({ ...state }));
  const vaultApi = {
    lockState,
    status,
    onLocked: locks.onLocked,
    onUnlocked: locks.onUnlocked,
  };
  const view = renderHook(() => useVaultState(vaultApi));
  return { ...view, state, locks, lockState, status };
}

test('the vault state uses lightweight lockState on mount, visibilitychange and lock events without calling status', async () => {
  const view = setup();
  expect(view.result.current).toBeNull();
  await act(async () => {
    await Promise.resolve();
  });
  expect(view.result.current).toEqual({ configured: true, locked: false });
  expect(view.lockState).toHaveBeenCalledTimes(1);
  expect(view.status).not.toHaveBeenCalled();

  view.state.locked = true;
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
  });
  expect(view.result.current?.locked).toBe(true);
  expect(view.lockState).toHaveBeenCalledTimes(2);
  expect(view.status).not.toHaveBeenCalled();

  view.state.locked = true;
  await act(async () => {
    view.locks.announce('idle');
    await Promise.resolve();
  });
  expect(view.result.current?.locked).toBe(true);
  expect(view.lockState).toHaveBeenCalledTimes(3);

  view.state.locked = false;
  await act(async () => {
    view.locks.announceUnlocked();
    await Promise.resolve();
  });
  expect(view.result.current?.locked).toBe(false);
  expect(view.lockState).toHaveBeenCalledTimes(4);
  expect(view.status).not.toHaveBeenCalled();

  view.unmount();
  expect(view.locks.listening()).toBe(0);
});

test('VaultUnlockDialog makes background inert while awaiting biometric system unlock', async () => {
  let finishBiometric!: (_result: { ok: boolean }) => void;
  const vaultApi = {
    status: vi.fn(async () => ({
      configured: true,
      locked: true,
      systemUnlockAvailable: true,
      systemUnlockEnabled: true,
    })),
    unlock: vi.fn(async () => ({ ok: true })),
    unlockSystem: vi.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          finishBiometric = resolve;
        }),
    ),
  };

  const { container, unmount } = render(
    <div>
      <main data-testid="workspace">
        <button type="button">Background action</button>
      </main>
      <VaultUnlockDialog onUnlocked={vi.fn()} onClose={vi.fn()} vaultApi={vaultApi} />
    </div>,
  );

  await act(async () => {
    await Promise.resolve();
  });

  const main = container.querySelector('main')!;
  expect(main.hasAttribute('inert')).toBe(true);

  await act(async () => {
    finishBiometric({ ok: true });
    await Promise.resolve();
  });
  unmount();
});
