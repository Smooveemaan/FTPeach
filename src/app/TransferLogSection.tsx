import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import ErrorBoundary from '../components/ErrorBoundary.tsx';
import { TransferQueue } from '../features/transfers/ui.ts';
import { LogPanel, useLogLines } from '../features/logs/index.ts';
import { animateDockReveal, animateDockSlide, cancelElementAnimation } from '../shared/motion.ts';
import { prefersReducedMotion } from '../shared/reducedMotion.ts';
import {
  TRANSFER_HEADER_HEIGHT,
  TRANSFER_HEADER_HEIGHT_NARROW,
  LOG_HEADER_HEIGHT,
  LOG_HEADER_HEIGHT_NARROW,
} from '../shared/layoutMetrics.ts';
import type { SectionResizeModel as SectionResize } from './layout/useSectionResize.ts';

type TransferQueueProps = ComponentProps<typeof TransferQueue>;
type LogPanelProps = ComponentProps<typeof LogPanel>;

interface TransferLogSectionProps {
  windowNarrow: boolean;
  showTransferQueue: boolean;
  logEnabled: boolean;
  resizingSection: SectionResize['resizingSection'];
  startSectionResize: SectionResize['startSectionResize'];
  resetSectionHeight: SectionResize['resetSectionHeight'];
  transferLogRef: SectionResize['transferLogRef'];
  transferQueueHeight: number;
  logPanelHeight: number;
  transferManuallyResized: boolean;
  logManuallyResized: boolean;
  transferLogSplitRatio: number;
  resizingTransferLog: boolean;
  startTransferLogResize: SectionResize['startTransferLogResize'];
  resetTransferLogSplitRatio: SectionResize['resetTransferLogSplitRatio'];
  transfersEmpty: boolean;
  transfer: {
    onRetry: (id: string) => unknown;
    onRetryAll?: TransferQueueProps['onRetryAll'];
    onPause: TransferQueueProps['onPause'];
    onPauseAll?: TransferQueueProps['onPauseAll'];
    onResumeAll?: TransferQueueProps['onResumeAll'];
    onStop: TransferQueueProps['onStop'];
    onStopAll?: TransferQueueProps['onStopAll'];
    onRemove?: TransferQueueProps['onRemove'];
    onClearCompleted: TransferQueueProps['onClearCompleted'];
    onClearFailed?: TransferQueueProps['onClearFailed'];
    onClearAll?: TransferQueueProps['onClearAll'];
    connectionLabels: TransferQueueProps['connectionLabels'];
    columnWidths: TransferQueueProps['columnWidths'];
    onColumnWidthsChange: TransferQueueProps['onColumnWidthsChange'];
    layoutVersion?: number;
    hiddenColumns?: TransferQueueProps['hiddenColumns'];
    onHiddenColumnsChange?: TransferQueueProps['onHiddenColumnsChange'];
    columnOrder: TransferQueueProps['columnOrder'];
    onColumnOrderChange: TransferQueueProps['onColumnOrderChange'];
    showOverallProgress?: TransferQueueProps['showOverallProgress'];
    overallProgressDetails?: TransferQueueProps['overallProgressDetails'];
    compactRows?: TransferQueueProps['compactRows'];
    onShowOverallProgressChange?: TransferQueueProps['onShowOverallProgressChange'];
    onOverallProgressDetailsChange?: TransferQueueProps['onOverallProgressDetailsChange'];
    onCompactRowsChange?: TransferQueueProps['onCompactRowsChange'];
    revealFailedToken?: TransferQueueProps['revealFailedToken'];
    onFailedRevealed?: TransferQueueProps['onFailedRevealed'];
  };
  log: {
    activeConnectionIds: LogPanelProps['activeConnectionIds'];
    connectionLabels: LogPanelProps['connectionLabels'];
    showTimestamps: boolean;
    formatTime: LogPanelProps['formatTime'];
  };
}

type DockPhase = 'open' | 'closing' | 'closed';

function supportsWaapi(): boolean {
  return (
    !prefersReducedMotion() &&
    typeof Element !== 'undefined' &&
    typeof Element.prototype.animate === 'function'
  );
}

