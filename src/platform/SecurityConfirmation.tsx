import { invoke } from '@tauri-apps/api/core';
import { PhysicalSize } from '@tauri-apps/api/dpi';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { changeLanguage, matchSupportedLanguage } from '../i18n/index.ts';
import { useTruncated } from '../hooks/useTruncated.ts';
import Icon from '../components/Icon.tsx';
import { useTooltip } from '../hooks/useTooltip.ts';
import { friendlyError } from '../shared/errorMessages.ts';
import { hostPlatform } from './os.ts';
import '../styles/security-confirmation.css';

type ConfirmationKind =
  | 'revealSiteSecret'
  | 'revealProxyPassword'
  | 'vaultReset'
  | 'vaultStartOver'
  | 'executeLocalFile'
  | 'executeRemoteFile'
  | 'openWithApplication'
  | 'weakenSecuritySettings'
  | 'useSystemProtection'
  | 'transferSecret'
  | 'trustHostKey'
  | 'exportSecrets';

const OPERATION_TRANSLATION_KEYS: Record<ConfirmationKind, string> = {
  revealSiteSecret: 'securityConfirmation.operations.revealSiteSecret',
  revealProxyPassword: 'securityConfirmation.operations.revealProxyPassword',
  vaultReset: 'securityConfirmation.operations.vaultReset',
  vaultStartOver: 'securityConfirmation.operations.vaultStartOver',
  executeLocalFile: 'securityConfirmation.operations.executeLocalFile',
  executeRemoteFile: 'securityConfirmation.operations.executeRemoteFile',
  openWithApplication: 'securityConfirmation.operations.openWithApplication',
  weakenSecuritySettings: 'securityConfirmation.operations.weakenSecuritySettings',
  useSystemProtection: 'securityConfirmation.operations.useSystemProtection',
  transferSecret: 'securityConfirmation.operations.transferSecret',
  exportSecrets: 'securityConfirmation.operations.exportSecrets',
  // The two host-key decisions read differently enough to deserve their own
  // wording, so the key is chosen from the prompt rather than the kind.
  trustHostKey: 'securityConfirmation.operations.trustHostKeyFirst',
};

interface SecretTransfer {
  from: string;
  to: string;
  lessSecure: boolean;
}

interface SecurityChanges {
  showSecurityConfirmations?: boolean | null;
  vaultAutoLockMinutes?: number | null;
  strictHostKeyCheck?: boolean | null;
}

interface HostKeyFingerprints {
  /** The pinned fingerprint, absent on a first connection. */
  expected?: string | null;
  actual: string;
}

interface ConfirmationPrompt {
  interfaceScale?: number;
  scaleFactor?: number;
  kind: ConfirmationKind;
  locale: string;
  target?: string | null;
  localName?: string | null;
  application?: string | null;
  securityChanges?: SecurityChanges | null;
  secretTransfer?: SecretTransfer | null;
  hostKey?: HostKeyFingerprints | null;
  confirmationPhrase?: string | null;
  requiresReauthentication: boolean;
  /** Windows Hello can stand in for the master password. */
  systemUnlock?: boolean;
}

interface SecurityConfirmationProps {
  requestId: string;
}

// Confirmation windows do not hold core:window:allow-close; cancelling via the
// sensitive plugin lets Rust reject the pending request and close this window.
const cancelConfirmationQuietly = (requestId: string) =>
  invoke('plugin:sensitive|respond_sensitive_confirmation', {
    requestId,
    approved: false,
    masterPassword: null,
    useSystemUnlock: false,
  }).catch(() => undefined);

const errorCodeOf = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};

