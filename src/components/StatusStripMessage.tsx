import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Icon from './Icon.tsx';
import { flashTooltip } from '../hooks/useTooltip.ts';
import { clipboard } from '../platform/clipboard.ts';

interface StatusStripMessageProps {
  message: string;
  tone?: 'error' | 'notice';
  className?: string;
  onDismiss: () => unknown;
}

export default function StatusStripMessage({
  message,
  tone = 'error',
  className,
  onDismiss,
}: StatusStripMessageProps) {
  const { t } = useTranslation();
  const isError = tone === 'error';
  const stripRef = useRef<HTMLDivElement>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const [closing, setClosing] = useState(false);
  const [lastMessage, setLastMessage] = useState(message);

  if (message !== lastMessage) {
    setLastMessage(message);
    if (closing) setClosing(false);
  }

  useEffect(() => {
    if (!closing) return;
    const element = stripRef.current;
    if (!element || typeof element.getAnimations !== 'function') {
      onDismissRef.current();
      return;
    }
    const animations = element.getAnimations();
    if (animations.length === 0) {
      onDismissRef.current();
      return;
    }
    let cancelled = false;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (!cancelled) onDismissRef.current();
    });
    return () => {
      cancelled = true;
    };
  }, [closing]);

  const requestDismiss = () => {
    if (!closing) setClosing(true);
  };

  return (
    <div
      ref={stripRef}
      className={`status-strip-error is-${tone}${closing ? ' is-closing' : ''}${className ? ` ${className}` : ''}`}
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
    >
      <div className="status-strip-error-clip">
        <div className="status-strip-error-inner">
          <span className={`status-strip-error-text${isError ? ' conn-error' : ''}`}>
            {message}
          </span>
          <span className="status-strip-error-actions">
            <button
              type="button"
              className="btn btn-ghost btn-icon status-strip-error-btn"
              aria-label={t('common.copy')}
              aria-disabled={closing || undefined}
              data-tooltip={t('common.copy')}
              onClick={(event) => {
                if (closing) return;
                const anchor = event.currentTarget;
                void clipboard.writeText(message).then(
                  () => {
                    if (anchor.isConnected) flashTooltip(anchor, t('logPanel.copiedTooltip'));
                  },
                  () => {
                    if (anchor.isConnected) flashTooltip(anchor, t('logPanel.copyFailedTooltip'));
                  },
                );
              }}
            >
              <Icon name="copy" size={12} />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon status-strip-error-btn is-close"
              aria-label={t('common.close')}
              aria-disabled={closing || undefined}
              data-tooltip={t('common.close')}
              onClick={requestDismiss}
            >
              <Icon name="windowClose" size={12} />
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}
