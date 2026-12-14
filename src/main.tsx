import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import App from './App.tsx';
import ErrorBoundary from './components/ErrorBoundary.tsx';
import i18n, { changeLanguage } from './i18n/index.ts';
import './styles/theme.css';
import { installKeyboardNavigation } from './platform/keyboardNavigation.ts';
import { installScrollActivity } from './platform/scrollActivity.ts';
import { hostPlatform } from './platform/os.ts';
import { installTauriApi } from './platform/tauriApi.ts';

const disposeKeyboardNavigation = installKeyboardNavigation();
const disposeScrollActivity = installScrollActivity();
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    disposeKeyboardNavigation();
    disposeScrollActivity();
  });
}

document.documentElement.dataset.platform = hostPlatform();

const initialLanguage = window.__FTPEACH_INITIAL_APPEARANCE__?.language;

await Promise.all([
  '__TAURI_INTERNALS__' in window ? installTauriApi() : Promise.resolve(),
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
    <I18nextProvider i18n={i18n}>
      <App />
    </I18nextProvider>
  </ErrorBoundary>,
);
