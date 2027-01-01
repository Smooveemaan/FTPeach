import type { ReactNode } from 'react';
import { hostPlatform } from '../../../platform/os.ts';
import { memo, useCallback, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { formatBytes, formatSpeed, formatDuration } from '../../../shared/format.ts';
import { isolate } from '../../../shared/bidi.ts';
import { friendlyError } from '../../../shared/errorMessages.ts';
import { fileIconName } from '../../../shared/fileIcons.ts';
import Icon from '../../../components/Icon.tsx';
import { useTruncated } from '../../../hooks/useTruncated.ts';
import { useLogTimeFormatter } from '../../settings/index.ts';
import type { SpeedSamples } from '../transferSpeed.ts';
import {
  canPauseTransfer,
  canRetryTransfer,
  getTransferRow,
  subscribeTransferRow,
  type TransferRow,
} from '../transferStore.ts';
import type { ReorderableColumnKey } from '../transferColumns.ts';
import {
  STATUS_LABEL_KEY,
  PROGRESS_LABEL_KEY,
  DIR_ICON,
  DIR_TITLE_KEY,
  pauseUnsupportedKey,
  transferRoute,
  transferFilePath,
  transferDisplayName,
  transferRoutePlaces,
  transferRouteTooltip,
} from '../transferPresentation.ts';

interface TransferItemRowProps {
  item: TransferRow;
  compact?: boolean | undefined;
  rowHeight?: number | undefined;
  rowIndex?: number | undefined;
  alt?: boolean | undefined;
  /** The name a connection's server goes by, including one already closed. */
  connectionLabel: (connectionId: string) => string;
  columnOrder: readonly ReorderableColumnKey[];
  gridTemplateColumns: string;
  minWidth?: number | undefined;
  speedSamples?: SpeedSamples | undefined;
  measuredSpeed?: number | null | undefined;
  onRetry: (id: string) => void;
  onPause: (id: string) => void;
  onStop: (id: string) => void;
  onRemove?: ((id: string) => void) | undefined;
}

interface LiveTransferItemRowProps extends Omit<
  TransferItemRowProps,
  'speedSamples' | 'measuredSpeed'
> {
  subscribeSpeed: (id: string, listener: () => void) => () => void;
  getSpeed: (id: string) => number | null;
}

function RouteEndpoint({ name }: { name: string }) {
  const [nameRef, nameTruncated] = useTruncated<HTMLElement>([name]);
  return (
    <bdi ref={nameRef} className={`t-route-name${nameTruncated ? ' truncated' : ''}`}>
      {name}
    </bdi>
  );
}

function TransferItemRow({
  item,
  compact = false,
  rowHeight,
  rowIndex,
  alt,
  connectionLabel,
  columnOrder,
  gridTemplateColumns,
  minWidth,
  speedSamples,
  measuredSpeed,
  onRetry,
  onPause,
  onStop,
  onRemove,
}: TransferItemRowProps) {
  const { t } = useTranslation();
  const formatLogTime = useLogTimeFormatter();
  const isDirectory = item.direction === 'recursive' || (item.dragOut && item.isDirectory);
  const route = transferRoute(item);
  const moving = item.direction === 'recursive' && item.intent.moving;
  const fullPath = transferFilePath(item);
  const displayName = transferDisplayName(item);
  const total = item.total ?? 0;
  const hasTotal = total > 0;
  const percent =
    item.status === 'done'
      ? 100
      : hasTotal
        ? Math.min(100, Math.round((item.bytes / total) * 100))
        : item.status === 'stopped'
          ? 0
          : null;
  const showBar =
    (hasTotal || item.status === 'done' || item.status === 'stopped') && item.status !== 'error';
  const pauseUnsupported = pauseUnsupportedKey(item);
  const retryUnsupported = !canRetryTransfer(item);
  const speed =
    measuredSpeed !== undefined
      ? measuredSpeed
      : item.status === 'progress'
        ? (speedSamples?.[item.id]?.speed ?? null)
        : null;
  const remaining =
    item.status === 'progress' && hasTotal && speed && speed > 0
      ? (total - item.bytes) / speed
      : null;
  const waitingForServer = item.status === 'progress' && Boolean(item.waiting);
  const finishedTime =
    (item.status === 'done' || item.status === 'error' || item.status === 'stopped') &&
    item.finishedAt !== undefined
      ? formatLogTime.clock(item.finishedAt)
      : null;
  const subText =
    item.status === 'error' && item.errorMessage
      ? item.errorMessage
      : item.status === 'stopped'
        ? item.errorCode === 'stagingLeft'
          ? friendlyError({ code: item.errorCode, message: item.errorMessage })
          : t('transferQueue.cancelledByUser')
        : (item.status === 'progress' || item.status === 'queued') && item.currentFile
          ? `${item.currentFile.number}/${item.currentFile.count} ${item.currentFile.path}`
          : waitingForServer
            ? t('transferQueue.waitingForServer')
            : null;
  const statusLabel = t(
    waitingForServer
      ? 'transferQueue.status.waiting'
      : item.status === 'progress'
        ? moving
          ? 'dragMove.moveMode'
          : PROGRESS_LABEL_KEY[route]
        : STATUS_LABEL_KEY[item.status],
  );
  const isolatedSub = subText ? isolate(subText) : null;
  const subTooltip =
    isolatedSub && finishedTime ? `${isolate(finishedTime)} — ${isolatedSub}` : isolatedSub;
  const statusTooltip = subTooltip ?? (finishedTime ? isolate(finishedTime) : undefined);
  const nameTooltip =
    compact && isolatedSub
      ? fullPath
        ? `${isolate(fullPath)} — ${isolatedSub}`
        : isolatedSub
      : fullPath;
  const [from, to] = transferRoutePlaces(item, connectionLabel, t);
  const routeText = t('transferQueue.route', { from: isolate(from), to: isolate(to) });

  const sizeText = formatBytes(hasTotal ? total : item.bytes);
  const transferredText = formatBytes(item.bytes);
  const speedText = item.status === 'progress' ? formatSpeed(speed) : null;
  const remainText = item.status === 'progress' ? formatDuration(remaining) : null;

  const [nameRef, nameTruncated] = useTruncated<HTMLSpanElement>([displayName]);
  const [subRef, subTruncated] = useTruncated<HTMLSpanElement>([compact ? null : subText]);
  const [sizeRef, sizeTruncated] = useTruncated<HTMLSpanElement>([sizeText]);
  const [transferredRef, transferredTruncated] = useTruncated<HTMLSpanElement>([transferredText]);
  const [speedRef, speedTruncated] = useTruncated<HTMLDivElement>([speedText]);
  const [remainRef, remainTruncated] = useTruncated<HTMLDivElement>([remainText]);

  const renderCell = (key: ReorderableColumnKey): ReactNode => {
    switch (key) {
      case 'file':
        return (
          <div key="file" data-column-cell="file" className="t-file">
            <span className={`transfer-file-icon${isDirectory ? ' is-folder' : ''}`}>
              <Icon
                name={fileIconName({ name: displayName, isDirectory: !!isDirectory })}
                size={13}
              />
            </span>
            <div className="t-name-wrap">
              <span
                ref={nameRef}
                className={`t-name${nameTruncated ? ' truncated' : ''}`}
                dir="auto"
                data-tooltip={nameTooltip}
              >
                <bdi>{displayName}</bdi>
              </span>
              {!compact && subText && (
                <span
                  ref={subRef}
                  className={`t-sub ${item.status === 'error' ? 'err' : ''}${subTruncated ? ' truncated' : ''}`}
                  data-tooltip={subTooltip ?? undefined}
                >
                  <bdi>{subText}</bdi>
                </span>
              )}
            </div>
          </div>
        );
      case 'route':
        return (
          <div
            key={key}
            data-column-cell={key}
            className="t-route"
            aria-label={routeText}
            data-tooltip={transferRouteTooltip(item, connectionLabel, t)}
          >
            <RouteEndpoint name={from} />
            <span className="t-route-arrow" aria-hidden="true">
              →
            </span>
            <RouteEndpoint name={to} />
          </div>
        );
      case 'size':
        return (
          <div key={key} data-column-cell={key} className="t-size">
            <span ref={sizeRef} className={sizeTruncated ? 'truncated' : ''}>
              <bdi>{sizeText}</bdi>
            </span>
          </div>
        );
      case 'transferred':
        return (
          <div key={key} data-column-cell={key} className="t-transferred">
            <span ref={transferredRef} className={transferredTruncated ? 'truncated' : ''}>
              <bdi>{transferredText}</bdi>
            </span>
          </div>
        );
      case 'progress':
        return showBar ? (
          <div key={key} data-column-cell={key} className="t-progress">
            <div
              className="p-track"
              role="progressbar"
              aria-label={item.name}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent ?? undefined}
            >
              <div
                className={`p-fill status-${waitingForServer ? 'queued' : item.status}`}
                style={{ transform: `scaleX(${Math.max(0, Math.min(1, (percent ?? 0) / 100))})` }}
              />
            </div>
            <span className="p-pct">{percent}%</span>
          </div>
        ) : (
          <div key={key} data-column-cell={key} className="t-progress no-bar">
            <span className="dash">
              {item.status === 'error' ? t('transferQueue.stoppedDash') : '—'}
            </span>
          </div>
        );
      case 'speed':
        return (
          <div
            key={key}
            data-column-cell={key}
            ref={speedRef}
            className={`t-speed${speedTruncated ? ' truncated' : ''}`}
          >
            {speedText !== null ? <bdi>{speedText}</bdi> : <span className="dash">—</span>}
          </div>
        );
      case 'remaining':
        return (
          <div
            key={key}
            ref={remainRef}
            data-column-cell={key}
            className={`t-remain${remainTruncated ? ' truncated' : ''}`}
          >
            {remainText !== null ? <bdi>{remainText}</bdi> : <span className="dash">—</span>}
          </div>
        );
      case 'status':
        return (
          <div key={key} data-column-cell={key} className="t-status" data-tooltip={statusTooltip}>
            <span className={`status-tag ${waitingForServer ? 'waiting' : item.status}`}>
              {statusLabel}
            </span>
          </div>
        );
      default:
        return null;
    }
  };

  const isAlt = alt ?? (rowIndex !== undefined && rowIndex % 2 === 1);

  return (
    <div
      className={`transfer-item transfer-cols${isAlt ? ' is-alt' : ''}`}
      style={{ gridTemplateColumns, minWidth, height: rowHeight, boxSizing: 'border-box' }}
      role="group"
      tabIndex={-1}
      data-transfer-id={item.id}
      data-transfer-index={rowIndex}
      aria-label={`${isolate(item.name)}: ${statusLabel}${percent == null ? '' : `, ${percent}%`}${compact && subText ? ` — ${subText}` : ''}`}
    >
      <div className="t-direction">
        {' '}
        <span
          className={`dir-icon dir-${route}`}
          data-tooltip={t(moving ? 'dragMove.moveMode' : DIR_TITLE_KEY[route])}
        >
          <Icon name={moving ? 'arrowLeftRight' : DIR_ICON[route]} size={13} />
        </span>
      </div>
      {columnOrder.map((key) => renderCell(key))}
      <div className="transfer-actions">
        {!(item.direction === 'local' && item.status === 'progress') && (
          <div className="transfer-action-slots">
            {item.status === 'paused' && (
              <button
                type="button"
                className="retry-btn"
                data-tooltip={t('transferQueue.resume')}
                aria-label={t('transferQueue.resume')}
                onClick={() => onRetry(item.id)}
              >
                <Icon name="play" size={11} />
              </button>
            )}
            {(item.status === 'progress' || item.status === 'queued') &&
              (!item.dragOut || canPauseTransfer(item)) && (
                <button
                  type="button"
                  className="pause-btn"
                  data-tooltip={t(pauseUnsupported ?? 'transferQueue.pause')}
                  aria-label={t(pauseUnsupported ?? 'transferQueue.pause')}
                  disabled={pauseUnsupported !== null}
                  onClick={() => onPause(item.id)}
                >
                  <Icon name="pause" size={11} />
                </button>
              )}
            {(item.status === 'error' || item.status === 'stopped') &&
              (!item.dragOut || item.localTarget !== undefined) && (
                <button
                  type="button"
                  className="retry-btn"
                  data-tooltip={
                    retryUnsupported
                      ? t('transferQueue.retryUnsupportedConnection')
                      : t('transferQueue.retry')
                  }
                  aria-label={
                    retryUnsupported
                      ? t('transferQueue.retryUnsupportedConnection')
                      : t('transferQueue.retry')
                  }
                  disabled={retryUnsupported}
                  onClick={() => onRetry(item.id)}
                >
                  <Icon name="retry" size={11} />
                </button>
              )}
            {(item.status === 'progress' || item.status === 'queued' || item.status === 'paused') &&
              !(item.dragOut && item.isDirectory && hostPlatform() === 'windows') && (
                <button
                  type="button"
                  className="stop-btn"
                  data-tooltip={t('transferQueue.stop')}
                  aria-label={t('transferQueue.stop')}
                  onClick={() => onStop(item.id)}
                >
                  <Icon name="stop" size={11} />
                </button>
              )}
            {onRemove &&
              (item.status === 'done' || item.status === 'error' || item.status === 'stopped') && (
                <button
                  type="button"
                  className="remove-btn"
                  data-action="transfer-remove"
                  data-tooltip={t('transferQueue.remove')}
                  aria-label={t('transferQueue.remove')}
                  onClick={() => onRemove(item.id)}
                >
                  <Icon name="x" size={11} />
                </button>
              )}
          </div>
        )}
      </div>
    </div>
  );
}
export default memo(TransferItemRow);

/** Only mounted rows subscribe, and an unrelated row keeps the same snapshot. */
export const LiveTransferItemRow = memo(function LiveTransferItemRow({
  subscribeSpeed,
  getSpeed,
  ...props
}: LiveTransferItemRowProps) {
  const id = props.item.id;
  const subscribe = useCallback((listener: () => void) => subscribeTransferRow(id, listener), [id]);
  const getSnapshot = useCallback(() => getTransferRow(id), [id]);
  const row = useSyncExternalStore(subscribe, getSnapshot);
  const subscribeRowSpeed = useCallback(
    (listener: () => void) => subscribeSpeed(id, listener),
    [id, subscribeSpeed],
  );
  const getRowSpeed = useCallback(() => getSpeed(id), [id, getSpeed]);
  const measuredSpeed = useSyncExternalStore(subscribeRowSpeed, getRowSpeed);
  return <TransferItemRow {...props} item={row ?? props.item} measuredSpeed={measuredSpeed} />;
});
