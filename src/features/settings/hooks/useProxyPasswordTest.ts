import type { Dispatch, RefObject, SetStateAction } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../../platform/api/index.ts';
import { setNativeInputValue } from '../../../shared/nativeInput.ts';
import { DEFAULT_PROXY_PORT, type ProxyPasswordPatch } from './useSettingsDraft.ts';

type ProxyTestResult = 'ok' | 'error' | null;

interface UseProxyPasswordTestOptions {
  proxyTypeValue: string;
  proxyHostValue: string;
  proxyPortValue: string;
  proxyUsernameValue: string;
}

export interface ProxyPasswordTestModel {
  proxyPasswordRef: RefObject<HTMLInputElement | null>;
  setProxyPasswordValue: (value: string) => void;
  syncMountedPasswordInput: () => void;
  handlePasswordInputUnmounted: (input?: HTMLInputElement | null) => void;
  discardRevealedProxyPassword: () => void;
  proxyPasswordDirty: boolean;
  proxyPasswordRemoved: boolean;
  removeSavedProxyPassword: () => void;
  revealSavedProxyPassword: () => Promise<boolean>;
  resetProxyPassword: () => void;
  proxyTestHost: string;
  setProxyTestHost: Dispatch<SetStateAction<string>>;
  proxyTestPort: string;
  setProxyTestPort: Dispatch<SetStateAction<string>>;
  proxyTestBusy: boolean;
  proxyTestResult: ProxyTestResult;
  proxyTestMessage: string;
  /** Counts the tests run, so each result is shown afresh. */
  proxyTestRun: number;
  /** A field changed since the test: the result no longer speaks for them. */
  proxyTestStale: boolean;
  testProxy: () => Promise<void>;
  buildPasswordPatch: () => ProxyPasswordPatch;
}

