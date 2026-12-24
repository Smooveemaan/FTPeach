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
      stopAllTransfers={noop}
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
      stopAllTransfers={noop}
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
      stopAllTransfers={noop}
      refreshBothPanes={noop}
      openSettings={noop}
    />,
  );

  // Refresh stands alone immediately before the pinned Pause/Resume + Stop group.
  const toolbar = screen.getByRole('toolbar', { name: 'menu.view.title' });
  const refresh = toolbar.querySelector<HTMLButtonElement>('[data-action="refresh-panes"]')!;
  const pause = toolbar.querySelector<HTMLButtonElement>('[data-action="transfer-pause-all"]')!;
  const stop = toolbar.querySelector<HTMLButtonElement>('[data-action="transfer-stop-all"]')!;
  expect(refresh.parentElement).toBe(toolbar);
  expect(pause.closest('.btn-group')).not.toBeNull();
  expect(refresh.nextElementSibling).toBe(pause.closest('.btn-group'));
  expect(pause.nextElementSibling).toBe(stop);

  const buttons = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button'));
  const enabled = buttons.filter((btn) => !btn.disabled);
  expect(buttons.filter((btn) => btn.tabIndex === 0)).toEqual([enabled[0]]);

  enabled[0]!.focus();
  fireEvent.keyDown(enabled[0]!, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(enabled[1]);
  expect(buttons.filter((btn) => btn.tabIndex === 0)).toEqual([enabled[1]]);

  // End jumps to the last enabled button (Settings).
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

test('queue controls stay pinned right of Refresh regardless of Transfers visibility and never switch to Retry', () => {
  const noop = () => undefined;
  const pauseAllTransfers = vi.fn();
  const resumeAllTransfers = vi.fn();
  const stopAllTransfers = vi.fn();
  const refreshBothPanes = vi.fn();

  const baseProps = {
    showLocalPane: true,
    toggleLocalPane: noop,
    showRemotePane: true,
    toggleRemotePane: noop,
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
    refreshBothPanes,
  };

  // Transfers open & idle: disabled Pause + Stop sit right of Refresh in their own group.
  const { container, rerender } = render(
    <ViewToolbar
      {...baseProps}
      showTransferQueue
      hasActiveTransfers={false}
      hasPausedTransfers={false}
      hasPausableTransfers={false}
      canResumeAllTransfers={false}
    />,
  );
  const idlePause = screen.getByRole<HTMLButtonElement>('button', {
    name: 'viewToolbar.pauseActive',
  });
  const idleStop = screen.getByRole<HTMLButtonElement>('button', {
    name: 'viewToolbar.stopActive',
  });
  const refreshBtn = container.querySelector<HTMLButtonElement>('[data-action="refresh-panes"]')!;
  expect(idlePause.disabled).toBe(true);
  expect(idleStop.disabled).toBe(true);
  expect(idlePause.nextElementSibling).toBe(idleStop);
  expect(idleStop.nextElementSibling).toBeNull();
  expect(refreshBtn.closest('.btn-group')).toBeNull();
  expect(refreshBtn.nextElementSibling).toBe(idlePause.closest('.btn-group'));
  expect(screen.queryByRole('button', { name: 'viewToolbar.retryAllStopped' })).toBeNull();

  // Active pausable transfers arm and enable both Pause and Stop even when Transfers is open.
  rerender(
    <ViewToolbar
      {...baseProps}
      showTransferQueue
      hasActiveTransfers
      hasPausedTransfers={false}
      hasPausableTransfers
      canResumeAllTransfers={false}
    />,
  );
  const activePause = screen.getByRole<HTMLButtonElement>('button', {
    name: 'viewToolbar.pauseActive',
  });
  const activeStop = screen.getByRole<HTMLButtonElement>('button', {
    name: 'viewToolbar.stopActive',
  });
  expect(activePause.disabled).toBe(false);
  expect(activeStop.disabled).toBe(false);
  fireEvent.click(activePause);
  fireEvent.click(activeStop);
  expect(pauseAllTransfers).toHaveBeenCalledOnce();
  expect(stopAllTransfers).toHaveBeenCalledOnce();

  // Paused transfers take Resume in the first slot while Stop stays active beside it.
  rerender(
    <ViewToolbar
      {...baseProps}
      showTransferQueue={false}
      hasActiveTransfers={false}
      hasPausedTransfers
      hasPausableTransfers={false}
      canResumeAllTransfers
    />,
  );

  const resumeBtn = screen.getByRole<HTMLButtonElement>('button', {
    name: 'viewToolbar.resumeAllPaused',
  });
  const pausedStopBtn = screen.getByRole<HTMLButtonElement>('button', {
    name: 'viewToolbar.stopActive',
  });
  expect(resumeBtn.disabled).toBe(false);
  expect(pausedStopBtn.disabled).toBe(false);
  expect(resumeBtn.nextElementSibling).toBe(pausedStopBtn);

  fireEvent.click(resumeBtn);
  expect(resumeAllTransfers).toHaveBeenCalledWith(refreshBothPanes);

  // Non-pausable active transfers disable Pause with a generic tooltip unless WebDAV is the reason.
  rerender(
    <ViewToolbar
      {...baseProps}
      showTransferQueue={false}
      hasActiveTransfers
      hasPausedTransfers={false}
      hasPausableTransfers={false}
      pauseUnsupportedByWebdav={false}
      canResumeAllTransfers={false}
    />,
  );

  const genericPauseBtn = screen.getByRole<HTMLButtonElement>('button', {
    name: 'viewToolbar.pauseUnsupported',
  });
  expect(genericPauseBtn.disabled).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'viewToolbar.stopActive' }).disabled,
  ).toBe(false);

  rerender(
    <ViewToolbar
      {...baseProps}
      showTransferQueue={false}
      hasActiveTransfers
      hasPausedTransfers={false}
      hasPausableTransfers={false}
      pauseUnsupportedByWebdav
      canResumeAllTransfers={false}
    />,
  );

  const webdavPauseBtn = screen.getByRole<HTMLButtonElement>('button', {
    name: 'viewToolbar.pauseUnsupportedWebdav',
  });
  expect(webdavPauseBtn.disabled).toBe(true);
});

