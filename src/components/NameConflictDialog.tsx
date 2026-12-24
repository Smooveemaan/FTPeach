import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Modal from './Modal.tsx';
import SegmentedControl from './SegmentedControl.tsx';
import { isolate } from '../shared/bidi.ts';
import { formatBytes } from '../shared/format.ts';
import {
  compareConflictFiles,
  type ConflictFileDetails,
  type NameConflictAction,
  type NameConflictDecision,
  type NameConflictKind,
} from '../shared/paneContracts.ts';

type FolderMergeMode = 'mergeSkip' | 'overwriteIfNewer' | 'overwrite';

interface NameConflictDialogProps {
  /** Monotonic id for sequential conflicts so the modal overlay stays mounted without flickering. */
  conflictId?: number | undefined;
  name: string;
  remaining: number;
  kind?: NameConflictKind;
  allowMerge?: boolean;
  remainingIncludesFolders?: boolean;
  source?: ConflictFileDetails | undefined;
  destination?: ConflictFileDetails | undefined;
  resumableBytes?: number | undefined;
  uncertainTimestamp?: boolean | undefined;
  formatDate?: ((value: string | number | null | undefined) => string) | undefined;
  formatExactDate?: ((value: string | number | null | undefined) => string) | undefined;
  onDecision: (decision: NameConflictDecision) => void;
  onClose: () => void;
}

function defaultFormatDate(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function parentFolderOf(fullPath: string | undefined): string {
  if (!fullPath) return '—';
  const trimmed = fullPath.replace(/[\\/]+$/, '');
  const sep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (sep < 0) return fullPath;
  if (sep === 0) return trimmed[0] ?? '/';
  const parent = trimmed.slice(0, sep);
  if (/^[a-z]:$/i.test(parent)) return `${parent}${trimmed[sep]}`;
  return parent;
}

function formatExactBytes(
  bytes: number | null | undefined,
  language: string | undefined,
  byteUnit: string,
): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 1024) return null;
  return `${bytes.toLocaleString(language || undefined)} ${byteUnit}`;
}

