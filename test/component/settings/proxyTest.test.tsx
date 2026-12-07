import { act, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import ProxySettings from '../../../src/features/settings/components/ProxySettings.tsx';
import { useProxyPasswordTest } from '../../../src/features/settings/hooks/useProxyPasswordTest.ts';
import { vaultLockEvents } from '../helpers/vaultLocks.ts';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

function deferred<T>() {
  let resolve!: (_value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('useProxyPasswordTest', () => {
  let locks: ReturnType<typeof vaultLockEvents>;
  let proxyTestMock: ReturnType<typeof vi.fn>;
  let revealMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    locks = vaultLockEvents();
    proxyTestMock = vi.fn().mockResolvedValue({ ok: false, error: 'refused' });
    revealMock = vi.fn();
    window.api = {
      vault: { onLocked: locks.onLocked },
      proxy: { test: proxyTestMock },
      settings: { revealProxyPassword: revealMock },
    } as unknown as Window['api'];
  });

  const renderProxyHook = () =>
    renderHook(() =>
      useProxyPasswordTest({
        proxyTypeValue: 'socks5',
        proxyHostValue: '127.0.0.1',
        proxyPortValue: '1080',
        proxyUsernameValue: 'user',
      }),
    );

  test('a proxy test result fades for good once a field it was tested with changes and keeps the password out of model state', async () => {
    const { result } = renderProxyHook();
    act(() => result.current.setProxyPasswordValue('wrong'));
    await act(() => result.current.testProxy());
    expect(proxyTestMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ proxyPassword: 'wrong' }),
    );
    expect(result.current).toMatchObject({
      proxyTestResult: 'error',
      proxyTestMessage: 'refused',
      proxyTestRun: 1,
      proxyTestStale: false,
    });
    expect('proxyPasswordValue' in result.current).toBe(false);

    act(() => result.current.setProxyPasswordValue('wron'));
    expect(result.current.proxyTestStale).toBe(true);
    // Typing the same password again does not bring the old result back.
    act(() => result.current.setProxyPasswordValue('wrong'));
    expect(result.current.proxyTestStale).toBe(true);

    await act(() => result.current.testProxy());
    expect(result.current).toMatchObject({ proxyTestRun: 2, proxyTestStale: false });
  });

  test('clearing a typed password back to empty resets dirty state and omits proxyPassword from the save patch', () => {
    const { result } = renderProxyHook();
    act(() => result.current.setProxyPasswordValue('draft'));
    expect(result.current.proxyPasswordDirty).toBe(true);
    expect(result.current.buildPasswordPatch()).toEqual({ proxyPassword: 'draft' });

    act(() => result.current.setProxyPasswordValue(''));
    expect(result.current.proxyPasswordDirty).toBe(false);
    expect(result.current.buildPasswordPatch()).toEqual({});
  });

  test('ignores window blur caused by the reveal prompt, then clears the revealed password on later blur', async () => {
    const pending = deferred<string>();
    revealMock.mockReturnValue(pending.promise);
    const { result } = renderProxyHook();
    const input = document.createElement('input');
    result.current.proxyPasswordRef.current = input;

    let revealOutcome = false;
    const revealPromise = act(async () => {
      revealOutcome = await result.current.revealSavedProxyPassword();
    });

    // Blur while the backend confirmation dialog has focus must not drop the reveal.
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    pending.resolve('saved-proxy-secret');
    await revealPromise;

    expect(revealOutcome).toBe(true);
    expect(input.value).toBe('saved-proxy-secret');
    expect(result.current.proxyPasswordDirty).toBe(false);

    // Once revealed, leaving the window clears the secret.
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(input.value).toBe('');
  });

  test('ignores overlapping reveal calls while one is already in flight', async () => {
    const pending = deferred<string>();
    revealMock.mockReturnValue(pending.promise);
    const { result } = renderProxyHook();
    const input = document.createElement('input');
    result.current.proxyPasswordRef.current = input;

    let firstPromise!: Promise<boolean>;
    let secondOutcome = true;
    await act(async () => {
      firstPromise = result.current.revealSavedProxyPassword();
      secondOutcome = await result.current.revealSavedProxyPassword();
    });

    expect(revealMock).toHaveBeenCalledTimes(1);
    expect(secondOutcome).toBe(false);

    let firstOutcome = false;
    await act(async () => {
      pending.resolve('single-reveal-secret');
      firstOutcome = await firstPromise;
    });
    expect(firstOutcome).toBe(true);
    expect(input.value).toBe('single-reveal-secret');

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(input.value).toBe('');
  });

  test('drops an in-flight reveal when the vault locks', async () => {
    const pending = deferred<string>();
    revealMock.mockReturnValue(pending.promise);
    const { result } = renderProxyHook();
    const input = document.createElement('input');
    result.current.proxyPasswordRef.current = input;

    let revealOutcome = true;
    const revealPromise = act(async () => {
      revealOutcome = await result.current.revealSavedProxyPassword();
    });

    act(() => locks.announce('user'));
    pending.resolve('late-proxy-secret');
    await revealPromise;

    expect(revealOutcome).toBe(false);
    expect(input.value).toBe('');
  });

  test('drops an in-flight reveal and clears an already-revealed password when the document becomes hidden', async () => {
    const pending = deferred<string>();
    revealMock.mockReturnValueOnce(pending.promise).mockResolvedValueOnce('visible-proxy-secret');
    const { result } = renderProxyHook();
    const input = document.createElement('input');
    result.current.proxyPasswordRef.current = input;

    let firstOutcome = true;
    const firstPromise = act(async () => {
      firstOutcome = await result.current.revealSavedProxyPassword();
    });

    act(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    });
    pending.resolve('late-proxy-secret');
    await firstPromise;

    expect(firstOutcome).toBe(false);
    expect(input.value).toBe('');

    let secondOutcome = false;
    await act(async () => {
      secondOutcome = await result.current.revealSavedProxyPassword();
    });
    expect(secondOutcome).toBe(true);
    expect(input.value).toBe('visible-proxy-secret');

    act(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    });
    expect(input.value).toBe('');
  });

  test('drops an in-flight reveal when the user types and clears or removes the saved password', async () => {
    const pendingEdit = deferred<string>();
    const pendingRemove = deferred<string>();
    revealMock.mockReturnValueOnce(pendingEdit.promise).mockReturnValueOnce(pendingRemove.promise);
    const { result } = renderProxyHook();
    const input = document.createElement('input');
    result.current.proxyPasswordRef.current = input;

    // Typing and deleting back to empty must still supersede the in-flight reveal.
    let editOutcome = true;
    const editPromise = act(async () => {
      editOutcome = await result.current.revealSavedProxyPassword();
    });
    act(() => {
      input.value = 'a';
      result.current.setProxyPasswordValue('a');
      input.value = '';
      result.current.setProxyPasswordValue('');
    });
    pendingEdit.resolve('stale-after-edit');
    await editPromise;
    expect(editOutcome).toBe(false);
    expect(input.value).toBe('');
    expect(result.current.proxyPasswordDirty).toBe(false);

    // Removing the saved password while a reveal is in flight drops the late answer.
    let removeOutcome = true;
    const removePromise = act(async () => {
      removeOutcome = await result.current.revealSavedProxyPassword();
    });
    act(() => {
      result.current.removeSavedProxyPassword();
    });
    pendingRemove.resolve('stale-after-remove');
    await removePromise;
    expect(removeOutcome).toBe(false);
    expect(input.value).toBe('');
    expect(result.current.proxyPasswordRemoved).toBe(true);
    expect(result.current.buildPasswordPatch()).toEqual({ removeProxyPassword: true });
  });

  test('editing a revealed password turns it into a typed draft that survives blur', async () => {
    revealMock.mockResolvedValue('saved-proxy-secret');
    const { result } = renderProxyHook();
    const input = document.createElement('input');
    result.current.proxyPasswordRef.current = input;

    await act(async () => {
      await result.current.revealSavedProxyPassword();
    });
    expect(input.value).toBe('saved-proxy-secret');

    act(() => {
      input.value = 'saved-proxy-secret!';
      result.current.setProxyPasswordValue('saved-proxy-secret!');
    });
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });

    expect(input.value).toBe('saved-proxy-secret!');
    expect(result.current.proxyPasswordDirty).toBe(true);
    expect(result.current.buildPasswordPatch()).toEqual({ proxyPassword: 'saved-proxy-secret!' });
  });

  test('releases the revealing guard when reveal rejects or throws synchronously', async () => {
    revealMock
      .mockImplementationOnce(() => {
        throw new Error('sync IPC failure');
      })
      .mockRejectedValueOnce(new Error('async IPC error'))
      .mockResolvedValueOnce('recovered');
    const { result } = renderProxyHook();
    const input = document.createElement('input');
    result.current.proxyPasswordRef.current = input;

    let syncOutcome = true;
    await act(async () => {
      syncOutcome = await result.current.revealSavedProxyPassword();
    });
    expect(syncOutcome).toBe(false);
    expect(input.value).toBe('');

    let asyncOutcome = true;
    await act(async () => {
      asyncOutcome = await result.current.revealSavedProxyPassword();
    });
    expect(asyncOutcome).toBe(false);
    expect(input.value).toBe('');

    let recoveredOutcome = false;
    await act(async () => {
      recoveredOutcome = await result.current.revealSavedProxyPassword();
    });
    expect(recoveredOutcome).toBe(true);
    expect(input.value).toBe('recovered');

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(input.value).toBe('');
  });

  test('scrubs a detached password input node on unmount even after the ref is cleared', async () => {
    revealMock.mockResolvedValue('detached-secret');
    const { result } = renderProxyHook();
    const input = document.createElement('input');
    result.current.proxyPasswordRef.current = input;

    await act(async () => {
      await result.current.revealSavedProxyPassword();
    });
    expect(input.value).toBe('detached-secret');

    // Simulate React detaching the ref before running effect cleanups.
    result.current.proxyPasswordRef.current = null;
    act(() => {
      result.current.handlePasswordInputUnmounted(input);
    });
    expect(input.value).toBe('');
  });
});

