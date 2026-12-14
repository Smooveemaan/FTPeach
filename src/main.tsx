import { I18nextProvider } from 'react-i18next';
import ErrorBoundary from './components/ErrorBoundary.tsx';
import i18n, { changeLanguage } from './i18n/index.ts';
import './styles/theme.css';
import { installConfirmationAppearance } from './platform/confirmationAppearance.ts';
import { installKeyboardNavigation } from './platform/keyboardNavigation.ts';
import { installScrollActivity } from './platform/scrollActivity.ts';
import { hostPlatform } from './platform/os.ts';

const disposeKeyboardNavigation = installKeyboardNavigation();
const disposeScrollActivity = installScrollActivity();
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    disposeKeyboardNavigation();
    disposeScrollActivity();
  });
}

document.documentElement.dataset.platform = hostPlatform();

const query = new URLSearchParams(window.location.search);
const securityRequestId = query.get('security-confirmation');
if (securityRequestId) {
  const disposeAppearance = installConfirmationAppearance();
  if (import.meta.hot) import.meta.hot.dispose(disposeAppearance);
}

const initialLanguage = window.__FTPEACH_INITIAL_APPEARANCE__?.language;

// Each window loads only its own UI. The renderer, the window's UI, the IPC
// adapter and the saved non-English locale start together so none of them adds
// a second module-loading waterfall or an English first-paint flash.
// react-dom/client is imported here rather than at the top because it carries
// the whole reconciler: a static import would fold those ~200 KiB into the
// entry chunk, which has to be parsed before anything else can run.
const [{ createRoot }, content] = await Promise.all([
  import('react-dom/client'),
  securityRequestId
    ? import('./platform/SecurityConfirmation.tsx').then(({ default: SecurityConfirmation }) => (
        <SecurityConfirmation requestId={securityRequestId} />
      ))
    : Promise.all([
        import('./App.tsx'),
        '__TAURI_INTERNALS__' in window
          ? import('./platform/tauriApi.ts').then(({ installTauriApi }) => installTauriApi())
          : Promise.resolve(),
      ]).then(([{ default: App }]) => <App />),
  initialLanguage && initialLanguage !== 'en'
    ? changeLanguage(initialLanguage).catch((error: unknown) => {
        console.error('Initial language load failed', error);
      })
    : Promise.resolve(),
]);

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Missing #root application container.');

createRoot(rootElement).render(
  <ErrorBoundary>
    <I18nextProvider i18n={i18n}>{content}</I18nextProvider>
  </ErrorBoundary>,
);