export default function SecurityConfirmation({ requestId }: SecurityConfirmationProps) {
  const { t, i18n } = useTranslation();
  const titleId = useId();
  const descriptionId = useId();
  const [prompt, setPrompt] = useState<ConfirmationPrompt | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [masterPassword, setMasterPassword] = useState('');
  // What the last password attempt ran into: a refusal, or a vault that could not be read.
  const [authenticationError, setAuthenticationError] = useState<string | null>(null);
  // Windows Hello is asked first; the master password field appears when it
  // was cancelled or failed.
  const [helloFailed, setHelloFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const helloAskedRef = useRef(false);
  const contentRef = useRef<HTMLElement>(null);
  const phraseInputRef = useRef<HTMLInputElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const approveButtonRef = useRef<HTMLButtonElement>(null);
  const focusedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    void invoke<ConfirmationPrompt>('plugin:sensitive|sensitive_confirmation_prompt', {
      requestId,
    })
      .then(async (nextPrompt) => {
        const locale = matchSupportedLanguage(nextPrompt.locale) ?? 'en';
        await changeLanguage(locale);
        setPrompt(nextPrompt);
      })
      .catch(() => undefined);
  }, [i18n, requestId]);

  const translationKey = prompt
    ? prompt.kind === 'trustHostKey' && prompt.hostKey?.expected
      ? 'securityConfirmation.operations.trustHostKeyChanged'
      : OPERATION_TRANSLATION_KEYS[prompt.kind]
    : null;
  const title = t('securityConfirmation.title');
  const titleText = prompt ? title : 'FTPeach';
  const [titleRef, titleTruncated] = useTruncated<HTMLSpanElement>([titleText]);
  const cancelLabel = t('common.cancel');
  const approveLabel = translationKey
    ? t(`${translationKey}.approve`, { defaultValue: t('securityConfirmation.allow') })
    : t('securityConfirmation.allow');

  useLayoutEffect(() => {
    if (!prompt || !contentRef.current) return;
    // Windows Hello alone, before this window shows: it appears only when
    // Hello does not confirm, with the master password.
    if (askHelloAtOnce && !helloAskedRef.current) {
      helloAskedRef.current = true;
      void respond(true);
      return;
    }
    let cancelled = false;
    const resizeToContent = async () => {
      await document.fonts.ready;
      const content = contentRef.current;
      if (!content || cancelled) return;
      const titlebar = content.previousElementSibling as HTMLElement | null;
      const actions = content.nextElementSibling as HTMLElement | null;
      const modal = content.parentElement;
      // On Windows WebView2, SetRasterizationScale(1.0) + SetZoomFactor(dpi * scale)
      // updates window.devicePixelRatio asynchronously while the window is hidden.
      // Rust reports the exact monitor scaleFactor and interfaceScale so physical
      // sizing never under-sizes the window before the zoom lands.
      const isMac = hostPlatform() === 'macos';
      const interfaceScale = prompt.interfaceScale ?? 1;
      const dpr = window.devicePixelRatio || 1;
      const pixelScale =
        typeof prompt.scaleFactor === 'number' && prompt.scaleFactor > 0
          ? prompt.scaleFactor * interfaceScale
          : dpr * (isMac ? interfaceScale : 1);
      const availWidth = (window.screen.availWidth * dpr) / pixelScale;
      const availHeight = (window.screen.availHeight * dpr) / pixelScale;
      const size = (width: number, height: number) =>
        new PhysicalSize(
          Math.ceil(
            Math.min(Math.max(isMac ? 400 / interfaceScale : 0, width), availWidth) * pixelScale,
          ),
          Math.ceil(
            Math.min(Math.max(isMac ? 160 / interfaceScale : 0, height), availHeight) * pixelScale,
          ),
        );
      // Match the unlock dialog's 440px width instead of measuring the unzoomed
      // hidden viewport's line length, which inflated confirmations on HiDPI displays.
      const width = Math.ceil(Math.min(440, Math.max(320, availWidth - 48)));
      if (modal) modal.style.width = `${size(width, 170).width / pixelScale}px`;
      await getCurrentWindow().setSize(size(width, Math.max(170, window.innerHeight)));
      // Set by this effect's cleanup, which the compiler does not model.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (cancelled) return;
      // Hidden WebKit windows suspend animation frames before the confirmation is shown.
      setTimeout(() => {
        void (async () => {
          const currentContent = contentRef.current;
          if (!currentContent || cancelled) return;
          // Measure the message and fields, not the space left by the initial window.
          currentContent.style.flex = '0 0 auto';
          const height = Math.ceil(
            (titlebar?.offsetHeight ?? 0) +
              currentContent.scrollHeight +
              (actions?.offsetHeight ?? 0),
          );
          currentContent.style.flex = '';
          const finalSize = size(width, height);
          if (modal) modal.style.height = `${finalSize.height / pixelScale}px`;
          await getCurrentWindow().setSize(finalSize);
          // Set by this effect's cleanup, which the compiler does not model.
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
          if (cancelled) return;
          await invoke('plugin:sensitive|sensitive_confirmation_ready', { requestId }).catch(
            () => undefined,
          );
          if (modal && !isMac) {
            // Once shown on Windows/Linux, let the modal fill the actual viewport so
            // the close button and footer actions stay anchored inside the window.
            modal.style.width = '';
            modal.style.height = '';
          }
        })().catch(() => cancelConfirmationQuietly(requestId));
      });
    };
    void resizeToContent().catch(() => cancelConfirmationQuietly(requestId));
    return () => {
      cancelled = true;
    };
    // `respond` and `askHelloAtOnce` follow `prompt`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authenticationError, helloFailed, prompt, requestId]);

  const useHello = !!prompt?.requiresReauthentication && !!prompt.systemUnlock && !helloFailed;
  // A phrase to type, or weakened protections to read, come first; Hello
  // then answers the Allow button.
  const askHelloAtOnce = useHello && !prompt.confirmationPhrase && !prompt.securityChanges;
  const approvalBlocked =
    !prompt ||
    (!!prompt.confirmationPhrase && confirmation !== prompt.confirmationPhrase) ||
    (prompt.requiresReauthentication && !masterPassword && !useHello);

  // A refusal reads the same whatever caused it; any other failure says what broke.
  const attemptFailure = (error: unknown) => {
    const code = errorCodeOf(error);
    const message = (error as { message?: unknown } | null)?.message;
    return code && code !== 'permissionDenied'
      ? friendlyError({ code, message: typeof message === 'string' ? message : undefined }) ||
          t('settings.security.unlockRefused')
      : t('settings.security.unlockRefused');
  };

  const respond = async (approved: boolean) => {
    if (busy || (approved && approvalBlocked)) return;
    setBusy(true);
    try {
      await invoke('plugin:sensitive|respond_sensitive_confirmation', {
        requestId,
        approved,
        masterPassword: approved && prompt?.requiresReauthentication ? masterPassword : null,
        useSystemUnlock: approved && useHello,
      });
      setMasterPassword('');
    } catch (error) {
      if (approved && prompt?.requiresReauthentication) {
        setMasterPassword('');
        setAttempt((n) => n + 1);
        if (useHello) {
          setHelloFailed(true);
          const code = errorCodeOf(error);
          if (code && code !== 'permissionDenied') {
            setAuthenticationError(attemptFailure(error));
          }
        } else {
          setAuthenticationError(attemptFailure(error));
        }
        setBusy(false);
        return;
      }
      setBusy(false);
    }
  };

  // Windows Hello again, after it did not confirm: the same request, which
  // stays open for the password meanwhile.
  const retryHello = async () => {
    if (busy || (!!prompt?.confirmationPhrase && confirmation !== prompt.confirmationPhrase))
      return;
    setBusy(true);
    setAuthenticationError(null);
    try {
      await invoke('plugin:sensitive|respond_sensitive_confirmation', {
        requestId,
        approved: true,
        masterPassword: null,
        useSystemUnlock: true,
      });
    } catch (error) {
      const code = errorCodeOf(error);
      if (code && code !== 'permissionDenied') {
        setAuthenticationError(attemptFailure(error));
      }
      setAttempt((n) => n + 1);
      setBusy(false);
    }
  };

  const respondRef = useRef(respond);
  respondRef.current = respond;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        void respondRef.current(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Single focus owner once the prompt is ready: inputs first, otherwise the primary action.
  useEffect(() => {
    if (!prompt || busy || askHelloAtOnce) return;
    const focusKey = `${requestId}:${useHello ? 1 : 0}:${attempt}`;
    if (focusedKeyRef.current === focusKey) return;
    focusedKeyRef.current = focusKey;
    if (attempt > 0 && prompt.requiresReauthentication && !useHello) {
      passwordInputRef.current?.focus();
    } else if (prompt.confirmationPhrase) {
      phraseInputRef.current?.focus();
    } else if (prompt.requiresReauthentication && !useHello) {
      passwordInputRef.current?.focus();
    } else {
      approveButtonRef.current?.focus();
    }
  }, [askHelloAtOnce, attempt, busy, prompt, requestId, useHello]);

  useTooltip();

  return (
    // The unlock dialog's markup, so the two look alike.
    <main
      className="modal security-confirmation"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={prompt ? descriptionId : undefined}
    >
      <header className="modal-header" data-tauri-drag-region>
        <span
          ref={titleRef}
          id={titleId}
          className={`modal-title${titleTruncated ? ' truncated' : ''}`}
          data-tauri-drag-region
        >
          {titleText}
        </span>
        <button
          type="button"
          className="modal-close"
          aria-label={prompt ? cancelLabel : t('common.close')}
          disabled={busy}
          onClick={() => void respond(false)}
        >
          <Icon name="windowClose" size={12} />
        </button>
      </header>
      <section ref={contentRef} className="modal-body security-confirmation__content">
        <p id={descriptionId}>
          {translationKey ? t(`${translationKey}.message`, { context: hostPlatform() }) : '…'}
          {prompt?.target && (
            <>
              <br />
              <br />
              {prompt.target}
            </>
          )}
          {prompt?.localName && (
            <>
              <br />
              {t('securityConfirmation.savedAs', { name: prompt.localName })}
            </>
          )}
          {prompt?.application && (
            <>
              <br />
              {t('securityConfirmation.program', { path: prompt.application })}
            </>
          )}
          {prompt?.hostKey && (
            <>
              <br />
              <br />
              {t('securityConfirmation.hostKey.server', { target: prompt.target })}
              {prompt.hostKey.expected && (
                <>
                  <br />
                  {t('securityConfirmation.hostKey.expected', {
                    fingerprint: prompt.hostKey.expected,
                  })}
                </>
              )}
              <br />
              {t('securityConfirmation.hostKey.actual', { fingerprint: prompt.hostKey.actual })}
            </>
          )}
          {prompt?.securityChanges?.strictHostKeyCheck === false && (
            <>
              <br />
              <br />
              {t('securityConfirmation.changes.strictHostKeyOff')}
            </>
          )}
          {prompt?.securityChanges?.showSecurityConfirmations === false && (
            <>
              <br />
              <br />
              {t('securityConfirmation.changes.confirmationsOff')}
            </>
          )}
          {typeof prompt?.securityChanges?.vaultAutoLockMinutes === 'number' && (
            <>
              <br />
              <br />
              {prompt.securityChanges.vaultAutoLockMinutes === 0
                ? t('securityConfirmation.changes.autoLockNever')
                : t('securityConfirmation.changes.autoLockMinutes', {
                    minutes: prompt.securityChanges.vaultAutoLockMinutes,
                  })}
            </>
          )}
          {prompt?.secretTransfer && (
            <>
              {prompt.kind !== 'transferSecret' && (
                <>
                  <br />
                  <br />
                  {t('securityConfirmation.operations.transferSecret.message')}
                </>
              )}
              <br />
              <br />
              {t('securityConfirmation.transferFrom', { recipient: prompt.secretTransfer.from })}
              <br />
              {t('securityConfirmation.transferTo', { recipient: prompt.secretTransfer.to })}
              {prompt.secretTransfer.lessSecure && (
                <>
                  <br />
                  <br />
                  <strong>{t('securityConfirmation.transferLessSecure')}</strong>
                </>
              )}
            </>
          )}
        </p>
        {prompt?.confirmationPhrase && (
          <label className="security-confirmation__confirmation">
            <span>
              {t('securityConfirmation.typeToConfirm', { phrase: prompt.confirmationPhrase })}
            </span>
            <input
              ref={phraseInputRef}
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              placeholder={prompt.confirmationPhrase}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && confirmation === prompt.confirmationPhrase) {
                  void respond(true);
                }
              }}
            />
          </label>
        )}
        {prompt?.requiresReauthentication && !useHello && (
          // Laid out as the unlock dialog in the main window.
          <div className="security-confirmation__password">
            <div className="vault-unlock-row">
              {prompt.systemUnlock && (
                <button
                  type="button"
                  className="btn btn-icon vault-system-unlock"
                  disabled={busy}
                  aria-label={t('settings.security.unlockWithSystem')}
                  data-tooltip={t('settings.security.unlockWithSystem')}
                  onClick={() => void retryHello()}
                >
                  <Icon name="fingerprintPattern" size={16} />
                </button>
              )}
              <label className="settings-field">
                <span>{t('settings.security.masterPassword')}</span>
                <input
                  ref={passwordInputRef}
                  type="password"
                  spellCheck={false}
                  autoCapitalize="off"
                  value={masterPassword}
                  autoComplete="current-password"
                  aria-invalid={!!authenticationError}
                  onChange={(event) => {
                    setMasterPassword(event.target.value);
                    setAuthenticationError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && masterPassword) void respond(true);
                  }}
                />
              </label>
            </div>
            {(authenticationError || helloFailed) && (
              <p
                key={attempt}
                className="settings-hint settings-warning vault-unlock-error"
                role="status"
              >
                {authenticationError ??
                  t('securityConfirmation.systemUnlockFailed', { context: hostPlatform() })}
              </p>
            )}
          </div>
        )}
      </section>
      <footer className="modal-footer">
        <button
          type="button"
          className="btn"
          disabled={!prompt || busy}
          onClick={() => void respond(false)}
        >
          {cancelLabel}
        </button>
        <button
          ref={approveButtonRef}
          type="button"
          className="btn btn-primary"
          disabled={busy || approvalBlocked}
          onClick={() => void respond(true)}
        >
          {approveLabel}
        </button>
      </footer>
    </main>
  );
}
