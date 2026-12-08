import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import ViewToolbar from '../../../src/app/ViewToolbar.tsx';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../../src/app/AppDialogs.tsx', () => ({
  preloadSettingsDialog: vi.fn(() => Promise.resolve()),
}));

afterEach(() => {
  document.documentElement.dir = '';
});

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

test('toolbar keeps a single Tab stop and moves across enabled buttons with arrows, Home, End and RTL', () => {
  const noop = () => undefined;
  render(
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
      openSettings={noop}
    />,
  );

  const toolbar = screen.getByRole('toolbar', { name: 'menu.view.title' });
  const buttons = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button'));
  const enabled = buttons.filter((btn) => !btn.disabled);
  expect(buttons.filter((btn) => btn.tabIndex === 0)).toEqual([enabled[0]]);

  enabled[0]!.focus();
  fireEvent.keyDown(enabled[0]!, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(enabled[1]);
  expect(buttons.filter((btn) => btn.tabIndex === 0)).toEqual([enabled[1]]);

  // End jumps to the last enabled button (Settings), skipping disabled pause/stop buttons.
  fireEvent.keyDown(enabled[1]!, { key: 'End' });
  expect(document.activeElement).toBe(enabled.at(-1));

  // Wrapping forward returns to the first enabled button.
  fireEvent.keyDown(enabled.at(-1)!, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(enabled[0]);

  // RTL mirrors horizontal arrows.
  document.documentElement.dir = 'rtl';
  fireEvent.keyDown(enabled[0]!, { key: 'ArrowLeft' });
  expect(document.activeElement).toBe(enabled[1]);
  fireEvent.keyDown(enabled[1]!, { key: 'Home' });
  expect(document.activeElement).toBe(enabled[0]);
});

test('stopped transfers put Retry in the Play/Pause slot while keeping Stop disabled in its own slot', () => {
  const noop = () => undefined;
  const pauseAllTransfers = vi.fn();
  const resumeAllTransfers = vi.fn();
  const stopAllTransfers = vi.fn();
  const retryAllTransfers = vi.fn();
  const refreshBothPanes = vi.fn();

  const baseProps = {
    showLocalPane: true,
    toggleLocalPane: noop,
    showRemotePane: true,
    toggleRemotePane: noop,
    showTransferQueue: true,
    toggleTransferQueue: noop,
    logEnabled: false,
    toggleLog: noop,
    effectivePaneOrientation: 'horizontal' as const,
    paneOrientation: 'horizontal' as const,
    windowNarrow: false,
    togglePaneOrientation: noop,
    pauseAllTransfers,
    resumeAllTransfers,
    stopAllTransfers,
    retryAllTransfers,
    refreshBothPanes,
  };

  const { rerender } = render(
    <ViewToolbar
      {...baseProps}
      hasActiveTransfers={false}
      hasPausedTransfers={false}
      hasPausableTransfers={false}
      canResumeAllTransfers={false}
      hasRetryableTransfers
    />,
  );

  const retryBtn = screen.getByRole<HTMLButtonElement>('button', {
    name: 'viewToolbar.retryAllStopped',
  });
  const stopBtn = screen.getByRole<HTMLButtonElement>('button', {
    name: 'viewToolbar.stopActive',
  });
  expect(retryBtn.disabled).toBe(false);
  expect(stopBtn.disabled).toBe(true);
  expect(retryBtn.nextElementSibling).toBe(stopBtn);

  fireEvent.click(stopBtn);
  expect(stopAllTransfers).not.toHaveBeenCalled();
  expect(retryAllTransfers).not.toHaveBeenCalled();

  fireEvent.click(retryBtn);
  expect(retryAllTransfers).toHaveBeenCalledWith(refreshBothPanes);

  // Paused transfers take Resume in the first slot while Stop stays active beside it.
  rerender(
    <ViewToolbar
      {...baseProps}
      hasActiveTransfers={false}
      hasPausedTransfers
      hasPausableTransfers={false}
      canResumeAllTransfers
      hasRetryableTransfers
    />,
  );

  const resumeBtn = screen.getByRole<HTMLButtonElement>('button', {
    name: 'viewToolbar.resumeAllPaused',
  });
  const activeStopBtn = screen.getByRole<HTMLButtonElement>('button', {
    name: 'viewToolbar.stopActive',
  });
  expect(resumeBtn.disabled).toBe(false);
  expect(activeStopBtn.disabled).toBe(false);
  expect(resumeBtn.nextElementSibling).toBe(activeStopBtn);

  fireEvent.click(resumeBtn);
  expect(resumeAllTransfers).toHaveBeenCalledWith(refreshBothPanes);

  // Non-pausable active transfers keep the WebDAV-unsupported Pause slot disabled instead of showing Retry.
  rerender(
    <ViewToolbar
      {...baseProps}
      hasActiveTransfers
      hasPausedTransfers={false}
      hasPausableTransfers={false}
      canResumeAllTransfers={false}
      hasRetryableTransfers
    />,
  );

  const pauseBtn = screen.getByRole<HTMLButtonElement>('button', {
    name: 'viewToolbar.pauseUnsupportedWebdav',
  });
  expect(pauseBtn.disabled).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'viewToolbar.stopActive' }).disabled,
  ).toBe(false);
});
