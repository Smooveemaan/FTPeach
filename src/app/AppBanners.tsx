import { useTranslation } from 'react-i18next';
import StatusStripMessage from '../components/StatusStripMessage.tsx';
import { hostPlatform } from '../platform/os.ts';
import type { ApplicationErrorMessage } from './useApplicationError.ts';

interface AppBannersProps {
  errorMessages: ApplicationErrorMessage[];
  onDismissError: (id: number) => void;
  legacyPasswordNotice: boolean;
  onDismissLegacyPasswordNotice: () => void;
  plaintextSecretNotice: boolean;
  onDismissPlaintextSecretNotice: () => void;
  secretNotPersistedNotice: boolean;
  onDismissSecretNotPersistedNotice: () => void;
}

export default function AppBanners({
  errorMessages,
  onDismissError,
  legacyPasswordNotice,
  onDismissLegacyPasswordNotice,
  plaintextSecretNotice,
  onDismissPlaintextSecretNotice,
  secretNotPersistedNotice,
  onDismissSecretNotPersistedNotice,
}: AppBannersProps) {
  const { t } = useTranslation();

  return (
    <>
      {errorMessages.map((error) => (
        <StatusStripMessage
          key={error.id}
          className="app-error-bar"
          tone="error"
          message={error.text}
          onDismiss={() => onDismissError(error.id)}
        />
      ))}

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
