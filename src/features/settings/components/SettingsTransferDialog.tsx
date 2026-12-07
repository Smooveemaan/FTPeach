import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Modal, { ModalFooterActions } from '../../../components/Modal.tsx';
import PasswordInput from '../../../components/PasswordInput.tsx';
import type { NoticeMessage } from '../../../hooks/useStatusNotice.ts';
import type { ManagedSite } from '../../../shared/siteContracts.ts';
import type { SettingsTransferOptions } from '../../../platform/api/settings.ts';
import { handler, reportRejection } from '../../../shared/asyncFailure.ts';
import type { ImportWarnings, SettingsTransferModel } from '../useSettingsTransfer.ts';

interface SettingsTransferDialogProps {
  mode: 'import' | 'export';
  transfer: SettingsTransferModel;
  /** The saved bookmarks: an export says how many passwords it would include. */
  sites: readonly ManagedSite[];
  /** What a finished export or import says, for the status line that started it. */
  onDone: (message: NoticeMessage) => void;
  onVaultUnlockRequired: (retry: () => void) => void;
  onClose: () => void;
  /** Which parts start ticked; the Site Manager ticks the manager it belongs to. All stay editable. */
  initialOptions: SettingsTransferOptions;
}

const TEXT = {
  import: {
    title: 'importSettingsDialog.title',
    confirmLabel: 'importSettingsDialog.confirmLabel',
    includeSettings: 'importSettingsDialog.includeSettings',
    includeBookmarks: 'importSettingsDialog.includeBookmarks',
    includeLocalPaths: 'importSettingsDialog.includeLocalPaths',
    includePasswords: 'importSettingsDialog.includePasswords',
    passwordHint: 'importSettingsDialog.passwordHint',
  },
  export: {
    title: 'exportSettingsDialog.title',
    confirmLabel: 'exportSettingsDialog.confirmLabel',
    includeSettings: 'exportSettingsDialog.includeSettings',
    includeBookmarks: 'exportSettingsDialog.includeBookmarks',
    includeLocalPaths: 'exportSettingsDialog.includeLocalPaths',
    includePasswords: 'exportSettingsDialog.includePasswords',
    passwordHint: 'exportSettingsDialog.passwordHint',
  },
} as const;

const PARTS = ['includeSettings', 'includeBookmarks', 'includeLocalPaths'] as const;
/** The same minimum as the master password's; the backend checks it too. */
const MIN_EXPORT_PASSWORD_CHARS = 12;

type Step =
  | { name: 'options' }
  /** Export: bookmarks whose passwords cannot be opened here. */
  | { name: 'unreadable'; names: string[] }
  /** Import: the file has passwords and the user opted to include them; ask for the file password. */
  | { name: 'password' }
  /** Import: done, but some passwords stayed behind. */
  | { name: 'report'; warnings: ImportWarnings };

function NameList({ names }: { names: string[] }) {
  return (
    <ul className="settings-transfer-names">
      {names.map((name, index) => (
        <li key={`${index}:${name}`}>{name}</li>
      ))}
    </ul>
  );
}

/**
 * Chooses what a settings export or import covers, and carries it through:
 * the export's password for the saved passwords, the import's question for
 * the password a file was exported with.
 */