test('overflow folding keeps the queue group pinned at exact pixel boundaries', () => {
  const noop = () => undefined;
  // Natural width (settings on, no vault): 126 + 6 + 26 + 6 + 51 + 6 + 0 + 6 + 26 = 253px.
  let toolbarWidth = 253;
  const rectSpy = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(() => ({ width: toolbarWidth }) as DOMRect);
  const baseProps = {
    showLocalPane: true,
    toggleLocalPane: noop,
    showRemotePane: true,
    toggleRemotePane: noop,
    toggleTransferQueue: noop,
    logEnabled: false,
    toggleLog: noop,
    effectivePaneOrientation: 'horizontal' as const,
    paneOrientation: 'horizontal' as const,
    windowNarrow: false,
    togglePaneOrientation: noop,
    hasActiveTransfers: false,
    hasPausedTransfers: false,
    hasPausableTransfers: false,
    canResumeAllTransfers: false,
    pauseAllTransfers: noop,
    resumeAllTransfers: noop,
    stopAllTransfers: noop,
    refreshBothPanes: noop,
    openSettings: noop,
  };
  try {
    // 253px fits all controls; 252px folds Refresh while keeping Pause/Stop pinned.
    const { container, rerender } = render(<ViewToolbar {...baseProps} showTransferQueue />);
    expect(container.querySelector('.toolbar-overflow-anchor')).toBeNull();
    expect(container.querySelector('[data-action="refresh-panes"]')).not.toBeNull();
    expect(container.querySelector('[data-action="transfer-pause-all"]')).not.toBeNull();
    expect(container.querySelector('[data-action="transfer-stop-all"]')).not.toBeNull();

    toolbarWidth = 252;
    rerender(<ViewToolbar {...baseProps} showTransferQueue logEnabled />);
    expect(container.querySelector('.toolbar-overflow-anchor')).not.toBeNull();
    expect(container.querySelector('[data-action="refresh-panes"]')).toBeNull();
    expect(container.querySelector('[data-action="transfer-pause-all"]')).not.toBeNull();
    expect(container.querySelector('[data-action="transfer-stop-all"]')).not.toBeNull();

    // Hiding Transfers does not shift the toolbar width or fold threshold.
    toolbarWidth = 253;
    rerender(<ViewToolbar {...baseProps} showTransferQueue={false} />);
    expect(container.querySelector('.toolbar-overflow-anchor')).toBeNull();
    expect(container.querySelector('[data-action="refresh-panes"]')).not.toBeNull();
    expect(container.querySelector('[data-action="transfer-pause-all"]')).not.toBeNull();
    expect(container.querySelector('[data-action="transfer-stop-all"]')).not.toBeNull();
  } finally {
    rectSpy.mockRestore();
  }
});
