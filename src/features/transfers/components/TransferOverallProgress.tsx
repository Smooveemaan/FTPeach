import { memo, useEffect, useReducer, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import {
  formatBytes,
  formatCompactBytesPair,
  formatDuration,
  formatSpeed,
} from '../../../shared/format.ts';
import type { TransferOverallProgressDetail } from '../../../shared/settingsDefaults.ts';
import { computeOverallTransferProgress } from '../transferProgress.ts';
import {
  getBatchTransferIds,
  getEvictedBatchProgress,
  getTransferRevision,
  hasActiveOpenTransferBatch,
  iterBatchTransferRows,
  subscribeTransfers,
} from '../transferStore.ts';

interface TransferOverallProgressProps {
  details?: readonly TransferOverallProgressDetail[] | undefined;
  getSpeed: (id: string) => number | null;
  subscribeSpeedChanges: (listener: () => void) => () => void;
}

function TransferOverallProgress({
  details = [],
  getSpeed,
  subscribeSpeedChanges,
}: TransferOverallProgressProps) {
  const { t } = useTranslation();
  // Subscribe to progress updates here instead of in TransferQueue so byte-only
  // ticks never force the queue list to re-sort or re-render.
  useSyncExternalStore(subscribeTransfers, getTransferRevision);
  const [, bumpSpeed] = useReducer((n: number) => n + 1, 0);
  useEffect(() => subscribeSpeedChanges(bumpSpeed), [subscribeSpeedChanges]);

  const progress = computeOverallTransferProgress(iterBatchTransferRows(), {
    batchIds: getBatchTransferIds(),
    evictedDone: getEvictedBatchProgress(),
    getSpeed,
    hasActiveOpenBatch: hasActiveOpenTransferBatch(),
  });
  if (!progress) return null;

  const fillStatusClass =
    progress.state === 'paused'
      ? 'status-paused'
      : progress.state === 'cancelling'
        ? 'status-cancelling'
        : 'status-progress';

  // Before any bytes have moved, an unknown total (e.g. scanning a folder or
  // waiting for the first backend packet) stays at 0% instead of sweeping an
  // indeterminate bar that resets to 0% as soon as the size arrives.
  const displayPercent = progress.percent ?? (progress.bytes === 0 ? 0 : null);

  let bytesText: string | null = null;
  if (progress.total !== null && progress.total > 0) {
    bytesText = formatCompactBytesPair(progress.bytes, progress.total);
  } else if (progress.bytes > 0) {
    bytesText = formatBytes(progress.bytes);
  }

  const countText = progress.totalCount > 1 ? `${progress.doneCount}/${progress.totalCount}` : null;
  const speedText = progress.speed !== null ? formatSpeed(progress.speed) : null;
  const remainText = progress.remaining !== null ? formatDuration(progress.remaining) : null;

  const summaryParts = [
    displayPercent !== null ? `${displayPercent}%` : null,
    countText,
    bytesText,
    speedText,
    remainText,
  ].filter((part): part is string => part !== null);
  const tooltip = summaryParts.length > 0 ? summaryParts.join(' · ') : undefined;

  let hasLeadingText = displayPercent !== null;
  const stat = (key: string, className: string, text: string | null) => {
    if (text === null) return null;
    const needsSep = hasLeadingText;
    hasLeadingText = true;
    return (
      <span key={key} className={`transfer-overall-stat ${className}`}>
        {needsSep && (
          <span className="transfer-overall-sep" aria-hidden="true">
            ·
          </span>
        )}
        <bdi>{text}</bdi>
      </span>
    );
  };

  return (
    <>
      <span className="toolbar-divider" aria-hidden="true" />
      <div
        className="transfer-overall"
        data-state={progress.state}
        data-indeterminate={displayPercent === null ? 'true' : undefined}
        data-tooltip={tooltip}
      >
        <div
          className="p-track transfer-overall-track"
          role="progressbar"
          aria-label={t('transferQueue.columns.progress')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={displayPercent ?? undefined}
        >
          <div
            key={displayPercent === null ? 'indeterminate' : 'determinate'}
            className={`p-fill ${fillStatusClass}${displayPercent === null ? ' is-indeterminate' : ''}`}
            style={
              displayPercent === null
                ? undefined
                : { transform: `scaleX(${Math.max(0, Math.min(1, displayPercent / 100))})` }
            }
          />
        </div>
        {displayPercent !== null && <span className="transfer-overall-pct">{displayPercent}%</span>}
        {details.includes('count') && stat('count', 'is-count', countText)}
        {details.includes('bytes') && stat('bytes', 'is-bytes', bytesText)}
        {details.includes('speed') && stat('speed', 'is-speed', speedText)}
        {details.includes('remaining') && stat('remain', 'is-remain', remainText)}
      </div>
    </>
  );
}

export default memo(TransferOverallProgress);