function ConflictSidePane({
  label,
  details,
  isFolder,
  isNewer,
  isLarger,
  formatDate,
  formatExactDate,
}: {
  label: string;
  details: ConflictFileDetails | undefined;
  isFolder: boolean;
  isNewer: boolean;
  isLarger: boolean;
  formatDate: (value: string | number | null | undefined) => string;
  formatExactDate: (value: string | number | null | undefined) => string;
}) {
  const { t, i18n } = useTranslation();
  const folderText = parentFolderOf(details?.path);
  const exactBytes = formatExactBytes(details?.size, i18n.language, t('common.units.byte'));
  const hasDate =
    details !== undefined &&
    details.modifiedAt !== undefined &&
    details.modifiedAt !== null &&
    details.modifiedAt !== '';
  const isCoarse = hasDate && details.modifiedAtPrecision === 'coarse';
  const isExact = hasDate && details.modifiedAtPrecision === 'exact';
  const modifiedText = hasDate
    ? isExact
      ? formatExactDate(details.modifiedAt)
      : formatDate(details.modifiedAt)
    : '—';

  return (
    <section className="name-conflict-pane" aria-label={label}>
      <div className="name-conflict-pane-head">
        <span className="name-conflict-pane-title">{label}</span>
        <span className="name-conflict-dir" title={details?.path ?? ''}>
          {folderText === '—' ? '—' : isolate(folderText)}
        </span>
      </div>
      {!isFolder && (
        <div className="name-conflict-facts">
          <div className="name-conflict-fact">
            <span className="name-conflict-value">
              <bdi>{formatBytes(details?.size)}</bdi>
            </span>
            {exactBytes && (
              <span className="name-conflict-subvalue">
                (<bdi>{exactBytes}</bdi>)
              </span>
            )}
            {isLarger && <span className="name-conflict-badge">{t('confirm.conflictLarger')}</span>}
          </div>
          <div className="name-conflict-fact">
            <span className="name-conflict-value">{modifiedText}</span>
            {isCoarse && (
              <span className="name-conflict-subvalue">
                ({t('confirm.conflictApproximateDate')})
              </span>
            )}
            {isNewer && (
              <span className="name-conflict-badge is-newer">{t('confirm.conflictNewer')}</span>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export default function NameConflictDialog({
  conflictId,
  name,
  remaining,
  kind = 'file',
  allowMerge = true,
  remainingIncludesFolders = false,
  source,
  destination,
  resumableBytes,
  uncertainTimestamp = false,
  formatDate = defaultFormatDate,
  formatExactDate = formatDate,
  onDecision,
  onClose,
}: NameConflictDialogProps) {
  const { t } = useTranslation();
  const descriptionId = useId();
  const mergeModeLabelId = useId();
  const [applyToAll, setApplyToAll] = useState(false);
  const [mergeMode, setMergeMode] = useState<FolderMergeMode>('mergeSkip');
  const [submitting, setSubmitting] = useState(false);
  const skipRef = useRef<HTMLButtonElement>(null);
  const previousConflictId = useRef(conflictId);

  useEffect(() => {
    if (previousConflictId.current === conflictId) return;
    previousConflictId.current = conflictId;
    setApplyToAll(false);
    setMergeMode('mergeSkip');
    setSubmitting(false);
    skipRef.current?.focus();
  }, [conflictId]);

  const isFolder = kind === 'folder';
  const canMerge = isFolder && allowMerge;
  const showCompare = Boolean(source || destination);
  const comparison = !isFolder && showCompare ? compareConflictFiles(source, destination) : null;
  const canOfferIfNewer =
    !isFolder &&
    remaining > 0 &&
    Boolean(
      comparison &&
      (comparison.timeRelation === 'sourceNewer' || comparison.timeRelation === 'targetNewer'),
    );
  const canResume = !isFolder && typeof resumableBytes === 'number' && resumableBytes > 0;
  const decide = (action: NameConflictAction) => {
    if (conflictId !== undefined && submitting) return;
    if (conflictId !== undefined) setSubmitting(true);
    onDecision({ action, applyToAll });
  };
  const handleClose = () => {
    if (conflictId !== undefined && submitting) return;
    if (conflictId !== undefined) setSubmitting(true);
    onClose();
  };

  const uncertainReasonKey =
    comparison?.timeRelation === 'ambiguous'
      ? 'confirm.conflictWithinOneSecond'
      : 'confirm.conflictNoExactSeconds';

  const modalClass =
    showCompare || canMerge ? 'modal-confirm modal-confirm-compare' : 'modal-confirm';

  return (
    <Modal
      title={t(isFolder ? 'confirm.mergeFolderTitle' : 'confirm.nameConflictTitle')}
      // Folder prompts keep alertdialog while file prompts keep dialog for ARIA/E2E consistency.
      role={isFolder ? 'alertdialog' : 'dialog'}
      ariaDescribedBy={descriptionId}
      onClose={handleClose}
      dismissOnBackdrop={false}
      className={modalClass}
      initialFocusRef={skipRef}
      footer={
        <>
          <button ref={skipRef} type="button" className="btn" onClick={() => decide('skip')}>
            {t('confirm.skipLabel')}
          </button>
          <button type="button" className="btn" onClick={() => decide('copy')}>
            {t('confirm.createCopyLabel')}
          </button>
          {canResume && (
            <button type="button" className="btn" onClick={() => decide('resume')}>
              {t('confirm.resumeLabel', { size: formatBytes(resumableBytes) })}
            </button>
          )}
          {canOfferIfNewer && (
            <button type="button" className="btn" onClick={() => decide('overwriteIfNewer')}>
              {t('confirm.overwriteIfNewerLabel')}
            </button>
          )}
          {canMerge && (
            <button
              type="button"
              className={mergeMode === 'overwrite' ? 'btn btn-danger' : 'btn'}
              onClick={() => decide(mergeMode)}
            >
              {t('confirm.mergeActionLabel')}
            </button>
          )}
          {!isFolder && (
            <button type="button" className="btn btn-danger" onClick={() => decide('overwrite')}>
              {t('confirm.overwriteLabel')}
            </button>
          )}
        </>
      }
    >
      <p id={descriptionId} className="name-conflict-lead">
        {t(
          isFolder
            ? canMerge
              ? 'confirm.mergeFolder'
              : 'confirm.folderExistsNoMerge'
            : 'confirm.overwriteSingleExists',
          {
            name: isolate(name),
          },
        )}
      </p>
      {showCompare && (
        <div className="name-conflict-split">
          <ConflictSidePane
            label={t('confirm.conflictSource')}
            details={source}
            isFolder={isFolder}
            isNewer={comparison?.timeRelation === 'sourceNewer'}
            isLarger={comparison?.sizeRelation === 'sourceLarger'}
            formatDate={formatDate}
            formatExactDate={formatExactDate}
          />
          <ConflictSidePane
            label={t('confirm.conflictDestination')}
            details={destination}
            isFolder={isFolder}
            isNewer={comparison?.timeRelation === 'targetNewer'}
            isLarger={comparison?.sizeRelation === 'targetLarger'}
            formatDate={formatDate}
            formatExactDate={formatExactDate}
          />
        </div>
      )}
      {!isFolder && uncertainTimestamp && (
        <p className="settings-hint name-conflict-note">{t(uncertainReasonKey)}</p>
      )}
      {canMerge && (
        <div className="name-conflict-merge-group">
          <div className="settings-metric-chips-group">
            <span id={mergeModeLabelId} className="settings-sub-label">
              {t('confirm.mergeModeLabel')}
            </span>
            <SegmentedControl
              labelledBy={mergeModeLabelId}
              value={mergeMode}
              onChange={setMergeMode}
              options={[
                { value: 'mergeSkip', label: t('confirm.mergeModeKeep') },
                { value: 'overwriteIfNewer', label: t('confirm.mergeModeIfNewer') },
                { value: 'overwrite', label: t('confirm.mergeModeOverwrite') },
              ]}
            />
          </div>
          <p className="settings-hint name-conflict-note">{t('confirm.mergeModeHint')}</p>
        </div>
      )}
      {remaining > 0 && (
        <label className="secure-toggle name-conflict-apply-all">
          <input
            type="checkbox"
            checked={applyToAll}
            onChange={(event) => setApplyToAll(event.target.checked)}
          />
          <span>
            {t(
              remainingIncludesFolders
                ? 'confirm.applyToAllRemainingWithFolders'
                : 'confirm.applyToAllRemaining',
            )}
          </span>
        </label>
      )}
    </Modal>
  );
}
