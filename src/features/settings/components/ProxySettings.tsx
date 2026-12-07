import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Icon from '../../../components/Icon.tsx';
import PasswordInput from '../../../components/PasswordInput.tsx';
import type { useProxyPasswordTest } from '../hooks/useProxyPasswordTest.ts';
import { DEFAULT_PROXY_PORT } from '../hooks/useSettingsDraft.ts';
import SegmentedControl from './SegmentedControl.tsx';
import { handler } from '../../../shared/asyncFailure.ts';
import { prefersReducedMotion } from '../../../shared/reducedMotion.ts';

export type ProxyMotion = 'none' | 'unfold' | 'fold';

export interface ProxySettingsProps {
  /** The proxy was just switched on (unfold) or off (fold); none when opened with it on. */
  motion: ProxyMotion;
  /** Called once the unfold or fold animation finishes (or immediately under reduced motion). */
  onMotionEnd: () => void;
  proxyTypeValue: string;
  setProxyTypeValue: (value: string) => void;
  proxyHostValue: string;
  setProxyHostValue: (value: string) => void;
  proxyHostInvalid?: boolean;
  proxyPortValue: string;
  setProxyPortValue: (value: string) => void;
  proxyPortInvalid?: boolean;
  proxyUsernameValue: string;
  setProxyUsernameValue: (value: string) => void;
  proxyPasswordSet: boolean;
  password: ReturnType<typeof useProxyPasswordTest>;
}

interface ProxyTestValidation {
  host?: boolean;
  port?: boolean;
  testHost?: boolean;
  testPort?: boolean;
}

function isValidPortValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535;
}

function isValidOptionalProxyPort(value: string): boolean {
  return !value.trim() || isValidPortValue(value);
}

