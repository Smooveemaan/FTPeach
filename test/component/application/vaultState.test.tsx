import { act, renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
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
