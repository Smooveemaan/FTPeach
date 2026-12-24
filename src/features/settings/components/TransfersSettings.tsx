import { useId, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import Icon from '../../../components/Icon.tsx';
import type { OpenWithRowError } from '../hooks/useSettingsDraft.ts';
import type {
  OpenWithUploadAction,
  OverwriteAction,
  TransferOverallProgressDetail,
} from '../useSettings.ts';
import NumberStepper from './NumberStepper.tsx';
import SegmentedControl from './SegmentedControl.tsx';
import {
  MAX_TRANSFER_CONCURRENCY,
  MAX_TRANSFER_SPEED_LIMIT_KBPS,
} from '../../../platform/ipcContracts.ts';
import { handler } from '../../../shared/asyncFailure.ts';
import { formatCompactBytesPair, formatDuration, formatSpeed } from '../../../shared/format.ts';
import {
  TRANSFER_OVERALL_PROGRESS_DETAILS,
  toggleTransferOverallProgressDetail,
} from '../../../shared/settingsDefaults.ts';

const OVERALL_PROGRESS_DETAIL_KEY: Record<TransferOverallProgressDetail, string> = {
  count: 'settings.transferOverallProgressDetailCount',
  bytes: 'settings.transferOverallProgressDetailBytes',
  speed: 'settings.transferOverallProgressDetailSpeed',
  remaining: 'settings.transferOverallProgressDetailRemaining',
};

type OverwriteTopMode = 'ask' | 'overwrite' | 'skip';
type OverwriteCondition = 'overwrite' | 'overwriteIfNewer' | 'overwriteIfNewerOrDifferentSize';

const OVERWRITE_HINT_KEY: Record<OverwriteAction, string> = {
  ask: 'settings.overwriteHintAsk',
  skip: 'settings.overwriteHintSkip',
  overwrite: 'settings.overwriteHintAlways',
  overwriteIfNewer: 'settings.overwriteHintIfNewer',
  overwriteIfNewerOrDifferentSize: 'settings.overwriteHintIfNewerOrDifferentSize',
};

const PREVIEW_BYTES = 48 * 1024 * 1024;
const PREVIEW_TOTAL = 151 * 1024 * 1024;
const PREVIEW_SPEED = 490 * 1024;
const PREVIEW_REMAINING_SEC = 292;

interface OpenWithAssociationRow {
  extension: string;
  application: string;
}

interface TransfersSettingsProps {
  concurrencyValue: string;
  setConcurrencyValue: (value: string) => void;
  concurrencyInvalid?: boolean;
  speedLimitValue: string;
  setSpeedLimitValue: (value: string) => void;
  speedLimitInvalid?: boolean;
  notifyValue: boolean;
  setNotifyValue: (value: boolean) => void;
  preserveTimestampsValue: boolean;
  setPreserveTimestampsValue: (value: boolean) => void;
  overwriteActionValue: OverwriteAction;
  setOverwriteActionValue: (value: OverwriteAction) => void;
  openWithUploadActionValue: OpenWithUploadAction;
  setOpenWithUploadActionValue: (value: OpenWithUploadAction) => void;
  showTransferOverallProgressValue: boolean;
  setShowTransferOverallProgressValue: (value: boolean) => void;
  transferOverallProgressDetailsValue: TransferOverallProgressDetail[];
  setTransferOverallProgressDetailsValue: (value: TransferOverallProgressDetail[]) => void;
  compactTransferRowsValue: boolean;
  setCompactTransferRowsValue: (value: boolean) => void;
  preventSleepValue: boolean;
  setPreventSleepValue: (value: boolean) => void;
  openWithAssociationRows: OpenWithAssociationRow[];
  openWithRowErrors?: Record<number, OpenWithRowError>;
  setOpenWithAssociationRows: (
    update: (rows: OpenWithAssociationRow[]) => OpenWithAssociationRow[],
  ) => void;
  /** Hides custom host binary associations in sandboxed Flatpak builds. */
  hideOpenWithAssociations?: boolean;
  /** Native application picker. Injected so this section stays presentational. */
  selectApplication: () => Promise<string | null>;
}

export default function TransfersSettings({
  concurrencyValue,
  setConcurrencyValue,
  concurrencyInvalid = false,
  speedLimitValue,
  setSpeedLimitValue,
  speedLimitInvalid = false,
  notifyValue,
  setNotifyValue,
  preserveTimestampsValue,
  setPreserveTimestampsValue,
  overwriteActionValue,
  setOverwriteActionValue,
  openWithUploadActionValue,
  setOpenWithUploadActionValue,
  showTransferOverallProgressValue,
  setShowTransferOverallProgressValue,
  transferOverallProgressDetailsValue,
  setTransferOverallProgressDetailsValue,
  compactTransferRowsValue,
  setCompactTransferRowsValue,
  preventSleepValue,
  setPreventSleepValue,
  openWithAssociationRows,
  openWithRowErrors = {},
  setOpenWithAssociationRows,
  hideOpenWithAssociations = false,
  selectApplication,
}: TransfersSettingsProps) {
  const { t } = useTranslation();
  const concurrencyId = useId();
  const speedLimitId = useId();
  const overwriteActionLabelId = useId();
  const overwriteConditionLabelId = useId();
  const openWithUploadLabelId = useId();
  const overallProgressDetailsId = useId();
  const isOverwriteMode =
    overwriteActionValue === 'overwrite' ||
    overwriteActionValue === 'overwriteIfNewer' ||
    overwriteActionValue === 'overwriteIfNewerOrDifferentSize';
  const lastOverwriteConditionRef = useRef<OverwriteCondition>(
    isOverwriteMode ? overwriteActionValue : 'overwrite',
  );
  if (isOverwriteMode) {
    lastOverwriteConditionRef.current = overwriteActionValue;
  }
  const overwriteMode: OverwriteTopMode = isOverwriteMode ? 'overwrite' : overwriteActionValue;
  const handleOverwriteModeChange = (mode: OverwriteTopMode) => {
    if (mode === 'overwrite') {
      setOverwriteActionValue(lastOverwriteConditionRef.current);
    } else {
      setOverwriteActionValue(mode);
    }
  };
  const handleOverwriteConditionChange = (condition: OverwriteCondition) => {
    lastOverwriteConditionRef.current = condition;
    setOverwriteActionValue(condition);
  };
  const openWithErrorMessages = useMemo(() => {
    const rows = Object.values(openWithRowErrors);
    if (rows.length === 0) return [];
    const messages: string[] = [];
    if (rows.some((row) => row.extension === 'required' || row.application === 'required')) {
      messages.push(t('settings.openWithAssociations.incomplete'));
    }
    if (rows.some((row) => row.extension === 'invalid')) {
      messages.push(t('settings.openWithAssociations.invalidExtension'));
    }
    if (rows.some((row) => row.extension === 'duplicate')) {
      messages.push(t('settings.openWithAssociations.duplicateExtension'));
    }
    return messages;
  }, [openWithRowErrors, t]);

  const previewStats: { key: TransferOverallProgressDetail; text: string }[] = [];
  if (transferOverallProgressDetailsValue.includes('count')) {
    previewStats.push({ key: 'count', text: '7/8' });
  }
  if (transferOverallProgressDetailsValue.includes('bytes')) {
    previewStats.push({
      key: 'bytes',
      text: formatCompactBytesPair(PREVIEW_BYTES, PREVIEW_TOTAL),
    });
  }
  if (transferOverallProgressDetailsValue.includes('speed')) {
    previewStats.push({ key: 'speed', text: formatSpeed(PREVIEW_SPEED) });
  }
  if (transferOverallProgressDetailsValue.includes('remaining')) {
    previewStats.push({ key: 'remaining', text: formatDuration(PREVIEW_REMAINING_SEC) });
  }

  return (
    <div className="settings-option-list">
      <div className="settings-option-group">
        <div className="settings-field">
          <label htmlFor={concurrencyId}>{t('settings.concurrencyLabel')}</label>
          <NumberStepper
            id={concurrencyId}
            min={0}
            max={MAX_TRANSFER_CONCURRENCY}
            placeholder="0"
            value={concurrencyValue}
            invalid={concurrencyInvalid}
            onChange={setConcurrencyValue}
          />
        </div>
        {concurrencyInvalid ? (
          <p className="settings-hint settings-warning" role="alert">
            {t('settings.validation.rangeWithZero', { min: 1, max: MAX_TRANSFER_CONCURRENCY })}
          </p>
        ) : (
          <p className="settings-hint">{t('settings.concurrencyHint')}</p>
        )}
      </div>
      <div className="settings-option-group">
        <div className="settings-field">
          <label htmlFor={speedLimitId}>{t('settings.speedLimitLabel')}</label>
          <NumberStepper
            id={speedLimitId}
            min={0}
            max={MAX_TRANSFER_SPEED_LIMIT_KBPS}
            placeholder="0"
            value={speedLimitValue}
            invalid={speedLimitInvalid}
            onChange={setSpeedLimitValue}
          />
        </div>
        {speedLimitInvalid ? (
          <p className="settings-hint settings-warning" role="alert">
            {t('settings.validation.rangeWithZero', {
              min: 1,
              max: MAX_TRANSFER_SPEED_LIMIT_KBPS,
            })}
          </p>
        ) : (
          <p className="settings-hint">{t('settings.speedLimitHint')}</p>
        )}
      </div>
      <div className="settings-option-group">
        <label className="secure-toggle settings-toggle">
          <input
            type="checkbox"
            checked={notifyValue}
            onChange={(e) => setNotifyValue(e.target.checked)}
          />
          {t('settings.notifyOnComplete')}
        </label>
        <p className="settings-hint">{t('settings.notifyOnCompleteHint')}</p>
      </div>
      <div className="settings-option-group">
        <div className="settings-field">
          <span id={overwriteActionLabelId}>{t('settings.overwriteActionLabel')}</span>
          <SegmentedControl
            labelledBy={overwriteActionLabelId}
            value={overwriteMode}
            onChange={handleOverwriteModeChange}
            options={[
              { value: 'ask', label: t('settings.overwriteAsk') },
              { value: 'overwrite', label: t('settings.overwriteOverwrite') },
              { value: 'skip', label: t('settings.overwriteSkip') },
            ]}
          />
        </div>
        {isOverwriteMode && (
          <div className="settings-metric-chips-group settings-overwrite-condition">
            <span id={overwriteConditionLabelId} className="settings-sub-label">
              {t('settings.overwriteConditionLabel')}
            </span>
            <SegmentedControl
              labelledBy={overwriteConditionLabelId}
              value={overwriteActionValue}
              onChange={handleOverwriteConditionChange}
              options={[
                { value: 'overwrite', label: t('settings.overwriteAlways') },
                { value: 'overwriteIfNewer', label: t('settings.overwriteIfNewer') },
                {
                  value: 'overwriteIfNewerOrDifferentSize',
                  label: t('settings.overwriteIfNewerOrDifferentSize'),
                },
              ]}
            />
          </div>
        )}
        <p className="settings-hint">{t(OVERWRITE_HINT_KEY[overwriteActionValue])}</p>
      </div>
      <div className="settings-option-group">
        <div className="settings-field">
          <span id={openWithUploadLabelId}>{t('settings.openWithUploadActionLabel')}</span>
          <SegmentedControl
            labelledBy={openWithUploadLabelId}
            value={openWithUploadActionValue}
            onChange={setOpenWithUploadActionValue}
            options={[
              { value: 'ask', label: t('settings.overwriteAsk') },
              { value: 'upload', label: t('settings.openWithUploadUpload') },
            ]}
          />
        </div>
        <p className="settings-hint">{t('settings.openWithUploadActionHint')}</p>
      </div>
      <div className="settings-option-group">
        <label className="secure-toggle settings-toggle">
          <input
            type="checkbox"
            checked={showTransferOverallProgressValue}
            onChange={(e) => setShowTransferOverallProgressValue(e.target.checked)}
          />
          {t('settings.transferOverallProgressShow')}
        </label>
        <p className="settings-hint">{t('settings.transferOverallProgressHint')}</p>
        {showTransferOverallProgressValue && (
          <div className="settings-overall-progress-config">
            <div className="settings-metric-chips-group">
              <span id={overallProgressDetailsId} className="settings-sub-label">
                {t('settings.transferOverallProgressDetailsLabel')}
              </span>
              <div
                className="btn-group settings-segmented"
                role="group"
                aria-labelledby={overallProgressDetailsId}
              >
                {TRANSFER_OVERALL_PROGRESS_DETAILS.map((detail) => {
                  const active = transferOverallProgressDetailsValue.includes(detail);
                  return (
                    <button
                      key={detail}
                      type="button"
                      className={active ? 'btn active' : 'btn'}
                      aria-pressed={active}
                      onClick={() =>
                        setTransferOverallProgressDetailsValue(
                          toggleTransferOverallProgressDetail(
                            transferOverallProgressDetailsValue,
                            detail,
                          ),
                        )
                      }
                    >
                      {t(OVERALL_PROGRESS_DETAIL_KEY[detail])}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="section-panel-header settings-overall-preview" aria-hidden="true">
              <span className="transfer-queue-title">{t('transferQueue.title')}</span>
              <span className="toolbar-divider" />
              <div className="transfer-overall">
                <div className="p-track transfer-overall-track">
                  <div className="p-fill status-progress" style={{ width: '31%' }} />
                </div>
                <span className="transfer-overall-pct">31%</span>
                {previewStats.map(({ key, text }) => (
                  <span key={key} className="transfer-overall-stat">
                    <span className="transfer-overall-sep">·</span>
                    <bdi>{text}</bdi>
                  </span>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
      <div className="settings-option-group">
        <label className="secure-toggle settings-toggle">
          <input
            type="checkbox"
            checked={compactTransferRowsValue}
            onChange={(e) => setCompactTransferRowsValue(e.target.checked)}
          />
          {t('settings.compactTransferRowsShow')}
        </label>
        <p className="settings-hint">{t('settings.compactTransferRowsHint')}</p>
      </div>
      <div className="settings-option-group">
        <label className="secure-toggle settings-toggle">
          <input
            type="checkbox"
            checked={preserveTimestampsValue}
            onChange={(e) => setPreserveTimestampsValue(e.target.checked)}
          />
          {t('settings.preserveTimestamps')}
        </label>
        <p className="settings-hint">{t('settings.preserveTimestampsHint')}</p>
      </div>
      <div className="settings-option-group">
        <label className="secure-toggle settings-toggle">
          <input
            type="checkbox"
            checked={preventSleepValue}
            onChange={(e) => setPreventSleepValue(e.target.checked)}
          />
          {t('settings.preventSleep')}
        </label>
      </div>
      {!hideOpenWithAssociations && (
        <div className="settings-option-group">
          <div className="settings-openwith-heading">
            <span className="settings-group-title">{t('settings.openWithAssociations.title')}</span>
            <button
              type="button"
              className="btn btn-icon settings-openwith-add"
              aria-label={t('settings.openWithAssociations.add')}
              data-tooltip={t('settings.openWithAssociations.add')}
              onClick={() =>
                setOpenWithAssociationRows((current) => [
                  ...current,
                  { extension: '', application: '' },
                ])
              }
            >
              <Icon name="plus" size={14} />
            </button>
          </div>
          <p className="settings-hint">{t('settings.openWithAssociations.hint')}</p>
          {openWithAssociationRows.length > 0 && (
            <div className="settings-openwith-list">
              <div className="settings-openwith-columns" aria-hidden="true">
                <span>{t('settings.openWithAssociations.extension')}</span>
                <span>{t('settings.openWithAssociations.application')}</span>
                <span />
              </div>
              {openWithAssociationRows.map((row, index) => {
                const rowError = openWithRowErrors[index];
                return (
                  <div className="settings-openwith-row" key={index}>
                    <div className="settings-openwith-field settings-openwith-extension">
                      <div className="settings-openwith-extension-input">
                        <span aria-hidden="true">.</span>
                        <input
                          type="text"
                          autoComplete="off"
                          spellCheck={false}
                          autoCapitalize="off"
                          aria-label={t('settings.openWithAssociations.extension')}
                          aria-invalid={rowError?.extension ? true : undefined}
                          placeholder={t('settings.openWithAssociations.extensionPlaceholder')}
                          value={row.extension}
                          onChange={(event) =>
                            setOpenWithAssociationRows((current) =>
                              current.map((item, itemIndex) =>
                                itemIndex === index
                                  ? { ...item, extension: event.target.value }
                                  : item,
                              ),
                            )
                          }
                        />
                      </div>
                    </div>
                    <div className="settings-openwith-field">
                      <input
                        type="text"
                        autoComplete="off"
                        spellCheck={false}
                        autoCapitalize="off"
                        className="settings-openwith-application-input"
                        aria-label={t('settings.openWithAssociations.application')}
                        aria-invalid={rowError?.application ? true : undefined}
                        placeholder={t('settings.openWithAssociations.applicationPlaceholder')}
                        value={row.application}
                        onChange={(event) =>
                          setOpenWithAssociationRows((current) =>
                            current.map((item, itemIndex) =>
                              itemIndex === index
                                ? { ...item, application: event.target.value }
                                : item,
                            ),
                          )
                        }
                      />
                    </div>
                    <div className="settings-openwith-actions">
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon settings-shortcut-icon-btn settings-openwith-browse"
                        aria-label={t('settings.openWithAssociations.browse')}
                        data-tooltip={t('settings.openWithAssociations.browse')}
                        onClick={handler(async () => {
                          const application = await selectApplication();
                          if (application)
                            setOpenWithAssociationRows((current) =>
                              current.map((item, itemIndex) =>
                                itemIndex === index ? { ...item, application } : item,
                              ),
                            );
                        })}
                      >
                        <Icon name="folder" size={14} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon settings-shortcut-icon-btn"
                        aria-label={t('settings.openWithAssociations.remove')}
                        data-tooltip={t('settings.openWithAssociations.remove')}
                        onClick={() =>
                          setOpenWithAssociationRows((current) =>
                            current.filter((_, itemIndex) => itemIndex !== index),
                          )
                        }
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {openWithErrorMessages.map((message) => (
            <p key={message} className="settings-hint settings-warning" role="alert">
              {message}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
