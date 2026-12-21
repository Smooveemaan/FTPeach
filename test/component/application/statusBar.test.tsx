import { StrictMode } from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import StatusBar from '../../../src/app/StatusBar.tsx';
import UpdateStatus from '../../../src/app/UpdateStatus.tsx';
import { useLogLines } from '../../../src/features/logs/useLogLines.ts';
import { readyUnsubscribe } from '../../../src/platform/ipcContracts.ts';
import type { LogEntry } from '../../../src/shared/logEntry.ts';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => vi.restoreAllMocks());

function renderBar(notice: string) {
  return render(barElement(notice));
}

test('update actions download an available version and install only a downloaded version', () => {
  const onDownload = vi.fn();
  const onInstall = vi.fn();
  const view = render(
    <UpdateStatus
      update={{ state: 'available', version: '2.0.0' }}
      onDownload={onDownload}
      onInstall={onInstall}
    />,
  );
  fireEvent.click(screen.getByText('update.availableAction'));
  expect(onDownload).toHaveBeenCalledOnce();
  expect(onInstall).not.toHaveBeenCalled();
  view.rerender(
    <UpdateStatus
      update={{ state: 'downloading', version: '2.0.0', percent: 50 }}
      onDownload={onDownload}
      onInstall={onInstall}
    />,
  );
  expect(screen.queryByRole('button')).toBeNull();
  view.rerender(
    <UpdateStatus
      update={{ state: 'downloaded', version: '2.0.0' }}
      onDownload={onDownload}
      onInstall={onInstall}
    />,
  );
  fireEvent.click(screen.getByText('update.installAction'));
  expect(onInstall).toHaveBeenCalledOnce();
});

function barElement(
  notice: string,
  extra: {
    syncBrowsing?: boolean;
    extendedLogging?: boolean;
    onOpenLoggingSettings?: () => void;
  } = {},
) {
  return (
    <StatusBar
      status={{} as never}
      syncBrowsing={extra.syncBrowsing ?? false}
      extendedLogging={extra.extendedLogging ?? false}
      onOpenLoggingSettings={extra.onOpenLoggingSettings}
      connectionVisualState="idle"
      activeTransfersCount={0}
      hasPausedTransfers={false}
      update={<span className="status-update">v2.0.0</span>}
      notice={notice ? { text: notice, short: notice, id: 1 } : undefined}
    />
  );
}

test.each([
  ['Imported', false],
  ['', true],
])('notice=%j keeps the connection status, transfers and update: %s', (notice, shown) => {
  renderBar(notice);
  expect(screen.getByRole('status').textContent).toBe(notice.repeat(2));
  expect(screen.queryByText('statusBar.status.disconnected') !== null).toBe(shown);
  expect(screen.queryByText('statusBar.transfers') !== null).toBe(shown);
  expect(screen.queryByText('v2.0.0') !== null).toBe(shown);
});

test('a message fades the status out, takes its place, and fades it back in', () => {
  const view = renderBar('');
  const bar = () => view.container.querySelector('.status-bar')!;
  const statusText = () => screen.queryByText('statusBar.status.disconnected');
  // jsdom has no AnimationEvent, so React listens for the prefixed name there.
  const finishFade = () =>
    fireEvent(statusText()!, new Event('webkitAnimationEnd', { bubbles: true }));
  expect(bar().className).toBe('status-bar');

  view.rerender(barElement('Imported'));
  expect(bar().className).toBe('status-bar is-leaving');
  expect(screen.getByRole('status').textContent).toBe('');
  finishFade();
  expect(bar().className).toBe('status-bar is-notice');
  expect(statusText()).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('ImportedImported');

  view.rerender(barElement(''));
  expect(bar().className).toBe('status-bar is-returning');
  expect(statusText()).not.toBeNull();
  finishFade();
  expect(bar().className).toBe('status-bar');
});

test('quitPending separates its status label from the Cancel button with a bullet', () => {
  const onCancel = vi.fn();
  const { container } = render(
    <StatusBar
      status={{} as never}
      syncBrowsing={false}
      connectionVisualState="idle"
      activeTransfersCount={1}
      hasPausedTransfers={false}
      quitPending={{ onCancel }}
    />,
  );
  const label = container.querySelector('.status-quit-label');
  const sep = container.querySelector('.status-quit-sep');
  expect(label?.textContent).toBe('statusBar.quitPending');
  expect(sep?.textContent).toBe('·');
  fireEvent.click(screen.getByRole('button', { name: 'statusBar.cancelQuit' }));
  expect(onCancel).toHaveBeenCalledOnce();
});

test('extended diagnostic log indicator renders as a bug icon separated by a bullet when sync follows and opens Logging settings', () => {
  const onOpenLoggingSettings = vi.fn();
  const view = render(
    barElement('', { syncBrowsing: true, extendedLogging: false, onOpenLoggingSettings }),
  );
  expect(view.container.querySelector('.status-debug-indicator')).toBeNull();
  expect(view.container.querySelector('.status-debug-sep')).toBeNull();

  view.rerender(
    barElement('', { syncBrowsing: true, extendedLogging: true, onOpenLoggingSettings }),
  );
  const button = screen.getByRole('button', { name: 'statusBar.debugLoggingTooltip' });
  expect(button.getAttribute('data-tooltip')).toBe('statusBar.debugLoggingTooltip');
  expect(button.textContent).toBe('');
  expect(button.querySelector('svg')).not.toBeNull();
  expect(view.container.querySelector('.status-debug-sep')?.textContent).toBe('·');
  fireEvent.click(button);
  expect(onOpenLoggingSettings).toHaveBeenCalledOnce();

  // Hidden while a status notice owns the bar.
  view.rerender(
    barElement('Imported', { syncBrowsing: true, extendedLogging: true, onOpenLoggingSettings }),
  );
  const statusText = screen.getByText('statusBar.status.disconnected');
  fireEvent(statusText, new Event('webkitAnimationEnd', { bubbles: true }));
  expect(view.container.querySelector('.status-debug-indicator')).toBeNull();
  expect(view.container.querySelector('.status-debug-sep')).toBeNull();
});

