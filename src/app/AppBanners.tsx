import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import StatusStripMessage from '../components/StatusStripMessage.tsx';
import { TRANSFERS_FAILED_OWNER } from '../features/transfers/index.ts';
import { hostPlatform } from '../platform/os.ts';
import type { ErrorStackAction, ErrorStackItem } from '../shared/errorStack.ts';
import type { ApplicationErrorMessage } from './useApplicationError.ts';

interface AppBannersProps {
  errorMessages: ApplicationErrorMessage[];
  formatErrorTime?: ((timestamp: number) => string) | undefined;
  onDismissError: (id: number) => void;
  onShowFailedTransfers?: (() => void) | undefined;
  onRetryAllTransfers?: (() => void) | undefined;
  legacyPasswordNotice: boolean;
  onDismissLegacyPasswordNotice: () => void;
  plaintextSecretNotice: boolean;
  onDismissPlaintextSecretNotice: () => void;
  secretNotPersistedNotice: boolean;
  onDismissSecretNotPersistedNotice: () => void;
}

export default function AppBanners({
  errorMessages,
  formatErrorTime,
  onDismissError,
  onShowFailedTransfers,
  onRetryAllTransfers,
  legacyPasswordNotice,
  onDismissLegacyPasswordNotice,
  plaintextSecretNotice,
  onDismissPlaintextSecretNotice,
  secretNotPersistedNotice,
  onDismissSecretNotPersistedNotice,
}: AppBannersProps) {
  const { t } = useTranslation();
  const bannerErrors = useMemo<readonly ErrorStackItem[]>(() => {
    if (!onShowFailedTransfers && !onRetryAllTransfers) return errorMessages;
    return errorMessages.map((item) => {
      if (item.owner !== TRANSFERS_FAILED_OWNER) return item;
      const actions: ErrorStackAction[] = [];
      if (onShowFailedTransfers) {
        actions.push({
          id: 'show-failed-transfers',
          label: t('transfers.showInTransfers'),
          onClick: onShowFailedTransfers,
        });
      }
      if (onRetryAllTransfers) {
        actions.push({
          id: 'retry-all-failed',
          label: t('menu.transfer.retryAll'),
          icon: 'retry',
          tooltip: t('viewToolbar.retryAllStopped'),
          onClick: onRetryAllTransfers,
        });
      }
      return actions.length > 0 ? { ...item, actions } : item;
    });
  }, [errorMessages, onRetryAllTransfers, onShowFailedTransfers, t]);

  return (
    <>
      {bannerErrors.length > 0 && (
        <StatusStripMessage
          className="app-error-bar"
          tone="error"
          items={bannerErrors}
          formatTime={formatErrorTime}
          onDismissItem={onDismissError}
        />
      )}

      {legacyPasswordNotice && (
        <StatusStripMessage
          className="app-error-bar"
          tone="notice"
          message={t('legacyPasswordNotice.message')}
          onDismiss={onDismissLegacyPasswordNotice}
        />
      )}

      {plaintextSecretNotice && (
        <StatusStripMessage
          className="app-error-bar"
          tone="notice"
          message={t('plaintextSecretNotice.message', { context: hostPlatform() })}
          onDismiss={onDismissPlaintextSecretNotice}
        />
      )}

      {secretNotPersistedNotice && (
        <StatusStripMessage
          className="app-error-bar"
          tone="error"
          message={t('secretNotPersistedNotice.message')}
          onDismiss={onDismissSecretNotPersistedNotice}
        />
      )}
    </>
  );
}
