import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';

import Application from '../../src/app/Application.tsx';
import ErrorBoundary from '../../src/components/ErrorBoundary.tsx';
import * as transferStore from '../../src/features/transfers/transferStore.ts';
import i18n from '../../src/i18n/index.ts';
import '../../src/styles/theme.css';
import { triggerAppMenuAction, visualTestApi } from './visualTestApi.ts';
import { pseudoLocalize } from './pseudoLocale.ts';
import en from '../../src/i18n/locales/en.json';
import { installKeyboardNavigation } from '../../src/platform/keyboardNavigation.ts';
import { installScrollActivity } from '../../src/platform/scrollActivity.ts';
import SecurityConfirmation from '../../src/platform/SecurityConfirmation.tsx';
import { PROMPTS, installSecurityConfirmation } from './securityConfirmationHarness.ts';

const disposeKeyboardNavigation = installKeyboardNavigation();
const disposeScrollActivity = installScrollActivity();
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    disposeKeyboardNavigation();
    disposeScrollActivity();
  });
}

window.api = visualTestApi;
// Specs fill the queue through the same store the app reads, built or served.
(window as unknown as { transferStore: typeof transferStore }).transferStore = transferStore;
(window as unknown as { triggerAppMenuAction: typeof triggerAppMenuAction }).triggerAppMenuAction =
  triggerAppMenuAction;
const params = new URLSearchParams(window.location.search);
// `?lang=pseudo` falls back to English, so English becomes the pseudo-locale.
if (params.get('lang') === 'pseudo') {
  i18n.addResourceBundle('en', 'translation', pseudoLocalize(en), true, true);
}
// The rows below point at a connection no pane opens, so it is named the way
// the app remembers any connection's name once it has been open.
transferStore.rememberConnectionLabels(new Map([['visual-remote', 'Production']]));
transferStore.setTransfersStore({
  upload: {
    id: 'upload',
    direction: 'up',
    name: 'release-notes.md',
    protocol: 'sftp',
    status: 'progress',
    bytes: 11_264,
    total: 18_432,
    startedAt: Date.now() - 8_000,
    connectionId: 'visual-remote',
    localFile: 'C:\\Users\\developer\\Projects\\release-notes.md',
    remoteTarget: '/var/www/release-notes.md',
  },
  // Named long enough to overflow the "File" column, so every baseline shows
  // a `.truncated` label — the one place the shared `--truncate-fade` token
  // is under test, and the only way a regression in its direction (it has to
  // mirror in RTL) fails a check instead of shipping.
  queued: {
    id: 'queued',
    direction: 'up',
    name: 'quarterly-infrastructure-migration-plan-final-revision.tar.gz',
    protocol: 'sftp',
    status: 'queued',
    bytes: 0,
    total: 41_943_040,
    startedAt: Date.now() - 2_000,
    connectionId: 'visual-remote',
    localFile:
      'C:\\Users\\developer\\Projects\\quarterly-infrastructure-migration-plan-final-revision.tar.gz',
    remoteTarget: '/var/www/quarterly-infrastructure-migration-plan-final-revision.tar.gz',
  },
  download: {
    id: 'download',
    direction: 'down',
    name: 'robots.txt',
    protocol: 'sftp',
    status: 'done',
    bytes: 248,
    total: 248,
    startedAt: Date.now() - 12_000,
    connectionId: 'visual-remote',
    remoteFile: '/var/www/robots.txt',
    localTarget: 'C:\\Users\\developer\\Projects\\robots.txt',
  },
});

const security = params.get('security');
if (security && !(security in PROMPTS)) throw new Error(`Unknown ?security=${security}`);
if (security) {
  installSecurityConfirmation(security as keyof typeof PROMPTS, params.get('lang') ?? 'en');
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root visual test container.');

createRoot(root).render(
  <ErrorBoundary>
    <I18nextProvider i18n={i18n}>
      {security ? <SecurityConfirmation requestId="visual" /> : <Application />}
    </I18nextProvider>
  </ErrorBoundary>,
);