export default function SettingsTransferDialog({
  mode,
  transfer,
  sites,
  onDone,
  onVaultUnlockRequired,
  onClose,
  initialOptions,
}: SettingsTransferDialogProps) {
  const { t } = useTranslation();
  const exportPasswordId = useId();
  const exportConfirmId = useId();
  const importPasswordId = useId();
  const firstPartRef = useRef<HTMLInputElement>(null);
  const exportPasswordRef = useRef<HTMLInputElement>(null);
  const exportConfirmRef = useRef<HTMLInputElement>(null);
  const importPasswordRef = useRef<HTMLInputElement>(null);
  const [options, setOptions] = useState(initialOptions);
  const [step, setStep] = useState<Step>({ name: 'options' });
  const [busy, setBusy] = useState(false);
  const [withSecrets, setWithSecrets] = useState(mode === 'import');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [partsError, setPartsError] = useState(false);
  const [exportPasswordSubmitted, setExportPasswordSubmitted] = useState(false);
  const [importPasswordError, setImportPasswordError] = useState<'required' | 'wrong' | null>(null);
  const [importPasswordFocusTick, setImportPasswordFocusTick] = useState(0);
  useEffect(() => {
    if (!busy && importPasswordFocusTick > 0) {
      importPasswordRef.current?.focus();
    }
  }, [busy, importPasswordFocusTick]);
  // The backend keeps a previewed file until it is imported or let go.
  const stagedRef = useRef(false);
  const unmountedRef = useRef(false);
  const isUnmounted = () => unmountedRef.current;
  const discardImportRef = useRef(transfer.discardImport);
  discardImportRef.current = transfer.discardImport;

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (stagedRef.current) {
        stagedRef.current = false;
        discardImportRef.current();
      }
    };
  }, []);
  const text = TEXT[mode];

  const savedSecrets = sites.reduce(
    (count, site) => count + Number(!!site.hasPassword) + Number(!!site.hasKeyPassphrase),
    0,
  );
  const noSavedSecretsToExport = mode === 'export' && savedSecrets === 0;
  const exportsSecrets =
    mode === 'export' && withSecrets && options.includeBookmarks && savedSecrets > 0;
  const importsSecrets = mode === 'import' && withSecrets && options.includeBookmarks;
  const passwordProblem = !exportsSecrets
    ? null
    : [...password].length < MIN_EXPORT_PASSWORD_CHARS
      ? 'exportSettingsDialog.passwordTooShort'
      : confirmation !== password
        ? 'exportSettingsDialog.passwordMismatch'
        : null;
  const showPasswordProblem = Boolean(
    passwordProblem && (exportPasswordSubmitted || password || confirmation),
  );
  const exportPasswordInvalid =
    showPasswordProblem && passwordProblem === 'exportSettingsDialog.passwordTooShort';
  const exportConfirmInvalid =
    showPasswordProblem && passwordProblem === 'exportSettingsDialog.passwordMismatch';

  const close = () => {
    if (stagedRef.current) {
      stagedRef.current = false;
      transfer.discardImport();
    }
    onClose();
  };

  /** With the saved passwords, a confirmation window asks first. */
  const runExport = async (skipUnreadable: boolean) => {
    if (isUnmounted()) return;
    setBusy(true);
    const outcome = await transfer
      .exportSettings(options, exportsSecrets ? { password, skipUnreadable } : undefined)
      .finally(() => {
        if (!isUnmounted()) setBusy(false);
      });
    if (isUnmounted()) return;
    if (outcome && 'unreadable' in outcome) {
      setStep({ name: 'unreadable', names: outcome.unreadable });
      return;
    }
    if (outcome && 'vaultLocked' in outcome) {
      onVaultUnlockRequired(() => reportRejection(runExport(skipUnreadable)));
      return;
    }
    if (outcome) onDone(outcome.done);
    onClose();
  };

  /** `password` null imports the file without its passwords. */
  const apply = async (filePassword: string | null, closeOnFailure: boolean) => {
    if (isUnmounted()) return;
    setBusy(true);
    setImportPasswordError(null);
    const outcome = await transfer.applyImport(options, filePassword).finally(() => {
      if (!isUnmounted()) setBusy(false);
    });
    if (isUnmounted()) return;
    if (!outcome) {
      // Reported already. A file with passwords stays for another try.
      if (closeOnFailure) close();
      return;
    }
    if ('wrongPassword' in outcome) {
      setImportPasswordError('wrong');
      setImportPasswordFocusTick((tick) => tick + 1);
      return;
    }
    if ('vaultLocked' in outcome) {
      onVaultUnlockRequired(() => reportRejection(apply(filePassword, closeOnFailure)));
      return;
    }
    stagedRef.current = false;
    onDone(outcome.done);
    if (outcome.warnings) setStep({ name: 'report', warnings: outcome.warnings });
    else onClose();
  };

  const startImport = async () => {
    setBusy(true);
    const preview = await transfer.previewImport(options).finally(() => {
      if (!isUnmounted()) setBusy(false);
    });
    if (!preview) {
      if (!isUnmounted()) onClose();
      return;
    }
    if (isUnmounted()) {
      discardImportRef.current();
      return;
    }
    stagedRef.current = true;
    if (preview.hasSecrets && importsSecrets) {
      setPassword('');
      setImportPasswordError(null);
      setStep({ name: 'password' });
    } else {
      await apply(null, true);
    }
  };

  const handleOptionsConfirm = async () => {
    if (PARTS.every((part) => !options[part])) {
      setPartsError(true);
      firstPartRef.current?.focus();
      return;
    }
    if (exportsSecrets && passwordProblem) {
      setExportPasswordSubmitted(true);
      if (passwordProblem === 'exportSettingsDialog.passwordTooShort') {
        exportPasswordRef.current?.focus();
      } else {
        exportConfirmRef.current?.focus();
      }
      return;
    }
    if (mode === 'export') await runExport(false);
    else await startImport();
  };

  const handlePasswordConfirm = async () => {
    if (!password) {
      setImportPasswordError('required');
      importPasswordRef.current?.focus();
      return;
    }
    await apply(password, false);
  };

  const footer = (() => {
    switch (step.name) {
      case 'options':
        return (
          <ModalFooterActions
            onCancel={close}
            onConfirm={handler(handleOptionsConfirm)}
            confirmLabel={t(text.confirmLabel)}
            cancelDisabled={busy}
            confirmDisabled={busy}
          />
        );
      case 'unreadable':
        return (
          <ModalFooterActions
            onCancel={close}
            onConfirm={handler(() => runExport(true))}
            confirmLabel={t('exportSettingsDialog.exportWithoutThem')}
            cancelDisabled={busy}
            confirmDisabled={busy}
          />
        );
      case 'password':
        return (
          <ModalFooterActions
            onCancel={close}
            onConfirm={handler(handlePasswordConfirm)}
            confirmLabel={t('importSettingsDialog.importAction')}
            cancelDisabled={busy}
            confirmDisabled={busy}
          />
        );
      case 'report':
        return (
          <button type="button" className="btn btn-primary" onClick={onClose}>
            {t('common.close')}
          </button>
        );
    }
  })();

  return (
    <Modal
      title={t(text.title)}
      onClose={close}
      closeDisabled={busy}
      className="modal-export-settings"
      footer={footer}
    >
      {step.name === 'options' && (
        <>
          <div className="settings-transfer-parts">
            {PARTS.map((part, index) => (
              <label key={part} className="secure-toggle settings-toggle">
                <input
                  ref={index === 0 ? firstPartRef : undefined}
                  type="checkbox"
                  checked={options[part]}
                  disabled={busy}
                  onChange={(e) => {
                    setPartsError(false);
                    if (part === 'includeBookmarks' && !e.target.checked) {
                      setExportPasswordSubmitted(false);
                    }
                    setOptions((current) => ({ ...current, [part]: e.target.checked }));
                  }}
                />
                {t(text[part])}
              </label>
            ))}
            {partsError && (
              <p className="settings-hint settings-warning" role="alert">
                {t('exportSettingsDialog.selectAtLeastOne')}
              </p>
            )}
          </div>
          <section className="settings-transfer-secrets">
            <label className="secure-toggle settings-toggle">
              <input
                type="checkbox"
                checked={mode === 'export' ? exportsSecrets : importsSecrets}
                disabled={busy || !options.includeBookmarks || noSavedSecretsToExport}
                onChange={(e) => {
                  setWithSecrets(e.target.checked);
                  if (!e.target.checked) setExportPasswordSubmitted(false);
                }}
              />
              {t(text.includePasswords)}
            </label>
            {mode === 'import' ? (
              importsSecrets && <p className="settings-hint">{t(text.passwordHint)}</p>
            ) : noSavedSecretsToExport && options.includeBookmarks ? (
              <p className="settings-hint">{t('exportSettingsDialog.noSavedPasswords')}</p>
            ) : !exportsSecrets ? (
              <p className="settings-hint">{t(text.passwordHint)}</p>
            ) : (
              <>
                <div className="settings-transfer-text">
                  <p className="settings-hint">
                    {t('exportSettingsDialog.passwordsCount', { count: savedSecrets })}
                  </p>
                  <p className="settings-hint settings-caution">
                    {t('exportSettingsDialog.passwordsWarning')}
                  </p>
                </div>
                <div className="vault-password-form">
                  <div className="settings-field">
                    <label htmlFor={exportPasswordId}>
                      {t('exportSettingsDialog.exportPassword')}
                    </label>
                    <PasswordInput
                      id={exportPasswordId}
                      ref={exportPasswordRef}
                      autoComplete="new-password"
                      className={exportPasswordInvalid ? 'is-invalid' : ''}
                      aria-invalid={exportPasswordInvalid || undefined}
                      value={password}
                      disabled={busy}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        setExportPasswordSubmitted(false);
                      }}
                    />
                  </div>
                  <div className="settings-field">
                    <label htmlFor={exportConfirmId}>
                      {t('exportSettingsDialog.confirmExportPassword')}
                    </label>
                    <PasswordInput
                      id={exportConfirmId}
                      ref={exportConfirmRef}
                      autoComplete="new-password"
                      className={exportConfirmInvalid ? 'is-invalid' : ''}
                      aria-invalid={exportConfirmInvalid || undefined}
                      value={confirmation}
                      disabled={busy}
                      onChange={(e) => {
                        setConfirmation(e.target.value);
                        setExportPasswordSubmitted(false);
                      }}
                    />
                  </div>
                </div>
                {showPasswordProblem && passwordProblem && (
                  <p className="settings-hint settings-warning" role="alert">
                    {t(passwordProblem)}
                  </p>
                )}
                <p className="settings-hint">{t('exportSettingsDialog.keysHint')}</p>
              </>
            )}
          </section>
        </>
      )}
      {step.name === 'unreadable' && (
        <>
          <p className="settings-hint settings-warning">{t('exportSettingsDialog.unreadable')}</p>
          <NameList names={step.names} />
        </>
      )}
      {step.name === 'password' && (
        <>
          <p className="settings-hint">{t('importSettingsDialog.filePasswordHint')}</p>
          <div className="vault-password-form">
            <div className="settings-field">
              <label htmlFor={importPasswordId}>{t('importSettingsDialog.filePassword')}</label>
              <PasswordInput
                id={importPasswordId}
                ref={importPasswordRef}
                autoFocus
                autoComplete="off"
                className={importPasswordError ? 'is-invalid' : ''}
                aria-invalid={importPasswordError ? true : undefined}
                value={password}
                disabled={busy}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setImportPasswordError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !busy) reportRejection(handlePasswordConfirm());
                }}
              />
            </div>
          </div>
          {importPasswordError && (
            <p className="settings-hint settings-warning vault-unlock-error" role="alert">
              {t(
                importPasswordError === 'required'
                  ? 'importSettingsDialog.passwordRequired'
                  : 'importSettingsDialog.wrongPassword',
              )}
            </p>
          )}
        </>
      )}
      {step.name === 'report' && (
        <>
          {step.warnings.scopeMismatches.length > 0 && (
            <>
              <p className="settings-hint settings-warning">
                {t('importSettingsDialog.scopeMismatch')}
              </p>
              <NameList names={step.warnings.scopeMismatches} />
            </>
          )}
          {step.warnings.unmatched.length > 0 && (
            <>
              <p className="settings-hint settings-warning">
                {t('importSettingsDialog.unmatched')}
              </p>
              <NameList names={step.warnings.unmatched} />
            </>
          )}
        </>
      )}
    </Modal>
  );
}
