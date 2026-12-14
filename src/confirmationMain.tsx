import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import ErrorBoundary from './components/ErrorBoundary.tsx';
import i18n from './i18n/index.ts';
import './styles/theme.css';
import { installConfirmationAppearance } from './platform/confirmationAppearance.ts';
import { installKeyboardNavigation } from './platform/keyboardNavigation.ts';
import { installScrollActivity } from './platform/scrollActivity.ts';
import { hostPlatform } from './platform/os.ts';
import SecurityConfirmation from './platform/SecurityConfirmation.tsx';

const disposeKeyboardNavigation = installKeyboardNavigation();
const disposeScrollActivity = installScrollActivity();
const disposeAppearance = installConfirmationAppearance();
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    disposeKeyboardNavigation();
    disposeScrollActivity();
    disposeAppearance();
  });
}

document.documentElement.dataset.platform = hostPlatform();

const requestId = new URLSearchParams(window.location.search).get('security-confirmation') ?? '';
const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Missing #root application container.');

createRoot(rootElement).render(
  <ErrorBoundary>
    <I18nextProvider i18n={i18n}>
      <SecurityConfirmation requestId={requestId} />
    </I18nextProvider>
  </ErrorBoundary>,
);