export default function ProxySettings({
  motion,
  onMotionEnd,
  proxyTypeValue,
  setProxyTypeValue,
  proxyHostValue,
  setProxyHostValue,
  proxyHostInvalid = false,
  proxyPortValue,
  setProxyPortValue,
  proxyPortInvalid = false,
  proxyUsernameValue,
  setProxyUsernameValue,
  proxyPasswordSet,
  password,
}: ProxySettingsProps) {
  const { t } = useTranslation();
  const proxyTypeLabelId = useId();
  const hostId = useId();
  const portId = useId();
  const usernameId = useId();
  const passwordId = useId();
  const testHostId = useId();
  const hostRef = useRef<HTMLInputElement>(null);
  const portRef = useRef<HTMLInputElement>(null);
  const testHostRef = useRef<HTMLInputElement>(null);
  const testPortRef = useRef<HTMLInputElement>(null);
  const resultRef = useRef<HTMLParagraphElement>(null);
  const [testValidation, setTestValidation] = useState<ProxyTestValidation>({});
  // Only a test run since the proxy was switched on speaks here; an older
  // result would replay each time the fields appear.
  const [firstRun] = useState(password.proxyTestRun);
  const tested = password.proxyTestRun !== firstRun;
  // The result lands below the fold of a short window; bring it into view.
  useEffect(() => {
    if (tested) resultRef.current?.scrollIntoView({ block: 'nearest' });
  }, [tested, password.proxyTestRun]);
  const {
    proxyPasswordRef,
    syncMountedPasswordInput,
    handlePasswordInputUnmounted,
    discardRevealedProxyPassword,
  } = password;
  useEffect(() => {
    const input = proxyPasswordRef.current;
    syncMountedPasswordInput();
    return () => {
      handlePasswordInputUnmounted(input);
    };
  }, [proxyPasswordRef, syncMountedPasswordInput, handlePasswordInputUnmounted]);
  useEffect(() => {
    if (motion === 'fold') discardRevealedProxyPassword();
  }, [motion, discardRevealedProxyPassword]);
  const revealRef = useRef<HTMLDivElement>(null);
  const finishMotion = useEffectEvent(onMotionEnd);
  // Unfolding, the page scrolls to its very end frame by frame;
  // folding, it follows the shrinking page by itself.
  useEffect(() => {
    const fields = revealRef.current;
    if (motion === 'none' || !fields) return;
    if (prefersReducedMotion()) {
      if (motion === 'unfold') {
        const panel = fields.closest('.settings-panel');
        if (panel) panel.scrollTop = panel.scrollHeight;
      }
      finishMotion();
      return;
    }
    let frame = 0;
    if (motion === 'unfold')
      frame = requestAnimationFrame(function follow() {
        const panel = fields.closest('.settings-panel');
        if (panel) panel.scrollTop = panel.scrollHeight;
        frame = requestAnimationFrame(follow);
      });
    // Only the fields' own animation: one inside them would end it early.
    const end = (event: AnimationEvent) => {
      if (event.target !== fields) return;
      cancelAnimationFrame(frame);
      finishMotion();
    };
    fields.addEventListener('animationend', end);
    return () => {
      cancelAnimationFrame(frame);
      fields.removeEventListener('animationend', end);
    };
  }, [motion]);

  const clearTestError = (field: keyof ProxyTestValidation) => {
    setTestValidation((current) => (current[field] ? { ...current, [field]: false } : current));
  };

  const handleTestProxy = async () => {
    const nextErrors: ProxyTestValidation = {
      host: !proxyHostValue.trim(),
      port: !isValidOptionalProxyPort(proxyPortValue),
      testHost: !password.proxyTestHost.trim(),
      testPort: !isValidPortValue(password.proxyTestPort),
    };
    if (nextErrors.host || nextErrors.port || nextErrors.testHost || nextErrors.testPort) {
      setTestValidation(nextErrors);
      if (nextErrors.host) hostRef.current?.focus();
      else if (nextErrors.port) portRef.current?.focus();
      else if (nextErrors.testHost) testHostRef.current?.focus();
      else if (nextErrors.testPort) testPortRef.current?.focus();
      return;
    }
    setTestValidation({});
    await password.testProxy();
  };

  const isHostInvalid =
    proxyHostInvalid || (Boolean(testValidation.host) && !proxyHostValue.trim());
  const isPortInvalid =
    proxyPortInvalid || (Boolean(testValidation.port) && !isValidOptionalProxyPort(proxyPortValue));

  return (
    <div ref={revealRef} className={`settings-proxy-options is-${motion}`}>
      <div className="settings-option-list settings-proxy-options-inner">
        <div className="settings-option-group">
          <div className="settings-field">
            <span id={proxyTypeLabelId}>{t('settings.proxy.typeLabel')}</span>
            <SegmentedControl
              labelledBy={proxyTypeLabelId}
              value={proxyTypeValue}
              onChange={setProxyTypeValue}
              options={[
                { value: 'socks5', label: 'SOCKS5' },
                { value: 'socks4', label: 'SOCKS4' },
                { value: 'http', label: 'HTTP' },
              ]}
            />
          </div>
        </div>
        <div className="settings-option-group settings-proxy-fields">
          {/* Rows with two inputs are divs, not wrapping labels: a text selection
              dragged out of one input ends in a click on the label, which then
              moves focus to its first input. */}
          <div className="settings-field">
            <label htmlFor={hostId}>{t('settings.proxy.hostLabel')}</label>
            <div className="settings-proxy-address">
              <input
                ref={hostRef}
                id={hostId}
                type="text"
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="off"
                className="settings-proxy-field-grow"
                aria-invalid={isHostInvalid || undefined}
                value={proxyHostValue}
                onChange={(e) => {
                  clearTestError('host');
                  setProxyHostValue(e.target.value);
                }}
                placeholder={t('settings.proxy.hostPlaceholder')}
              />
              <label htmlFor={portId}>{t('settings.proxy.portLabel')}</label>
              <input
                ref={portRef}
                id={portId}
                type="number"
                autoComplete="off"
                className="settings-proxy-field-fixed"
                aria-invalid={isPortInvalid || undefined}
                min={1}
                max={65535}
                placeholder={String(DEFAULT_PROXY_PORT)}
                value={proxyPortValue}
                onChange={(e) => {
                  clearTestError('port');
                  setProxyPortValue(e.target.value);
                }}
              />
            </div>
          </div>
          {isHostInvalid && (
            <p className="settings-hint settings-warning" role="alert">
              {t('settings.proxy.hostRequired')}
            </p>
          )}
          {isPortInvalid && (
            <p className="settings-hint settings-warning" role="alert">
              {t('siteManagerDialog.validation.invalidPort')}
            </p>
          )}
          <div className="settings-field">
            <label htmlFor={usernameId}>{t('settings.proxy.usernameLabel')}</label>
            <div className="settings-proxy-username-control">
              <input
                id={usernameId}
                type="text"
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="off"
                value={proxyUsernameValue}
                onChange={(e) => setProxyUsernameValue(e.target.value)}
              />
              {proxyPasswordSet && !password.proxyPasswordRemoved && (
                <span className="saved-secret-remove-spacer" aria-hidden="true" />
              )}
            </div>
          </div>
          <div className="settings-field">
            <label htmlFor={passwordId}>{t('settings.proxy.passwordLabel')}</label>
            <div className="saved-secret-control">
              <PasswordInput
                id={passwordId}
                ref={password.proxyPasswordRef}
                autoComplete="new-password"
                defaultValue=""
                placeholder={
                  password.proxyPasswordRemoved
                    ? t('siteManagerDialog.secretWillBeRemoved')
                    : proxyPasswordSet
                      ? t('siteManagerDialog.savedSecretPlaceholder')
                      : undefined
                }
                onChange={(e) => password.setProxyPasswordValue(e.target.value)}
                protectedSecret={proxyPasswordSet && !password.proxyPasswordRemoved}
                onRevealSaved={password.revealSavedProxyPassword}
              />
              {proxyPasswordSet && !password.proxyPasswordRemoved && (
                <button
                  type="button"
                  className="btn btn-icon field-icon-btn saved-secret-remove"
                  aria-label={t('settings.proxy.removeSavedPassword')}
                  data-tooltip={t('settings.proxy.removeSavedPassword')}
                  onClick={password.removeSavedProxyPassword}
                >
                  <Icon name="trash" />
                </button>
              )}
            </div>
          </div>
          <div className="settings-field">
            <label htmlFor={testHostId}>{t('settings.proxy.testTargetLabel')}</label>
            <div className="settings-proxy-test-controls">
              <input
                ref={testHostRef}
                id={testHostId}
                type="text"
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="off"
                className="settings-proxy-field-grow"
                aria-invalid={testValidation.testHost || undefined}
                value={password.proxyTestHost}
                onChange={(e) => {
                  clearTestError('testHost');
                  password.setProxyTestHost(e.target.value);
                }}
                placeholder={t('settings.proxy.testTargetHostPlaceholder')}
              />
              <input
                ref={testPortRef}
                type="number"
                autoComplete="off"
                className="settings-proxy-field-fixed"
                aria-label={t('settings.proxy.portLabel')}
                aria-invalid={testValidation.testPort || undefined}
                min={1}
                max={65535}
                value={password.proxyTestPort}
                onChange={(e) => {
                  clearTestError('testPort');
                  password.setProxyTestPort(e.target.value);
                }}
                placeholder={t('settings.proxy.testTargetPortPlaceholder')}
              />
              <button
                type="button"
                className="btn btn-icon settings-proxy-test-btn"
                disabled={password.proxyTestBusy}
                aria-label={
                  password.proxyTestBusy ? t('settings.proxy.testing') : t('settings.proxy.test')
                }
                data-tooltip={
                  password.proxyTestBusy ? t('settings.proxy.testing') : t('settings.proxy.test')
                }
                onClick={handler(handleTestProxy)}
              >
                <Icon name="server" size={14} />
              </button>
            </div>
          </div>
          {testValidation.testHost && (
            <p className="settings-hint settings-warning" role="alert">
              {t('siteManagerDialog.validation.addressRequired')}
            </p>
          )}
          {testValidation.testPort && (
            <p className="settings-hint settings-warning" role="alert">
              {t('siteManagerDialog.validation.invalidPort')}
            </p>
          )}
          {/* Its line is kept while the proxy is on, so a result neither pushes
              the page down nor leaves a gap that closes when it clears. */}
          <p
            key={password.proxyTestRun}
            ref={resultRef}
            className={[
              'settings-hint settings-proxy-test-result',
              password.proxyTestResult === 'ok' ? 'settings-success' : 'settings-warning',
              password.proxyTestStale ? 'is-stale' : '',
            ].join(' ')}
            role={password.proxyTestResult === 'error' ? 'alert' : 'status'}
          >
            {tested && password.proxyTestMessage}
          </p>
        </div>
      </div>
    </div>
  );
}
