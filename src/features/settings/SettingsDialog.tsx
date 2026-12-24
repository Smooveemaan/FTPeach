import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Modal, { ModalFooterActions } from '../../components/Modal.tsx';
import StatusStripMessage from '../../components/StatusStripMessage.tsx';
import UnsavedChangesDialog from '../../components/UnsavedChangesDialog.tsx';
import { api } from '../../platform/api/index.ts';
import { useIsFlatpak } from '../../platform/useIsFlatpak.ts';
import type { UpdaterStatus } from '../../platform/ipcContracts.ts';
import type { PaneOrientation, SettingsPatch } from './useSettings.ts';
import { useLogTimeFormatter } from './dateFormat.ts';
import { useSettingsDraft } from './hooks/useSettingsDraft.ts';
import type {
  SaveSettings,
  SettingsDraftValues,
  SettingsValidationErrors,
} from './hooks/useSettingsDraft.ts';
import { useVaultSettings } from './hooks/useVaultSettings.ts';
import { useProxyPasswordTest } from './hooks/useProxyPasswordTest.ts';
import SettingsNav, {
  buildSettingsCategories,
  type CategoryKey,
} from './components/SettingsNav.tsx';

export type SettingsCategoryId = CategoryKey;
import ConnectionSettings from './components/ConnectionSettings.tsx';
import TransfersSettings from './components/TransfersSettings.tsx';
import InterfaceSettings from './components/InterfaceSettings.tsx';
import ShortcutsSettings from './components/ShortcutsSettings.tsx';
import SecuritySettings from './components/SecuritySettings.tsx';
import UpdatesSettings from './components/UpdatesSettings.tsx';
import LoggingSettings from './components/LoggingSettings.tsx';

export interface SettingsDialogProps extends SettingsDraftValues {
  proxyPasswordSet: boolean;
  paneOrientation: PaneOrientation;
  updateStatus: UpdaterStatus | null;
  checkForUpdates: () => unknown;
  onExportDiagnostics: () => Promise<{ ok?: boolean; canceled?: boolean }>;
  initialCategory?: SettingsCategoryId | undefined;
  narrow: boolean;
  onPreview: (patch: SettingsPatch) => unknown;
  onSave: SaveSettings;
  onClose: () => unknown;
  onVaultUnlockRequired: (retry: () => void) => void;
  /** A vault reset went through, and with it every secret shown here as saved. */
  onVaultReset: () => unknown;
}