test('extended diagnostic log bullet hides when no sync indicator follows it', () => {
  const { container } = render(
    <StatusBar
      status={{} as never}
      syncBrowsing={false}
      extendedLogging={true}
      connectionVisualState="transferring"
      activeTransfersCount={1}
      hasPausedTransfers={false}
    />,
  );
  expect(container.querySelector('.status-debug-indicator')).not.toBeNull();
  expect(container.querySelector('.status-debug-sep')).toBeNull();
});

test('StatusBar log activity pulse stays quiet on initial history and clear, and fires on every live advancing batch', async () => {
  let send!: (_batch: LogEntry[]) => void;
  const logApi = {
    recent: vi.fn(async (): Promise<LogEntry[]> => [
      { seq: 1000, line: 'old', kind: 'status', ts: 1, connectionId: 'c1' },
    ]),
    onMessage: vi.fn((callback: (_batch: LogEntry[]) => void) => {
      send = callback;
      return readyUnsubscribe(() => {});
    }),
  };
  const view = render(<StrictMode>{barElement('')}</StrictMode>);
  const pulse = () => view.container.querySelector('.line-pulse') as SVGSVGElement;
  const mountedSvg = pulse();
  expect(mountedSvg.classList.contains('lit')).toBe(false);

  const logs = renderHook(() => useLogLines(true, logApi));
  try {
    await waitFor(() => expect(logs.result.current.lines).toHaveLength(1));
    expect(pulse()).toBe(mountedSvg);
    expect(pulse().classList.contains('lit')).toBe(false);

    // Clearing logs must not trigger a pulse.
    act(() => logs.result.current.clear());
    expect(pulse()).toBe(mountedSvg);
    expect(pulse().classList.contains('lit')).toBe(false);

    // Duplicate seq stays quiet.
    act(() => send([{ seq: 1000, line: 'dup', kind: 'status', ts: 1, connectionId: 'c1' }]));
    expect(pulse()).toBe(mountedSvg);
    expect(pulse().classList.contains('lit')).toBe(false);

    // Live advancing entries trigger pulses even when the log ring buffer is full.
    act(() => send([{ seq: 1001, line: 'live 1', kind: 'status', ts: 2, connectionId: 'c1' }]));
    const afterFirstAdvance = pulse();
    expect(afterFirstAdvance).not.toBe(mountedSvg);
    expect(afterFirstAdvance.classList.contains('lit')).toBe(true);

    act(() => send([{ seq: 1002, line: 'live 2', kind: 'status', ts: 3, connectionId: 'c1' }]));
    const afterSecondAdvance = pulse();
    expect(afterSecondAdvance).not.toBe(afterFirstAdvance);
    expect(afterSecondAdvance.classList.contains('lit')).toBe(true);
  } finally {
    logs.unmount();
  }
});

test('under prefers-reduced-motion, status notices swap immediately without waiting for animationend', () => {
  const originalMatchMedia = window.matchMedia;
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
    })),
  );
  try {
    const view = renderBar('');
    const bar = () => view.container.querySelector('.status-bar')!;
    expect(bar().className).toBe('status-bar');

    view.rerender(barElement('Imported'));
    expect(bar().className).toBe('status-bar is-notice');
    expect(screen.getByRole('status').textContent).toBe('ImportedImported');

    view.rerender(barElement(''));
    expect(bar().className).toBe('status-bar');
    expect(screen.getByText('statusBar.status.disconnected')).not.toBeNull();
  } finally {
    vi.stubGlobal('matchMedia', originalMatchMedia);
  }
});

test('quiet support prompt renders inline, invokes open/dismiss, and yields to quitPending and notices', () => {
  const onOpen = vi.fn();
  const onDismiss = vi.fn();
  const view = render(
    <StatusBar
      status={{} as never}
      syncBrowsing={false}
      connectionVisualState="connected"
      activeTransfersCount={0}
      hasPausedTransfers={false}
      supportPrompt={{ onOpen, onDismiss }}
    />,
  );

  expect(view.container.querySelector('.status-support-heart')).not.toBeNull();
  expect(screen.getByText('statusBar.supportPromptText')).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'aboutDialog.waysToHelp' }));
  expect(onOpen).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'common.close' }));
  expect(onDismiss).toHaveBeenCalledOnce();

  // Yields to quitPending.
  view.rerender(
    <StatusBar
      status={{} as never}
      syncBrowsing={false}
      connectionVisualState="connected"
      activeTransfersCount={0}
      hasPausedTransfers={false}
      quitPending={{ onCancel: vi.fn() }}
      supportPrompt={{ onOpen, onDismiss }}
    />,
  );
  expect(view.container.querySelector('.status-support')).toBeNull();

  // Yields to an active status notice.
  view.rerender(
    <StatusBar
      status={{} as never}
      syncBrowsing={false}
      connectionVisualState="connected"
      activeTransfersCount={0}
      hasPausedTransfers={false}
      notice={{ id: 1, text: 'Up to date', short: 'Up to date' }}
      supportPrompt={{ onOpen, onDismiss }}
    />,
  );
  const statusText = screen.getByText('statusBar.status.connected');
  fireEvent(statusText, new Event('webkitAnimationEnd', { bubbles: true }));
  expect(view.container.querySelector('.status-support')).toBeNull();
});
