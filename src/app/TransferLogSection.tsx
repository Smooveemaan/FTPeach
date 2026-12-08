import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import ErrorBoundary from '../components/ErrorBoundary.tsx';
import { TransferQueue } from '../features/transfers/ui.ts';
import { LogPanel, useLogLines } from '../features/logs/index.ts';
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
    onPause: TransferQueueProps['onPause'];
    onStop: TransferQueueProps['onStop'];
    onClearCompleted: TransferQueueProps['onClearCompleted'];
    connectionLabels: TransferQueueProps['connectionLabels'];
    columnWidths: TransferQueueProps['columnWidths'];
    onColumnWidthsChange: TransferQueueProps['onColumnWidthsChange'];
    layoutVersion?: number;
    hiddenColumns?: TransferQueueProps['hiddenColumns'];
    onHiddenColumnsChange?: TransferQueueProps['onHiddenColumnsChange'];
    columnOrder: TransferQueueProps['columnOrder'];
    onColumnOrderChange: TransferQueueProps['onColumnOrderChange'];
  };
  log: {
    activeConnectionIds: LogPanelProps['activeConnectionIds'];
    connectionLabels: LogPanelProps['connectionLabels'];
    showTimestamps: boolean;
    formatTime: LogPanelProps['formatTime'];
  };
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
  const { lines: logLines, clear: clearLogLines } = useLogLines(logEnabled);
  const logEmpty = logLines.length === 0;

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
              key={transfer.layoutVersion}
              onRetry={transfer.onRetry}
              onPause={transfer.onPause}
              onStop={transfer.onStop}
              onClearCompleted={transfer.onClearCompleted}
              connectionLabels={transfer.connectionLabels}
              height={narrowRowHeight}
              narrow
              widthRatio={transferLogSplitRatio}
              columnWidths={transfer.columnWidths}
              onColumnWidthsChange={transfer.onColumnWidthsChange}
              hiddenColumns={transfer.hiddenColumns}
              onHiddenColumnsChange={transfer.onHiddenColumnsChange}
              columnOrder={transfer.columnOrder}
              onColumnOrderChange={transfer.onColumnOrderChange}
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
      {showTransferQueue && (
        <>
          <div
            className={`section-resizer ${resizingSection === 'transfers' ? 'dragging' : ''}`}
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
              key={transfer.layoutVersion}
              onRetry={transfer.onRetry}
              onPause={transfer.onPause}
              onStop={transfer.onStop}
              onClearCompleted={transfer.onClearCompleted}
              connectionLabels={transfer.connectionLabels}
              height={transferQueueHeight}
              narrow={windowNarrow}
              columnWidths={transfer.columnWidths}
              onColumnWidthsChange={transfer.onColumnWidthsChange}
              hiddenColumns={transfer.hiddenColumns}
              onHiddenColumnsChange={transfer.onHiddenColumnsChange}
              columnOrder={transfer.columnOrder}
              onColumnOrderChange={transfer.onColumnOrderChange}
            />
          </ErrorBoundary>
        </>
      )}
      {logEnabled && (
        <>
          <div
            className={`section-resizer ${resizingSection === 'log' ? 'dragging' : ''}`}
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