export function useProxyPasswordTest({
  proxyTypeValue,
  proxyHostValue,
  proxyPortValue,
  proxyUsernameValue,
}: UseProxyPasswordTestOptions): ProxyPasswordTestModel {
  const { t } = useTranslation();
  const proxyPasswordRef = useRef<HTMLInputElement>(null);
  // Plaintext passwords stay out of React state. `knownPasswordRef` tracks the
  // last value written programmatically into the DOM input so synthetic `input`
  // events from reveal/clear/remount do not mark the draft dirty;
  // `typedPasswordRef` preserves an unsaved typed password across tab switches.
  const knownPasswordRef = useRef('');
  const typedPasswordRef = useRef('');
  const revealedRef = useRef(false);
  // Bumped whenever the password context is invalidated (edit, reset, remove,
  // hide, fold, vault lock, unmount) so a late reveal response is dropped.
  const generationRef = useRef(0);
  // The backend asks before revealing in a window of its own, which takes focus
  // from this one. That blur is the reveal's own doing and must not drop it.
  const revealingRef = useRef(0);

  const [proxyPasswordDirty, setProxyPasswordDirty] = useState(false);
  const [proxyPasswordRemoved, setProxyPasswordRemoved] = useState(false);
  const [passwordRevision, setPasswordRevision] = useState(0);
  const proxyPasswordDirtyRef = useRef(false);
  const proxyPasswordRemovedRef = useRef(false);
  proxyPasswordDirtyRef.current = proxyPasswordDirty;
  proxyPasswordRemovedRef.current = proxyPasswordRemoved;

  const [proxyTestHost, setProxyTestHost] = useState('');
  const [proxyTestPort, setProxyTestPort] = useState('');
  const [proxyTestBusy, setProxyTestBusy] = useState(false);
  const [proxyTest, setProxyTest] = useState<{
    inputs: string;
    result: ProxyTestResult;
    message: string;
    run: number;
    stale: boolean;
  } | null>(null);

  // A result speaks only for the fields it was tested with; editing one hides
  // it for good, even if the field is then put back. Only the monotonic
  // passwordRevision enters React state, never the plaintext password.
  const proxyTestInputs = JSON.stringify([
    proxyTypeValue,
    proxyHostValue,
    proxyPortValue,
    proxyUsernameValue,
    proxyPasswordRemoved,
    passwordRevision,
    proxyTestHost,
    proxyTestPort,
  ]);
  if (proxyTest && !proxyTest.stale && proxyTest.inputs !== proxyTestInputs)
    setProxyTest({ ...proxyTest, stale: true });

  const writeInput = useCallback((value: string, revealed = false) => {
    knownPasswordRef.current = value;
    revealedRef.current = revealed;
    setNativeInputValue(proxyPasswordRef.current, value);
  }, []);

  const discardRevealedProxyPassword = useCallback(() => {
    if (!revealedRef.current && revealingRef.current === 0) return;
    generationRef.current += 1;
    if (!revealedRef.current) return;
    writeInput('', false);
    setPasswordRevision((revision) => revision + 1);
  }, [writeInput]);

  const clearOnVaultLock = useCallback(() => {
    generationRef.current += 1;
    const hadSecret =
      revealedRef.current ||
      typedPasswordRef.current !== '' ||
      knownPasswordRef.current !== '' ||
      (proxyPasswordRef.current?.value ?? '') !== '';
    typedPasswordRef.current = '';
    writeInput('', false);
    setProxyPasswordDirty(false);
    if (hadSecret) setPasswordRevision((revision) => revision + 1);
  }, [writeInput]);

  const wipeSecretsOnUnmount = useCallback(() => {
    generationRef.current += 1;
    typedPasswordRef.current = '';
    knownPasswordRef.current = '';
    revealedRef.current = false;
    if (proxyPasswordRef.current) proxyPasswordRef.current.value = '';
  }, []);

  useEffect(() => {
    const clearOnBlur = () => {
      if (!revealingRef.current) discardRevealedProxyPassword();
    };
    const clearWhenHidden = () => {
      if (document.hidden) discardRevealedProxyPassword();
    };
    window.addEventListener('blur', clearOnBlur);
    const stopListening = api.vault.onLocked(clearOnVaultLock);
    document.addEventListener('visibilitychange', clearWhenHidden);
    return () => {
      wipeSecretsOnUnmount();
      window.removeEventListener('blur', clearOnBlur);
      stopListening();
      document.removeEventListener('visibilitychange', clearWhenHidden);
    };
  }, [clearOnVaultLock, discardRevealedProxyPassword, wipeSecretsOnUnmount]);

  const syncMountedPasswordInput = useCallback(() => {
    if (typedPasswordRef.current && proxyPasswordRef.current) {
      writeInput(typedPasswordRef.current, false);
    }
  }, [writeInput]);

  const handlePasswordInputUnmounted = useCallback((input?: HTMLInputElement | null) => {
    const el = input ?? proxyPasswordRef.current;
    if (el) el.value = '';
    if (!revealedRef.current && revealingRef.current === 0) return;
    const wasRevealed = revealedRef.current;
    generationRef.current += 1;
    revealedRef.current = false;
    knownPasswordRef.current = '';
    if (wasRevealed) setPasswordRevision((revision) => revision + 1);
  }, []);

  const setProxyPasswordValue = useCallback((value: string) => {
    if (value === knownPasswordRef.current) return;
    generationRef.current += 1;
    knownPasswordRef.current = value;
    typedPasswordRef.current = value;
    revealedRef.current = false;
    setProxyPasswordDirty(value !== '');
    if (value !== '') setProxyPasswordRemoved(false);
    setPasswordRevision((revision) => revision + 1);
  }, []);

  const removeSavedProxyPassword = useCallback(() => {
    generationRef.current += 1;
    typedPasswordRef.current = '';
    writeInput('', false);
    setProxyPasswordDirty(false);
    setProxyPasswordRemoved(true);
    setPasswordRevision((revision) => revision + 1);
  }, [writeInput]);

  const resetProxyPassword = useCallback(() => {
    generationRef.current += 1;
    const hadState =
      revealedRef.current ||
      typedPasswordRef.current !== '' ||
      knownPasswordRef.current !== '' ||
      proxyPasswordDirtyRef.current ||
      proxyPasswordRemovedRef.current ||
      (proxyPasswordRef.current?.value ?? '') !== '';
    typedPasswordRef.current = '';
    writeInput('', false);
    setProxyPasswordDirty(false);
    setProxyPasswordRemoved(false);
    if (hadState) setPasswordRevision((revision) => revision + 1);
  }, [writeInput]);

  const revealSavedProxyPassword = useCallback(async () => {
    if (revealingRef.current > 0) return false;
    const generation = generationRef.current;
    const asked = proxyPasswordRef.current?.value ?? '';
    const superseded = () =>
      generationRef.current !== generation || (proxyPasswordRef.current?.value ?? '') !== asked;
    revealingRef.current += 1;
    try {
      const result = await api.settings.revealProxyPassword();
      if (superseded()) return false;
      if (result && typeof result === 'object' && result.ok === false) return false;
      if (typeof result !== 'string' || !result) return false;
      writeInput(result, true);
      setPasswordRevision((revision) => revision + 1);
      return true;
    } catch {
      return false;
    } finally {
      revealingRef.current -= 1;
    }
  }, [writeInput]);

  const testProxy = async () => {
    setProxyTestBusy(true);
    const inputs = proxyTestInputs;
    const proxyPassword = proxyPasswordRemoved
      ? ''
      : (proxyPasswordRef.current?.value ?? typedPasswordRef.current);
    try {
      const result = await api.proxy.test({
        proxyType: proxyTypeValue,
        proxyHost: proxyHostValue.trim(),
        proxyPort: proxyPortValue.trim() ? Number(proxyPortValue) || 0 : DEFAULT_PROXY_PORT,
        proxyUsername: proxyUsernameValue,
        proxyPassword,
        targetHost: proxyTestHost.trim(),
        targetPort: Number(proxyTestPort) || 0,
      });
      setProxyTest((previous) => ({
        inputs,
        run: (previous?.run ?? 0) + 1,
        stale: false,
        ...(result.ok === false
          ? { result: 'error', message: result.error || t('settings.proxy.testFailed') }
          : { result: 'ok', message: t('settings.proxy.testOk') }),
      }));
    } finally {
      setProxyTestBusy(false);
    }
  };

  const buildPasswordPatch = (): ProxyPasswordPatch => {
    if (proxyPasswordRemoved) return { removeProxyPassword: true };
    if (proxyPasswordDirty && typedPasswordRef.current !== '') {
      return { proxyPassword: typedPasswordRef.current };
    }
    return {};
  };

  return {
    proxyPasswordRef,
    setProxyPasswordValue,
    syncMountedPasswordInput,
    handlePasswordInputUnmounted,
    discardRevealedProxyPassword,
    proxyPasswordDirty,
    proxyPasswordRemoved,
    removeSavedProxyPassword,
    revealSavedProxyPassword,
    resetProxyPassword,
    proxyTestHost,
    setProxyTestHost,
    proxyTestPort,
    setProxyTestPort,
    proxyTestBusy,
    proxyTestResult: proxyTest?.result ?? null,
    proxyTestMessage: proxyTest?.message ?? '',
    proxyTestRun: proxyTest?.run ?? 0,
    proxyTestStale: proxyTest?.stale ?? false,
    testProxy,
    buildPasswordPatch,
  };
}
