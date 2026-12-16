import { reportAsyncFailure } from '../shared/asyncFailure.ts';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Modal, { ModalFooterActions, useInertOverlay } from './Modal.tsx';
import Icon from './Icon.tsx';
import PasswordInput from './PasswordInput.tsx';
import { reportRejection, handler } from '../shared/asyncFailure.ts';
import { commandResultError, friendlyError } from '../shared/errorMessages.ts';
import { hostPlatform } from '../platform/os.ts';

interface VaultUnlockDialogProps {
  onUnlocked: () => void;
  onClose: () => void;
  /**
   * The vault calls this dialog makes, injected rather than read off the
   * global: a shared component has no business knowing how IPC is reached.
   */
  vaultApi: Pick<Window['api']['vault'], 'status' | 'unlock' | 'unlockSystem'>;
}

export default function VaultUnlockDialog({
  onUnlocked,
  onClose,
  vaultApi,
}: VaultUnlockDialogProps) {
  const { t } = useTranslation();
  const passwordId = useId();
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const biometricOverlayRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState('');
  const [passwordInvalid, setPasswordInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [systemUnlock, setSystemUnlock] = useState(false);
  // Windows Hello stands alone: the dialog shows only when Hello is off or
  // did not confirm, for the master password, and steps aside when Hello is
  // asked again.
  const [shown, setShown] = useState(false);

  useEffect(() => {
    let cancelled = false;
    vaultApi
      .status()
      .then((status) => {
        if (cancelled) return;
        // Another request may have unlocked the vault already (or it is not configured):
        // do not prompt again, just continue with the queued retries.
        if (status.configured === false || status.locked === false) {
          onUnlocked();
          return;
        }
        const hello = status.systemUnlockAvailable && status.systemUnlockEnabled;
        setSystemUnlock(hello);
        return hello ? unlockWithSystem() : setShown(true);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        reportAsyncFailure(failure);
        setShown(true);
      });
    return () => {
      cancelled = true;
    };
    // Once, as the dialog is asked for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultApi]);

  const clearPasswordError = () => {
    setError('');
    setPasswordInvalid(false);
  };

  const showPasswordError = (message = '') => {
    setError(message);
    setPasswordInvalid(true);
  };

  const unlock = async () => {
    const password = passwordRef.current?.value || '';
    if (!password) {
      showPasswordError(t('settings.security.enterMasterPassword'));
      passwordRef.current?.focus();
      return;
    }

    setBusy(true);
    clearPasswordError();
    try {
      const result = await vaultApi.unlock(password);
      if (!result.ok) {
        showPasswordError(
          friendlyError(commandResultError(result)) || t('settings.security.failed'),
        );
        passwordRef.current?.focus();
        return;
      }
      if (passwordRef.current) passwordRef.current.value = '';
      onUnlocked();
    } catch (unlockError) {
      showPasswordError(
        (unlockError instanceof Error ? unlockError.message : String(unlockError)) ||
          t('settings.security.failed'),
      );
      passwordRef.current?.focus();
    } finally {
      setBusy(false);
    }
  };

  const unlockWithSystem = async () => {
    setShown(false);
    clearPasswordError();
    let unlocked = false;
    try {
      unlocked = (await vaultApi.unlockSystem()).ok;
    } finally {
      // Cancelled or refused alike: the master password is the way on.
      if (!unlocked) {
        setError(t('securityConfirmation.systemUnlockFailed', { context: hostPlatform() }));
        setShown(true);
      }
    }
    if (unlocked) onUnlocked();
  };

  useInertOverlay(biometricOverlayRef, !shown);

  if (!shown) {
    return (
      <div
        ref={biometricOverlayRef}
        className="modal-overlay"
        style={{ background: 'transparent' }}
        role="presentation"
        aria-busy="true"
      />
    );
  }

  return (
    <Modal
      title={t('settings.security.unlockRequired')}
      onClose={onClose}
      closeDisabled={busy}
      dismissOnBackdrop={false}
      className="modal-vault-unlock"
      footer={
        <ModalFooterActions
          onCancel={onClose}
          onConfirm={handler(unlock)}
          confirmLabel={busy ? t('settings.security.unlocking') : t('settings.security.unlock')}
          cancelDisabled={busy}
          confirmDisabled={busy}
        />
      }
    >
      <p className="settings-hint">{t('settings.security.unlockRequiredHint')}</p>
      <p className="settings-hint">{t('settings.security.lockScope')}</p>
      <div className="vault-unlock-row">
        {systemUnlock && (
          <button
            type="button"
            className="btn btn-icon vault-system-unlock"
            onClick={handler(unlockWithSystem)}
            disabled={busy}
            aria-label={t('settings.security.unlockWithSystem')}
            data-tooltip={t('settings.security.unlockWithSystem')}
          >
            <Icon name="fingerprintPattern" size={16} />
          </button>
        )}
        <div className="settings-field">
          <label htmlFor={passwordId}>{t('settings.security.masterPassword')}</label>
          <PasswordInput
            id={passwordId}
            ref={passwordRef}
            className={passwordInvalid ? 'is-invalid' : ''}
            aria-invalid={passwordInvalid || undefined}
            autoComplete="current-password"
            autoFocus
            onInput={() => {
              if (passwordInvalid) clearPasswordError();
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !busy) reportRejection(unlock());
            }}
          />
        </div>
      </div>
      {error && (
        <p
          className="settings-hint settings-warning vault-unlock-error"
          role={passwordInvalid ? 'alert' : 'status'}
          aria-live={passwordInvalid ? 'assertive' : 'polite'}
        >
          {error}
        </p>
      )}
    </Modal>
  );
}