describe('ProxySettings reduced motion', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const makePassword = () =>
    ({
      proxyPasswordRef: { current: null },
      syncMountedPasswordInput: vi.fn(),
      handlePasswordInputUnmounted: vi.fn(),
      discardRevealedProxyPassword: vi.fn(),
      setProxyPasswordValue: vi.fn(),
      revealSavedProxyPassword: vi.fn(),
      removeSavedProxyPassword: vi.fn(),
      proxyPasswordRemoved: false,
      proxyTestHost: 'example.com',
      setProxyTestHost: vi.fn(),
      proxyTestPort: '21',
      setProxyTestPort: vi.fn(),
      proxyTestBusy: false,
      proxyTestRun: 0,
      proxyTestResult: null,
      proxyTestMessage: '',
      proxyTestStale: false,
      testProxy: vi.fn(),
    }) as unknown as ReturnType<typeof useProxyPasswordTest>;

  test('completes fold immediately without animationend and scrolls unfold once without rAF', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)',
        media: query,
      })),
    );
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
    const onMotionEnd = vi.fn();
    const password = makePassword();

    const { container, rerender } = render(
      <div className="settings-panel">
        <ProxySettings
          motion="unfold"
          onMotionEnd={onMotionEnd}
          proxyTypeValue="socks5"
          setProxyTypeValue={vi.fn()}
          proxyHostValue="127.0.0.1"
          setProxyHostValue={vi.fn()}
          proxyPortValue="1080"
          setProxyPortValue={vi.fn()}
          proxyUsernameValue=""
          setProxyUsernameValue={vi.fn()}
          proxyPasswordSet={false}
          password={password}
        />
      </div>,
    );
    const panel = container.querySelector<HTMLElement>('.settings-panel')!;
    expect(rafSpy).not.toHaveBeenCalled();
    expect(panel.scrollTop).toBe(panel.scrollHeight);
    expect(onMotionEnd).toHaveBeenCalledTimes(1);

    rerender(
      <div className="settings-panel">
        <ProxySettings
          motion="fold"
          onMotionEnd={onMotionEnd}
          proxyTypeValue="socks5"
          setProxyTypeValue={vi.fn()}
          proxyHostValue="127.0.0.1"
          setProxyHostValue={vi.fn()}
          proxyPortValue="1080"
          setProxyPortValue={vi.fn()}
          proxyUsernameValue=""
          setProxyUsernameValue={vi.fn()}
          proxyPasswordSet={false}
          password={password}
        />
      </div>,
    );
    expect(onMotionEnd).toHaveBeenCalledTimes(2);
    expect(rafSpy).not.toHaveBeenCalled();
  });
});