export default function SettingsDialog({
  proxyPasswordSet,
  paneOrientation,
  updateStatus,
  checkForUpdates,
  onExportDiagnostics,
  initialCategory,
  narrow,
  onPreview,
  onSave,
  onClose,
  onVaultUnlockRequired,
  onVaultReset,
  ...draftValues
}: SettingsDialogProps) {
  const { t } = useTranslation();
  const formatLogTime = useLogTimeFormatter();
  const isFlatpak = useIsFlatpak();
  const hideUpdates = updateStatus?.state === 'store-managed';
  const CATEGORIES = useMemo(
    () => buildSettingsCategories(t).filter((item) => !hideUpdates || item.key !== 'updates'),
    [t, hideUpdates],
  );
  const [category, setCategory] = useState<CategoryKey>(() =>
    initialCategory && CATEGORIES.some((item) => item.key === initialCategory)
      ? initialCategory
      : CATEGORIES[0]!.key,
  );
  const [validationFocusTick, setValidationFocusTick] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const focusPanel = () => {
    const panel = panelRef.current;
    if (!panel) return;
    const first = Array.from(
      panel.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]'),
    ).find(
      (element) =>
        element.tabIndex >= 0 &&
        !element.matches(':disabled') &&
        !element.closest('[inert]') &&
        element.getClientRects().length > 0 &&
        getComputedStyle(element).visibility === 'visible',
    );
    (first ?? panel).focus();
  };

  useEffect(() => {
    if (validationFocusTick === 0) return;
    panelRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [validationFocusTick]);

  const draft = useSettingsDraft({
    ...draftValues,
    onPreview,
    onSave,
    onClose,
    onVaultUnlockRequired,
  });
  const vault = useVaultSettings(onVaultReset);
  const proxyPassword = useProxyPasswordTest({
    proxyTypeValue: draft.proxyTypeValue,
    proxyHostValue: draft.proxyHostValue,
    proxyPortValue: draft.proxyPortValue,
    proxyUsernameValue: draft.proxyUsernameValue,
  });

  const hasPasswordChanges = proxyPassword.proxyPasswordDirty || proxyPassword.proxyPasswordRemoved;
  const hasUnsavedChanges = draft.hasUnsavedChanges || hasPasswordChanges;
  const saveDisabled = vault.vaultBusy || draft.saving;
  const requestClose = () => draft.requestClose(vault.vaultBusy, hasPasswordChanges);
  const handleCancel = () => {
    if (vault.vaultBusy || draft.saving) return;
    draft.discardChanges();
    proxyPassword.resetProxyPassword();
  };
  const focusInvalidCategory = (errors: SettingsValidationErrors) => {
    const hasConnectionErrors = errors.timeout || errors.proxyHost || errors.proxyPort;
    const hasTransfersErrors =
      errors.concurrency || errors.speedLimit || Object.keys(errors.openWith).length > 0;
    const hasSecurityErrors = errors.vaultAutoLock;
    if (
      (category === 'connection' && hasConnectionErrors) ||
      (category === 'transfers' && hasTransfersErrors) ||
      (category === 'security' && hasSecurityErrors)
    ) {
      setValidationFocusTick((tick) => tick + 1);
      return;
    }
    if (hasConnectionErrors) setCategory('connection');
    else if (hasTransfersErrors) setCategory('transfers');
    else if (hasSecurityErrors) setCategory('security');
    setValidationFocusTick((tick) => tick + 1);
  };
  const handleSave = (closeAfter = false) => {
    void draft.handleSave(vault.vaultBusy, proxyPassword.buildPasswordPatch(), {
      closeAfter,
      vaultConfigured: Boolean(vault.vaultStatus?.configured),
      onSaved: proxyPassword.resetProxyPassword,
      onValidationError: focusInvalidCategory,
    });
  };

  return (
    <>
      <Modal
        title={t('settings.title')}
        onClose={requestClose}
        className={`modal-settings ${narrow ? 'narrow' : ''}`}
        footer={
          hasUnsavedChanges ? (
            <ModalFooterActions
              onCancel={handleCancel}
              onConfirm={() => handleSave(false)}
              confirmLabel={t('common.save')}
              cancelDisabled={vault.vaultBusy || draft.saving}
              confirmDisabled={saveDisabled}
            />
          ) : (
            <button
              type="button"
              className="btn"
              onClick={requestClose}
              disabled={vault.vaultBusy || draft.saving}
            >
              {t('common.close')}
            </button>
          )
        }
      >
        <div className="settings-layout">
          <SettingsNav
            categories={CATEGORIES}
            category={category}
            onSelectCategory={setCategory}
            onEnterPanel={focusPanel}
            narrow={narrow}
            remeasureKey={draft.languageValue}
          />

          <div className="settings-panel-area">
            <div className="settings-panel" ref={panelRef} tabIndex={-1}>
              {category === 'connection' && (
                <ConnectionSettings
                  timeoutValue={draft.timeoutValue}
                  setTimeoutValue={draft.setTimeoutValue}
                  timeoutInvalid={draft.validationErrors.timeout}
                  saveSessionOnExitValue={draft.saveSessionOnExitValue}
                  setSaveSessionOnExitValue={draft.setSaveSessionOnExitValue}
                  autoReconnectTabsValue={draft.autoReconnectTabsValue}
                  setAutoReconnectTabsValue={draft.setAutoReconnectTabsValue}
                  ftpActiveModeValue={draft.ftpActiveModeValue}
                  setFtpActiveModeValue={draft.setFtpActiveModeValue}
                  proxyEnabledValue={draft.proxyEnabledValue}
                  setProxyEnabledValue={draft.setProxyEnabledValue}
                  proxyTypeValue={draft.proxyTypeValue}
                  setProxyTypeValue={draft.setProxyTypeValue}
                  proxyHostValue={draft.proxyHostValue}
                  setProxyHostValue={draft.setProxyHostValue}
                  proxyHostInvalid={draft.validationErrors.proxyHost}
                  proxyPortValue={draft.proxyPortValue}
                  setProxyPortValue={draft.setProxyPortValue}
                  proxyPortInvalid={draft.validationErrors.proxyPort}
                  proxyUsernameValue={draft.proxyUsernameValue}
                  setProxyUsernameValue={draft.setProxyUsernameValue}
                  proxyPasswordSet={proxyPasswordSet}
                  password={proxyPassword}
                />
              )}

              {category === 'transfers' && (
                <TransfersSettings
                  concurrencyValue={draft.concurrencyValue}
                  setConcurrencyValue={draft.setConcurrencyValue}
                  concurrencyInvalid={draft.validationErrors.concurrency}
                  speedLimitValue={draft.speedLimitValue}
                  setSpeedLimitValue={draft.setSpeedLimitValue}
                  speedLimitInvalid={draft.validationErrors.speedLimit}
                  notifyValue={draft.notifyValue}
                  setNotifyValue={draft.setNotifyValue}
                  preserveTimestampsValue={draft.preserveTimestampsValue}
                  setPreserveTimestampsValue={draft.setPreserveTimestampsValue}
                  overwriteActionValue={draft.overwriteActionValue}
                  setOverwriteActionValue={draft.setOverwriteActionValue}
                  openWithUploadActionValue={draft.openWithUploadActionValue}
                  setOpenWithUploadActionValue={draft.setOpenWithUploadActionValue}
                  showTransferOverallProgressValue={draft.showTransferOverallProgressValue}
                  setShowTransferOverallProgressValue={draft.setShowTransferOverallProgressValue}
                  transferOverallProgressDetailsValue={draft.transferOverallProgressDetailsValue}
                  setTransferOverallProgressDetailsValue={
                    draft.setTransferOverallProgressDetailsValue
                  }
                  compactTransferRowsValue={draft.compactTransferRowsValue}
                  setCompactTransferRowsValue={draft.setCompactTransferRowsValue}
                  preventSleepValue={draft.preventSleepValue}
                  setPreventSleepValue={draft.setPreventSleepValue}
                  openWithAssociationRows={draft.openWithAssociationRows}
                  openWithRowErrors={draft.validationErrors.openWith}
                  setOpenWithAssociationRows={draft.setOpenWithAssociationRows}
                  hideOpenWithAssociations={isFlatpak}
                  selectApplication={() => api.fsLocal.selectApplication()}
                />
              )}

              {category === 'interface' && (
                <InterfaceSettings
                  colorSchemeValue={draft.colorSchemeValue}
                  setColorSchemeValue={draft.setColorSchemeValue}
                  themeValue={draft.themeValue}
                  setThemeValue={draft.setThemeValue}
                  languageValue={draft.languageValue}
                  setLanguageValue={draft.setLanguageValue}
                  interfaceScaleValue={draft.interfaceScaleValue}
                  setInterfaceScaleValue={draft.setInterfaceScaleValue}
                  fileListScaleValue={draft.fileListScaleValue}
                  setFileListScaleValue={draft.setFileListScaleValue}
                  terminalFontSizeValue={draft.terminalFontSizeValue}
                  setTerminalFontSizeValue={draft.setTerminalFontSizeValue}
                  dateFormatValue={draft.dateFormatValue}
                  setDateFormatValue={draft.setDateFormatValue}
                  defaultLocalPathValue={draft.defaultLocalPathValue}
                  setDefaultLocalPathValue={draft.setDefaultLocalPathValue}
                  showHiddenFilesValue={draft.showHiddenFilesValue}
                  setShowHiddenFilesValue={draft.setShowHiddenFilesValue}
                  foldersFirstValue={draft.foldersFirstValue}
                  setFoldersFirstValue={draft.setFoldersFirstValue}
                  coloredTabsValue={draft.coloredTabsValue}
                  setColoredTabsValue={draft.setColoredTabsValue}
                  minimizeToTrayValue={draft.minimizeToTrayValue}
                  setMinimizeToTrayValue={draft.setMinimizeToTrayValue}
                  closeToTrayValue={draft.closeToTrayValue}
                  setCloseToTrayValue={draft.setCloseToTrayValue}
                  showMenuBarIconValue={draft.showMenuBarIconValue}
                  setShowMenuBarIconValue={draft.setShowMenuBarIconValue}
                  selectDirectory={() => api.fsLocal.selectDir()}
                />
              )}

              {category === 'shortcuts' && (
                <ShortcutsSettings
                  shortcutOverridesValue={draft.shortcutOverridesValue}
                  setShortcutOverridesValue={draft.setShortcutOverridesValue}
                  paneOrientation={paneOrientation}
                />
              )}

              {!hideUpdates && category === 'updates' && (
                <UpdatesSettings
                  autoCheckUpdatesValue={draft.autoCheckUpdatesValue}
                  setAutoCheckUpdatesValue={draft.setAutoCheckUpdatesValue}
                  updateStatus={updateStatus}
                  checkForUpdates={checkForUpdates}
                />
              )}

              {category === 'logging' && (
                <LoggingSettings
                  logEnabledValue={draft.logEnabledValue}
                  setLogEnabledValue={draft.setLogEnabledValue}
                  logShowTimestampsValue={draft.logShowTimestampsValue}
                  setLogShowTimestampsValue={draft.setLogShowTimestampsValue}
                  logToFileValue={draft.logToFileValue}
                  setLogToFileValue={draft.setLogToFileValue}
                  extendedLoggingValue={draft.extendedLoggingValue}
                  setExtendedLoggingValue={draft.setExtendedLoggingValue}
                  extendedLoggingUntil={draft.extendedLoggingUntil}
                  logFolderValue={draft.logFolderValue}
                  setLogFolderValue={draft.setLogFolderValue}
                  selectDirectory={() => api.fsLocal.selectDir()}
                  onOpenLogFolder={() => api.log.openFolder(draft.logFolderValue)}
                  onExportDiagnostics={onExportDiagnostics}
                />
              )}
              {category === 'security' && (
                <SecuritySettings
                  vault={vault}
                  vaultAutoLockValue={draft.vaultAutoLockValue}
                  setVaultAutoLockValue={draft.setVaultAutoLockValue}
                  vaultAutoLockInvalid={draft.validationErrors.vaultAutoLock}
                  showSecurityConfirmationsValue={draft.showSecurityConfirmationsValue}
                  strictHostKeyCheckValue={draft.strictHostKeyCheckValue}
                  changeStrictHostKeyCheckValue={draft.changeStrictHostKeyCheckValue}
                  changeShowSecurityConfirmationsValue={draft.changeShowSecurityConfirmationsValue}
                  securityConfirmationPending={draft.securityConfirmationPending}
                />
              )}
            </div>
            {draft.saveErrors.length > 0 && (
              <StatusStripMessage
                items={draft.saveErrors}
                formatTime={formatLogTime.clock}
                onDismiss={() => draft.dismissSaveError()}
                onDismissItem={draft.dismissSaveError}
              />
            )}
          </div>
        </div>
      </Modal>

      {draft.confirmCloseArmed && (
        <UnsavedChangesDialog
          message={t('settings.unsavedChangesMessage')}
          saveDisabled={saveDisabled}
          onCancel={() => draft.setConfirmCloseArmed(false)}
          onDiscard={() => {
            proxyPassword.resetProxyPassword();
            draft.discardAndClose();
          }}
          onSave={() => {
            draft.setConfirmCloseArmed(false);
            handleSave(true);
          }}
        />
      )}
    </>
  );
}
