import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Icon from '../components/Icon.tsx';
import LineStylePulse from '../components/LineStylePulse.tsx';
import NoticeText from '../components/NoticeText.tsx';
import { useFitLevel } from '../hooks/useFitLevel.ts';
import { subscribeLogActivity } from '../features/logs/index.ts';
import { subscribeTransfers } from '../features/transfers/index.ts';
import type { PaneStatus } from '../shared/paneContracts.ts';
import type { connectionVisualState } from './applicationWorkspaceModel.ts';
import type { SupportPromptActions } from './useSupportPrompt.ts';
import { useNoticeSwap, type StatusNotice } from '../hooks/useStatusNotice.ts';

type ConnectionVisualState = ReturnType<typeof connectionVisualState>;

interface StatusBarProps {
  status: PaneStatus;
  syncBrowsing: boolean;
  extendedLogging?: boolean;
  onOpenLoggingSettings?: (() => void) | undefined;
  connectionVisualState: ConnectionVisualState;
  activeTransfersCount: number;
  hasPausedTransfers: boolean;
  update?: ReactNode;
  /** Quitting waits for the transfers; offers to stop waiting. */
  quitPending?: { onCancel: () => void } | undefined;
  /** A short-lived result message, such as what an import brought in. */
  notice?: StatusNotice | undefined;
  /** One-time quiet support prompt shown when idle and nothing higher priority needs the bar. */
  supportPrompt?: SupportPromptActions | undefined;
}

function ActivityPulse({ state }: { state: ConnectionVisualState }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const pulse = () => setTick((t) => t + 1);
    const unsubTransfers = subscribeTransfers(pulse);
    const unsubLogs = subscribeLogActivity(pulse);
    return () => {
      unsubTransfers();
      unsubLogs();
    };
  }, []);

  return <LineStylePulse state={state} tick={tick} size={12} />;
}

export default function StatusBar({
  syncBrowsing,
  extendedLogging = false,
  onOpenLoggingSettings,
  connectionVisualState,
  activeTransfersCount,
  update,
  quitPending,
  notice,
  supportPrompt,
}: StatusBarProps) {
  const { t } = useTranslation();

  // The message stands in for the connection status, the transfer count, the
  // update status and the sync indicator.
  const { showingNotice, phaseClass, onReplacedAnimationEnd } = useNoticeSwap(notice);
  // What does not fit is shortened in this order (FIT), in a wide window as in
  // a narrow one; only then does the status text get cut off.
  const [barRef, fitLevel] = useFitLevel<HTMLDivElement>(
    FIT.quitButton,
    [
      connectionVisualState,
      activeTransfersCount,
      showingNotice,
      notice?.id,
      !!quitPending,
      !!supportPrompt,
      extendedLogging,
      syncBrowsing,
    ].join('|'),
  );
  const debugTooltip = t('statusBar.debugLoggingTooltip');
  const syncLabel = t('menu.view.syncBrowsing');
  const quitLabel = t('statusBar.quitPending');
  const showSupport = Boolean(supportPrompt) && !quitPending && fitLevel < FIT.supportHide;
  return (
    <div ref={barRef} className={`status-bar${phaseClass}`}>
      <span className="status-left fit-shrink">
        {!showingNotice && (
          <>
            <ActivityPulse state={connectionVisualState} />
            <span
              className={`status-text state-${connectionVisualState} notice-replaced fit-shrink`}
              onAnimationEnd={onReplacedAnimationEnd}
            >
              {t(STATUS_TEXT_KEYS[connectionVisualState])}
            </span>
            <span className="status-transfers notice-replaced">
              {t('statusBar.transfers', { count: activeTransfersCount })}
            </span>
            {update}
            {showSupport && supportPrompt && (
              <span className="status-support notice-replaced" data-testid="status-support-prompt">
                <svg
                  className="status-support-heart"
                  viewBox="0 0 16 16"
                  width="11"
                  height="11"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <path d="M8 14s-5.5-3.3-5.5-7.2A3 3 0 0 1 8 4.6a3 3 0 0 1 5.5 2.2C13.5 10.7 8 14 8 14Z" />
                </svg>
                <span className="status-support-text">{t('statusBar.supportPromptText')}</span>
                <button
                  type="button"
                  className="status-support-link"
                  data-action="support-prompt-open"
                  onClick={supportPrompt.onOpen}
                >
                  {t('aboutDialog.waysToHelp')}
                </button>
                <button
                  type="button"
                  className="status-support-dismiss"
                  data-action="support-prompt-dismiss"
                  aria-label={t('common.close')}
                  data-tooltip={t('common.close')}
                  onClick={supportPrompt.onDismiss}
                >
                  <Icon name="x" size={10} />
                </button>
              </span>
            )}
          </>
        )}
        {/* The live region stays mounted so each message is announced; the
            text inside remounts per message to restart its fades. */}
        <span className="status-notice fit-shrink" role="status">
          {showingNotice && notice && (
            <NoticeText key={notice.id} notice={notice} short={fitLevel >= FIT.noticeShort} />
          )}
        </span>
        {quitPending && (
          <span className="status-quit">
            {fitLevel >= FIT.quitButton ? (
              <button
                type="button"
                className="status-update-action"
                data-tooltip={quitLabel}
                onClick={quitPending.onCancel}
              >
                {t('statusBar.cancelQuitLong')}
              </button>
            ) : (
              <>
                {fitLevel >= FIT.quitShort ? (
                  <span className="status-quit-label" data-tooltip={quitLabel}>
                    <span className="visually-hidden">{quitLabel}</span>
                    <span aria-hidden="true">{t('statusBar.quitPendingShort')}</span>
                  </span>
                ) : (
                  <span className="status-quit-label">{quitLabel}</span>
                )}
                <span className="status-quit-sep" aria-hidden="true">
                  ·
                </span>
                <button
                  type="button"
                  className="status-update-action"
                  onClick={quitPending.onCancel}
                >
                  {t('statusBar.cancelQuit')}
                </button>
              </>
            )}
          </span>
        )}
      </span>
      <span className="status-right">
        {extendedLogging && !showingNotice && (
          <>
            <button
              type="button"
              className="status-debug-indicator notice-replaced"
              data-tooltip={debugTooltip}
              aria-label={debugTooltip}
              onClick={onOpenLoggingSettings}
            >
              <Icon name="bug" size={12} />
            </button>
            {syncBrowsing && (
              <span className="status-debug-sep notice-replaced" aria-hidden="true">
                ·
              </span>
            )}
          </>
        )}
        {syncBrowsing && !showingNotice && (
          <span
            className="sync-indicator notice-replaced fit-shrink"
            {...(fitLevel >= FIT.syncIcon
              ? { role: 'img', 'aria-label': syncLabel, 'data-tooltip': syncLabel }
              : {})}
          >
            <Icon name="arrowLeftRight" size={12} />
            {fitLevel < FIT.syncIcon && <span>{syncLabel}</span>}
          </span>
        )}
      </span>
    </div>
  );
}

/** The steps a tight status bar takes, each on top of the ones before. */
const FIT = { supportHide: 1, noticeShort: 2, syncIcon: 3, quitShort: 4, quitButton: 5 } as const;

const STATUS_TEXT_KEYS = {
  idle: 'statusBar.status.disconnected',
  error: 'statusBar.status.connectFailed',
  connecting: 'statusBar.status.connecting',
  paused: 'statusBar.status.paused',
  connected: 'statusBar.status.connected',
  transferring: 'statusBar.status.transferring',
} as const satisfies Record<ConnectionVisualState, string>;
