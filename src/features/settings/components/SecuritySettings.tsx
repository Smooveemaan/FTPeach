import { useId } from 'react';
import type { ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { hostPlatform } from '../../../platform/os.ts';
import Icon from '../../../components/Icon.tsx';
import PasswordInput from '../../../components/PasswordInput.tsx';
import { MAX_VAULT_AUTO_LOCK_MINUTES } from '../hooks/useSettingsDraft.ts';
import { masterPasswordStrength, type useVaultSettings } from '../hooks/useVaultSettings.ts';
import NumberStepper from './NumberStepper.tsx';
import { reportRejection, handler } from '../../../shared/asyncFailure.ts';

interface SecuritySettingsProps {
  vault: ReturnType<typeof useVaultSettings>;
  vaultAutoLockValue: string;
  setVaultAutoLockValue: (value: string) => void;
  vaultAutoLockInvalid?: boolean;
  showSecurityConfirmationsValue: boolean;
  strictHostKeyCheckValue: boolean;
  changeShowSecurityConfirmationsValue: (value: boolean) => Promise<void>;
  changeStrictHostKeyCheckValue: (value: boolean) => Promise<void>;
  securityConfirmationPending: boolean;
}

export default function SecuritySettings({
  vault,
  vaultAutoLockValue,
  setVaultAutoLockValue,
  vaultAutoLockInvalid = false,
  showSecurityConfirmationsValue,
  strictHostKeyCheckValue,
  changeShowSecurityConfirmationsValue,
  changeStrictHostKeyCheckValue,
  securityConfirmationPending,
}: SecuritySettingsProps) {
  const { t } = useTranslation();
  const setupPasswordId = useId();
  const setupConfirmId = useId();
  const unlockPasswordId = useId();
  const oldPasswordId = useId();
  const newPasswordId = useId();
  const changeConfirmId = useId();
  const autoLockId = useId();
  const {
    vaultStatus,
    vaultMessage,
    setVaultMessage,
    vaultBusy,
    enablingSystemUnlock,
    unlockVaultWithSystem,
    vaultUnlockInvalid,
    setVaultUnlockInvalid,
    passwordStrength,
    setPasswordStrength,
    changePasswordArmed,
    setChangePasswordArmed,
    strongholdSetupArmed,
    setStrongholdSetupArmed,
    masterPasswordRef,
    masterPasswordConfirmRef,
    oldMasterPasswordRef,
    setupVault,
    unlockVault,
    lockVault,
    changeVaultPassword,
    resetVault,
    selectSystemProtection,
    toggleSystemUnlock,
  } = vault;
  // Switching to system protection moves the secrets out of the vault, which
  // has to be open for that.
  const systemModeLocked = !!vaultStatus?.configured && vaultStatus.locked;

  return (
    <section className="settings-security settings-option-list">
      <div className="settings-option-group">
        <div className="security-mode-list">
          <label
            className="security-mode-option"
            data-tooltip={
              systemModeLocked ? t('settings.security.systemModeUnlockHint') : undefined
            }
          >
            <input
              type="radio"
              name="password-protection-mode"
              checked={vaultStatus?.configured === false && !strongholdSetupArmed}
              disabled={!vaultStatus || vaultBusy || systemModeLocked}
              onChange={() => {
                if (vaultStatus?.configured && !vaultStatus.locked) {
                  reportRejection(selectSystemProtection());
                } else if (vaultStatus?.configured === false) {
                  setStrongholdSetupArmed(false);
                  setVaultMessage('');
                }
              }}
            />
            <span>
              <strong>{t('settings.security.systemMode')}</strong>
              <small>{t('settings.security.systemModeHint', { context: hostPlatform() })}</small>
            </span>
          </label>
          <label className="security-mode-option">
            <input
              type="radio"
              name="password-protection-mode"
              checked={!!vaultStatus?.configured || strongholdSetupArmed}
              disabled={!vaultStatus || vaultBusy}
              onChange={() => {
                if (vaultStatus?.configured === false) {
                  setStrongholdSetupArmed(true);
                  setVaultMessage('');
                }
              }}
            />
            <span>
              <strong>{t('settings.security.strongholdMode')}</strong>
              <small>{t('settings.security.strongholdModeHint')}</small>
            </span>
          </label>
        </div>
        {vaultStatus?.portable && !vaultStatus.configured && (
          <p className="settings-hint">{t('settings.security.portableSystemModeHint')}</p>
        )}
        {!vaultStatus && <p className="settings-hint">{t('settings.security.loading')}</p>}
      </div>
      {!vaultStatus ? null : vaultStatus.damaged ? (
        <div className="settings-danger-zone settings-option-group">
          <p className="settings-hint settings-warning" role="alert">
            {t('settings.security.damaged')}
          </p>
          <button
            type="button"
            className="btn btn-danger"
            onClick={handler(resetVault)}
            disabled={vaultBusy}
          >
            {t('settings.security.startOver')}
          </button>
        </div>
      ) : !vaultStatus.configured && !strongholdSetupArmed ? null : !vaultStatus.configured ? (
        <div className="settings-option-group">
          <p className="settings-hint settings-caution">{t('settings.security.noRecovery')}</p>
          <div className="vault-password-form">
            <div className="settings-field">
              <label htmlFor={setupPasswordId}>{t('settings.security.masterPassword')}</label>
              <PasswordInput
                id={setupPasswordId}
                ref={masterPasswordRef}
                autoComplete="new-password"
                onInput={(event) =>
                  setPasswordStrength(masterPasswordStrength(event.currentTarget.value))
                }
              />
            </div>
            <div className="settings-field">
              <label htmlFor={setupConfirmId}>{t('settings.security.confirmPassword')}</label>
              <PasswordInput
                id={setupConfirmId}
                ref={masterPasswordConfirmRef}
                autoComplete="new-password"
              />
            </div>
          </div>
          {passwordStrength && (
            <p className={`settings-hint password-strength ${passwordStrength}`}>
              {t(`settings.security.strength.${passwordStrength}`)}
            </p>
          )}
          <div className="settings-inline-actions vault-password-actions">
            <button
              type="button"
              className="btn"
              onClick={handler(setupVault)}
              disabled={vaultBusy}
            >
              {vaultBusy ? t('settings.security.settingUp') : t('settings.security.setup')}
            </button>
          </div>
          {vaultMessage && (
            <p className="settings-hint settings-warning" role="alert">
              {vaultMessage}
            </p>
          )}
        </div>
      ) : vaultStatus.locked ? (
        <div className="settings-option-group vault-unlock-group">
          <div className="vault-unlock-row">
            <button
              type="button"
              className="btn btn-icon vault-lock-toggle is-locked"
              disabled={vaultBusy}
              onClick={handler(unlockVault)}
              aria-label={
                vaultBusy ? t('settings.security.unlocking') : t('settings.security.unlock')
              }
              data-tooltip={
                vaultBusy ? t('settings.security.unlocking') : t('settings.security.unlock')
              }
            >
              <Icon name="lock" size={16} />
            </button>
            {vaultStatus.systemUnlockAvailable && vaultStatus.systemUnlockEnabled && (
              <button
                type="button"
                className="btn btn-icon vault-system-unlock"
                disabled={vaultBusy}
                onClick={handler(unlockVaultWithSystem)}
                aria-label={t('settings.security.unlockWithSystem')}
                data-tooltip={t('settings.security.unlockWithSystem')}
              >
                <Icon name="fingerprintPattern" size={16} />
              </button>
            )}
            <div className="settings-field">
              <label htmlFor={unlockPasswordId}>{t('settings.security.masterPassword')}</label>
              <PasswordInput
                id={unlockPasswordId}
                ref={masterPasswordRef}
                className={vaultUnlockInvalid ? 'is-invalid' : ''}
                aria-invalid={vaultUnlockInvalid || undefined}
                autoComplete="current-password"
                autoFocus
                onInput={() => {
                  if (vaultUnlockInvalid) {
                    setVaultUnlockInvalid(false);
                    setVaultMessage('');
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !vaultBusy) reportRejection(unlockVault());
                }}
              />
            </div>
          </div>
          {vaultMessage && (
            <p
              className="settings-hint settings-warning vault-unlock-error"
              role="alert"
              aria-live="assertive"
            >
              {vaultMessage}
            </p>
          )}
        </div>
      ) : (
        <div className="settings-option-group">
          {!changePasswordArmed ? (
            <div className="settings-inline-actions">
              <button
                type="button"
                className="btn btn-icon vault-lock-toggle is-unlocked"
                disabled={vaultBusy}
                onClick={handler(lockVault)}
                aria-label={t('settings.security.lockNow')}
                data-tooltip={t('settings.security.lockNow')}
              >
                <Icon name="lockOpen" size={16} />
              </button>
              <button
                type="button"
                className="btn"
                disabled={vaultBusy}
                onClick={() => setChangePasswordArmed(true)}
              >
                {t('settings.security.changePassword')}
              </button>
            </div>
          ) : (
            <>
              <div className="vault-password-form">
                <div className="settings-field">
                  <label htmlFor={oldPasswordId}>{t('settings.security.oldPassword')}</label>
                  <PasswordInput
                    id={oldPasswordId}
                    ref={oldMasterPasswordRef}
                    autoComplete="current-password"
                    autoFocus
                  />
                </div>
                <div className="settings-field">
                  <label htmlFor={newPasswordId}>{t('settings.security.newPassword')}</label>
                  <PasswordInput
                    id={newPasswordId}
                    ref={masterPasswordRef}
                    autoComplete="new-password"
                    onInput={(event) =>
                      setPasswordStrength(masterPasswordStrength(event.currentTarget.value))
                    }
                  />
                </div>
                <div className="settings-field">
                  <label htmlFor={changeConfirmId}>{t('settings.security.confirmPassword')}</label>
                  <PasswordInput
                    id={changeConfirmId}
                    ref={masterPasswordConfirmRef}
                    autoComplete="new-password"
                  />
                </div>
              </div>
              {passwordStrength && (
                <p className={`settings-hint password-strength ${passwordStrength}`}>
                  {t(`settings.security.strength.${passwordStrength}`)}
                </p>
              )}
              <div className="settings-inline-actions vault-password-actions">
                <button
                  type="button"
                  className="btn"
                  disabled={vaultBusy}
                  onClick={handler(changeVaultPassword)}
                >
                  {t('settings.security.change')}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={vaultBusy}
                  onClick={() => {
                    setChangePasswordArmed(false);
                    setPasswordStrength('');
                  }}
                >
                  {t('common.cancel')}
                </button>
              </div>
            </>
          )}
          {vaultMessage && (
            <p className="settings-hint settings-warning" role="alert">
              {vaultMessage}
            </p>
          )}
        </div>
      )}
      {vaultStatus?.configured && (
        <div className="settings-option-group">
          <label
            className="secure-toggle settings-toggle"
            data-tooltip={
              !vaultStatus.systemUnlockEnabled &&
              vaultStatus.locked &&
              vaultStatus.systemUnlockAvailable
                ? t('settings.security.systemUnlockLockedHint')
                : undefined
            }
          >
            <input
              type="checkbox"
              checked={!!vaultStatus.systemUnlockEnabled}
              disabled={
                vaultBusy ||
                (!vaultStatus.systemUnlockEnabled &&
                  (vaultStatus.locked || !vaultStatus.systemUnlockAvailable))
              }
              onChange={handler(toggleSystemUnlock)}
            />
            {t('settings.security.systemUnlock')}
          </label>
          <p
            className={`settings-hint${enablingSystemUnlock ? ' settings-busy' : ''}`}
            role="status"
          >
            {enablingSystemUnlock ? (
              <>
                {t('settings.security.systemUnlockEnabling', { context: hostPlatform() })}
                <svg className="settings-spinner" viewBox="0 0 16 16" aria-hidden="true">
                  <circle cx="8" cy="8" r="6" />
                </svg>
              </>
            ) : vaultStatus.systemUnlockAvailable ? (
              t('settings.security.systemUnlockHint', { context: hostPlatform() })
            ) : (
              t('settings.security.systemUnavailable')
            )}
          </p>
        </div>
      )}
      {vaultStatus?.configured && (
        <div className="settings-option-group">
          <div className="settings-field">
            <label htmlFor={autoLockId}>{t('settings.security.autoLock')}</label>
            <NumberStepper
              id={autoLockId}
              min={0}
              max={MAX_VAULT_AUTO_LOCK_MINUTES}
              placeholder="0"
              value={vaultAutoLockValue}
              invalid={vaultAutoLockInvalid}
              onChange={setVaultAutoLockValue}
            />
          </div>
          {vaultAutoLockInvalid ? (
            <p className="settings-hint settings-warning" role="alert">
              {t('settings.validation.rangeWithZero', {
                min: 1,
                max: MAX_VAULT_AUTO_LOCK_MINUTES,
              })}
            </p>
          ) : (
            <p className="settings-hint">
              {t('settings.security.autoLockHint', { context: hostPlatform() })}
            </p>
          )}
        </div>
      )}
      <div className="settings-option-group">
        <label className="secure-toggle settings-toggle">
          <input
            type="checkbox"
            checked={showSecurityConfirmationsValue}
            disabled={securityConfirmationPending}
            onChange={handler((event: ChangeEvent<HTMLInputElement>) =>
              changeShowSecurityConfirmationsValue(event.target.checked),
            )}
          />
          <span>{t('settings.security.showConfirmations')}</span>
        </label>
        <p className="settings-hint">{t('settings.security.showConfirmationsHint')}</p>
      </div>
      <div className="settings-option-group">
        <label className="secure-toggle settings-toggle">
          <input
            type="checkbox"
            checked={strictHostKeyCheckValue}
            disabled={securityConfirmationPending}
            onChange={handler((event: ChangeEvent<HTMLInputElement>) =>
              changeStrictHostKeyCheckValue(event.target.checked),
            )}
          />
          <span>{t('settings.security.strictHostKey')}</span>
        </label>
        <p className="settings-hint">{t('settings.security.strictHostKeyHint')}</p>
      </div>
      {vaultStatus?.configured && (
        <div className="settings-danger-zone settings-option-group">
          <button
            type="button"
            className="btn btn-danger"
            onClick={handler(resetVault)}
            disabled={vaultBusy}
          >
            {t('settings.security.reset')}
          </button>
          <p className="settings-hint">{t('settings.security.resetHint')}</p>
        </div>
      )}
    </section>
  );
}