function useAnimatedPresence(
  open: boolean,
  canAnimate: boolean,
): [rendered: boolean, closing: boolean, finishClose: () => void] {
  const [closing, setClosing] = useState(false);
  const [prevOpen, setPrevOpen] = useState(open);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      if (closing) setClosing(false);
    } else if (canAnimate) {
      setClosing(true);
    } else if (closing) {
      setClosing(false);
    }
  } else if (closing && !canAnimate) {
    setClosing(false);
  }

  const finishClose = useCallback(() => setClosing(false), []);
  return [open || closing, closing, finishClose];
}

export default function TransferLogSection({
  windowNarrow,
  showTransferQueue,
  logEnabled,
  resizingSection,
  startSectionResize,
  resetSectionHeight,
  transferLogRef,
  transferQueueHeight,
  logPanelHeight,
  transferManuallyResized,
  logManuallyResized,
  transferLogSplitRatio,
  resizingTransferLog,
  startTransferLogResize,
  resetTransferLogSplitRatio,
  transfersEmpty,
  transfer,
  log,
}: TransferLogSectionProps) {
  const { t } = useTranslation();
  const canAnimateBase = supportsWaapi();
  const [renderTransfers, closingTransfers, finishCloseTransfers] = useAnimatedPresence(
    showTransferQueue,
    canAnimateBase && !(windowNarrow && logEnabled),
  );
  const [renderLog, closingLog, finishCloseLog] = useAnimatedPresence(
    logEnabled,
    canAnimateBase && !(windowNarrow && showTransferQueue),
  );
  const { lines: logLines, clear: clearLogLines } = useLogLines(logEnabled || closingLog);
  const logEmpty = logLines.length === 0;
  const { layoutVersion, ...transferQueueProps } = transfer;
  const transfersResizerRef = useRef<HTMLDivElement | null>(null);
  const logResizerRef = useRef<HTMLDivElement | null>(null);
  const transfersPhase: DockPhase = showTransferQueue
    ? 'open'
    : closingTransfers
      ? 'closing'
      : 'closed';
  const logPhase: DockPhase = logEnabled ? 'open' : closingLog ? 'closing' : 'closed';
  const prevDockRef = useRef({
    transfers: transfersPhase,
    log: logPhase,
    narrow: windowNarrow,
  });

  useEffect(
    () => () => {
      cancelElementAnimation(transfersResizerRef.current?.nextElementSibling as HTMLElement | null);
      cancelElementAnimation(logResizerRef.current?.nextElementSibling as HTMLElement | null);
    },
    [],
  );

  useLayoutEffect(() => {
    const prev = prevDockRef.current;
    prevDockRef.current = { transfers: transfersPhase, log: logPhase, narrow: windowNarrow };
    const transfersPanel = transfersResizerRef.current?.nextElementSibling as HTMLElement | null;
    const logPanel = logResizerRef.current?.nextElementSibling as HTMLElement | null;

    if (resizingSection !== null || resizingTransferLog) {
      cancelElementAnimation(transfersPanel);
      cancelElementAnimation(logPanel);
      if (closingTransfers) finishCloseTransfers();
      if (closingLog) finishCloseLog();
      return;
    }
    if (prev.narrow !== windowNarrow) {
      cancelElementAnimation(transfersPanel);
      cancelElementAnimation(logPanel);
      return;
    }
    if (windowNarrow && showTransferQueue && logEnabled) {
      if (prev.transfers !== 'open' || prev.log !== 'open') {
        const panel = transferLogRef.current?.querySelector<HTMLElement>(
          prev.transfers !== 'open' ? '.transfer-queue' : '.log-panel',
        );
        animateDockReveal(panel, 160);
      }
      return;
    }

    if (prev.transfers !== transfersPhase) {
      if (transfersPhase === 'open') {
        animateDockSlide(transfersPanel, 'in', { duration: 160 });
      } else if (transfersPhase === 'closing') {
        animateDockSlide(transfersPanel, 'out', {
          duration: 160,
          onFinish: finishCloseTransfers,
        });
      }
    }

    if (prev.log !== logPhase) {
      if (logPhase === 'open') {
        animateDockSlide(logPanel, 'in', { duration: 160 });
      } else if (logPhase === 'closing') {
        animateDockSlide(logPanel, 'out', {
          duration: 160,
          onFinish: finishCloseLog,
        });
      }
    }
  }, [
    transfersPhase,
    logPhase,
    showTransferQueue,
    logEnabled,
    closingTransfers,
    closingLog,
    finishCloseTransfers,
    finishCloseLog,
    windowNarrow,
    resizingSection,
    resizingTransferLog,
    transferLogRef,
  ]);

  if (windowNarrow && showTransferQueue && logEnabled) {
    const narrowRowHeight = Math.max(
      transfersEmpty && !transferManuallyResized
        ? TRANSFER_HEADER_HEIGHT_NARROW
        : transferQueueHeight,
      logEmpty && !logManuallyResized ? LOG_HEADER_HEIGHT_NARROW : logPanelHeight,
    );
    return (
      <>
        <div
          className={`section-resizer ${resizingSection === 'transfers' ? 'dragging' : ''}`}
          onMouseDown={startSectionResize('transfers')}
          onDoubleClick={() => {
            resetSectionHeight('transfers')();
            resetSectionHeight('log')();
          }}
          data-tooltip={t('resize.height')}
        />
        <div
          className="narrow-sections"
          ref={transferLogRef}
          style={{
            flex: `0 1 ${narrowRowHeight}px`,
            minHeight: Math.max(TRANSFER_HEADER_HEIGHT_NARROW, LOG_HEADER_HEIGHT_NARROW),
          }}
        >
          <ErrorBoundary local style={{ flex: `${transferLogSplitRatio} 1 0%` }}>
            <TransferQueue
              key={layoutVersion}
              {...transferQueueProps}
              height={narrowRowHeight}
              narrow
              widthRatio={transferLogSplitRatio}
            />
          </ErrorBoundary>
          <div
            className={`pane-resizer ${resizingTransferLog ? 'dragging' : ''}`}
            onMouseDown={startTransferLogResize}
            onDoubleClick={resetTransferLogSplitRatio}
            data-tooltip={t('resize.ratio')}
          />
          <ErrorBoundary local style={{ flex: `${1 - transferLogSplitRatio} 1 0%` }}>
            <LogPanel
              lines={logLines}
              onClear={clearLogLines}
              height={narrowRowHeight}
              narrow
              widthRatio={1 - transferLogSplitRatio}
              activeConnectionIds={log.activeConnectionIds}
              connectionLabels={log.connectionLabels}
              showTimestamps={log.showTimestamps}
              formatTime={log.formatTime}
            />
          </ErrorBoundary>
        </div>
      </>
    );
  }

  return (
    <>
      {renderTransfers && (
        <>
          <div
            ref={transfersResizerRef}
            className={`section-resizer ${resizingSection === 'transfers' ? 'dragging' : ''}`}
            style={closingTransfers ? { pointerEvents: 'none' } : undefined}
            onMouseDown={startSectionResize('transfers')}
            onDoubleClick={resetSectionHeight('transfers')}
            data-tooltip={t('resize.height')}
          />
          <ErrorBoundary
            local
            style={{
              flex: `0 1 ${transferQueueHeight}px`,
              minHeight: windowNarrow ? TRANSFER_HEADER_HEIGHT_NARROW : TRANSFER_HEADER_HEIGHT,
            }}
          >
            <TransferQueue
              key={layoutVersion}
              {...transferQueueProps}
              height={transferQueueHeight}
              narrow={windowNarrow}
            />
          </ErrorBoundary>
        </>
      )}
      {renderLog && (
        <>
          <div
            ref={logResizerRef}
            className={`section-resizer ${resizingSection === 'log' ? 'dragging' : ''}`}
            style={closingLog ? { pointerEvents: 'none' } : undefined}
            onMouseDown={startSectionResize('log')}
            onDoubleClick={resetSectionHeight('log')}
            data-tooltip={t('resize.height')}
          />
          <ErrorBoundary
            local
            style={{
              flex: `0 1 ${logPanelHeight}px`,
              minHeight: windowNarrow ? LOG_HEADER_HEIGHT_NARROW : LOG_HEADER_HEIGHT,
            }}
          >
            <LogPanel
              lines={logLines}
              onClear={clearLogLines}
              height={logPanelHeight}
              narrow={windowNarrow}
              activeConnectionIds={log.activeConnectionIds}
              connectionLabels={log.connectionLabels}
              showTimestamps={log.showTimestamps}
              formatTime={log.formatTime}
            />
          </ErrorBoundary>
        </>
      )}
    </>
  );
}
