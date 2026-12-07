import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import ViewToolbar from '../../../src/app/ViewToolbar.tsx';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../../src/app/AppDialogs.tsx', () => ({
  preloadSettingsDialog: vi.fn(() => Promise.resolve()),
}));

function renderToolbar(vault: { configured: boolean; locked: boolean } | null) {
  const toggleVault = vi.fn();
  const noop = () => undefined;
  const view = render(
    <ViewToolbar
      showLocalPane
      toggleLocalPane={noop}
      showRemotePane
      toggleRemotePane={noop}
      showTransferQueue
      toggleTransferQueue={noop}
      logEnabled={false}
      toggleLog={noop}
      effectivePaneOrientation="horizontal"
      paneOrientation="horizontal"
      windowNarrow={false}
      togglePaneOrientation={noop}
      hasActiveTransfers={false}
      hasPausedTransfers={false}
      hasPausableTransfers={false}
      canResumeAllTransfers={false}
      pauseAllTransfers={noop}
      resumeAllTransfers={noop}
      hasRetryableTransfers={false}
      stopAllTransfers={noop}
      retryAllTransfers={noop}
      refreshBothPanes={noop}
      vault={vault}
      toggleVault={toggleVault}
    />,
  );
  return { ...view, toggleVault };
}

test('the vault lock shows once a master password is set, and says what a click does', () => {
  renderToolbar(null).unmount();
  expect(screen.queryByRole('button', { name: /Vault$/ })).toBeNull();
  renderToolbar({ configured: false, locked: true }).unmount();
  expect(screen.queryByRole('button', { name: /Vault$/ })).toBeNull();

  const locked = renderToolbar({ configured: true, locked: true });
  fireEvent.click(screen.getByRole('button', { name: 'viewToolbar.unlockVault' }));
  expect(locked.toggleVault).toHaveBeenCalledOnce();
  locked.unmount();

  renderToolbar({ configured: true, locked: false });
  expect(screen.getByRole('button', { name: 'viewToolbar.lockVault' }).className).toContain(
    'is-unlocked',
  );
});

test('clicking the settings button opens the settings dialog without blurring focus', () => {
  const openSettings = vi.fn();
  const noop = () => undefined;
  render(
    <ViewToolbar
      showLocalPane
      toggleLocalPane={noop}
      showRemotePane={false}
      toggleRemotePane={noop}
      showTransferQueue
      toggleTransferQueue={noop}
      logEnabled={false}
      toggleLog={noop}
      effectivePaneOrientation="vertical"
      paneOrientation="vertical"
      windowNarrow={false}
      togglePaneOrientation={noop}
      hasActiveTransfers={false}
      hasPausedTransfers={false}
      hasPausableTransfers={false}
      canResumeAllTransfers={false}
      pauseAllTransfers={noop}
      resumeAllTransfers={noop}
      hasRetryableTransfers={false}
      stopAllTransfers={noop}
      retryAllTransfers={noop}
      refreshBothPanes={noop}
      openSettings={openSettings}
    />,
  );

  const settings = screen.getByRole('button', { name: 'settings.shortcuts.actions.openSettings' });
  settings.focus();
  fireEvent.click(settings);
  expect(openSettings).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(settings);

  expect(
    screen.getByRole('button', { name: 'viewToolbar.toggleLeftPane' }).getAttribute('aria-pressed'),
  ).toBe('true');
  expect(
    screen
      .getByRole('button', { name: 'viewToolbar.toggleRightPane' })
      .getAttribute('aria-pressed'),
  ).toBe('false');
  expect(
    screen
      .getByRole('button', { name: 'viewToolbar.toggleTransferQueue' })
      .getAttribute('aria-pressed'),
  ).toBe('true');
  expect(
    screen.getByRole('button', { name: 'viewToolbar.toggleLog' }).getAttribute('aria-pressed'),
  ).toBe('false');
  expect(
    screen.getByRole('button', { name: 'menu.view.stackedPanes' }).getAttribute('aria-pressed'),
  ).toBe('true');
});
