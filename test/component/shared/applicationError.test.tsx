import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import AppBanners from '../../../src/app/AppBanners.tsx';
import { useApplicationError } from '../../../src/app/useApplicationError.ts';
import StatusStripMessage from '../../../src/components/StatusStripMessage.tsx';
import { createSettingsApi } from '../../../src/platform/api/settings.ts';
import { createSitesApi } from '../../../src/platform/api/sites.ts';
import type { InvokeFn, InvokeResult } from '../../../src/platform/ipcContracts.ts';

test('repeated settings and bookmarks reads show one storage warning without replacing other errors', async () => {
  const { result } = renderHook(() => useApplicationError());
  for (const code of ['unreadable', 'recovered', 'newer'] as const) {
    const warnings = [{ file: 'settings.json', code }];
    const invoke: InvokeFn = async <T,>(command: string) =>
      (command === 'settings_get'
        ? { storageWarnings: warnings }
        : { sites: [], warnings }) as InvokeResult<T>;
    const settings = createSettingsApi(invoke);
    const sites = createSitesApi(invoke);
    act(() => result.current.reportError('An independent failure', 'pane:a'));
    await act(async () => {
      await settings.get();
      await sites.list();
    });
    const first = result.current.errorMessages.find((message) =>
      message.text.includes('settings.json'),
    )!;
    assert.ok(first);
    await act(async () => {
      await settings.get();
      await sites.list();
    });
    assert.equal(result.current.errorMessages.length, 2);
    assert.equal(result.current.errorMessages[0]?.id, first.id);
    assert.equal(result.current.errorMessages[0]?.text, first.text);
    assert.equal(result.current.errorMessages[1]?.text, 'An independent failure');
    act(() => result.current.dismissError());
  }
});

test('automatic withdrawal distinguishes error objects with the same text', () => {
  const { result } = renderHook(() => useApplicationError());
  const first = { message: 'Same failure' };
  const second = { message: 'Same failure' };
  act(() => {
    result.current.reportError(first);
    result.current.reportError(second);
  });
  assert.equal(result.current.errorMessages.length, 2);
  act(() => result.current.withdrawError(first));
  assert.equal(result.current.errorMessages.length, 1);
  assert.equal(result.current.errorMessages[0]?.raw, second);
  act(() => result.current.withdrawError(second));
  assert.deepEqual(result.current.errorMessages, []);
});

test('automatic withdrawal removes only the operation that recovered', () => {
  const { result } = renderHook(() => useApplicationError());
  for (const second of ['Same failure', 'Different failure']) {
    act(() => {
      result.current.reportError('Same failure', 'pane:a');
      result.current.reportError(second, 'pane:b');
    });
    assert.equal(result.current.errorMessages.length, 2);
    act(() => result.current.withdrawError('Same failure', 'pane:a'));
    assert.equal(result.current.errorMessages.length, 1);
    assert.equal(result.current.errorMessages[0]?.owner, 'pane:b');
    assert.equal(result.current.errorMessages[0]?.raw, second);
    act(() => result.current.withdrawError(second, 'pane:b'));
    assert.deepEqual(result.current.errorMessages, []);
  }
});

test('one owner updates in place and the stack keeps the newest ten', () => {
  const { result } = renderHook(() => useApplicationError());
  act(() => {
    for (let i = 1; i <= 11; i += 1) {
      result.current.reportError(`Err ${i}`, `owner-${i}`);
    }
    result.current.reportError('Err 5 updated', 'owner-5');
  });
  assert.equal(result.current.errorMessages.length, 10);
  assert.deepEqual(
    result.current.errorMessages.slice(0, 3).map((item) => item.text),
    ['Err 5 updated', 'Err 11', 'Err 10'],
  );
  assert.equal(
    result.current.errorMessages.some((item) => item.text === 'Err 1'),
    false,
  );
  act(() => result.current.dismissError(result.current.errorMessages[1]!.id));
  assert.deepEqual(
    result.current.errorMessages.slice(0, 2).map((item) => item.text),
    ['Err 5 updated', 'Err 10'],
  );
  act(() => result.current.reportError('', 'owner-5'));
  assert.equal(result.current.errorMessages[0]?.text, 'Err 10');
});

test('banners page through stacked errors and close independently of secret notices', () => {
  const dismiss: number[] = [];
  let noticeDismissed = false;
  render(
    <AppBanners
      errorMessages={[
        { id: 1, text: 'First', raw: 'First' },
        { id: 2, text: 'Second', raw: 'Second' },
      ]}
      onDismissError={(id) => dismiss.push(id)}
      legacyPasswordNotice
      onDismissLegacyPasswordNotice={() => {
        noticeDismissed = true;
      }}
      plaintextSecretNotice={false}
      onDismissPlaintextSecretNotice={() => undefined}
      secretNotPersistedNotice={false}
      onDismissSecretNotPersistedNotice={() => undefined}
    />,
  );
  assert.ok(screen.getByText('First'));
  assert.ok(screen.getByText('1/2'));
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  assert.ok(screen.getByText('Second'));
  assert.ok(screen.getByText('2/2'));

  const closeButtons = screen.getAllByRole('button', { name: 'Close' });
  assert.equal(closeButtons.length, 2);
  fireEvent.click(closeButtons[0]!);
  assert.deepEqual(dismiss, [2]);
  assert.equal(noticeDismissed, false);

  fireEvent.click(closeButtons[1]!);
  assert.equal(noticeDismissed, true);
});

test('secretNotPersistedNotice renders as an error alert with error text styling', () => {
  let dismissed = false;
  render(
    <AppBanners
      errorMessages={[]}
      onDismissError={() => undefined}
      legacyPasswordNotice={false}
      onDismissLegacyPasswordNotice={() => undefined}
      plaintextSecretNotice={false}
      onDismissPlaintextSecretNotice={() => undefined}
      secretNotPersistedNotice
      onDismissSecretNotPersistedNotice={() => {
        dismissed = true;
      }}
    />,
  );
  const alert = screen.getByRole('alert');
  const message = alert.querySelector('span');
  assert.ok(message);
  assert.ok(message.classList.contains('conn-error'));
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  assert.equal(dismissed, true);
});

test('StatusStripMessage copies its text to the clipboard and dismisses cleanly', () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const onDismiss = vi.fn();
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  try {
    render(
      <StatusStripMessage
        className="pane-error-bar"
        tone="error"
        message="Permission denied"
        onDismiss={onDismiss}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    assert.deepEqual(writeText.mock.calls, [['Permission denied']]);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    assert.equal(onDismiss.mock.calls.length, 1);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('StatusStripMessage waits for its close animation and cancels closing when a new message arrives', async () => {
  let finishFade!: () => void;
  const onDismiss = vi.fn();
  const { rerender } = render(
    <StatusStripMessage tone="error" message="First failure" onDismiss={onDismiss} />,
  );
  const alert = screen.getByRole('alert');
  Object.defineProperty(alert, 'getAnimations', {
    configurable: true,
    value: () => [
      {
        finished: new Promise<void>((resolve) => {
          finishFade = resolve;
        }),
      },
    ],
  });

  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  assert.equal(alert.classList.contains('is-closing'), true);
  assert.equal(onDismiss.mock.calls.length, 0);

  // A replacement message cancels the outgoing close instead of dismissing the new error.
  rerender(<StatusStripMessage tone="error" message="Second failure" onDismiss={onDismiss} />);
  assert.equal(alert.classList.contains('is-closing'), false);
  await act(async () => {
    finishFade();
    await Promise.resolve();
  });
  assert.equal(onDismiss.mock.calls.length, 0);

  // Closing the replacement waits for its animation and then invokes onDismiss once.
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  assert.equal(alert.classList.contains('is-closing'), true);
  assert.equal(onDismiss.mock.calls.length, 0);
  await act(async () => {
    finishFade();
    await Promise.resolve();
  });
  assert.equal(onDismiss.mock.calls.length, 1);
});

test('useApplicationError records timestamps on reported errors and AppBanners formats them', () => {
  const now = vi.spyOn(Date, 'now');
  now.mockReturnValue(1_700_000_001_000);
  try {
    const { result } = renderHook(() => useApplicationError());
    act(() => result.current.reportError('Server stopped responding', 'pane:b'));
    assert.equal(result.current.errorMessages[0]?.timestamp, 1_700_000_001_000);

    now.mockReturnValue(1_700_000_005_000);
    act(() => result.current.setErrorMessage('Manual failure'));
    assert.equal(result.current.errorMessages[0]?.timestamp, 1_700_000_005_000);

    // Repeating identical manual text preserves its original timestamp.
    now.mockReturnValue(1_700_000_009_000);
    act(() => result.current.setErrorMessage('Manual failure'));
    assert.equal(result.current.errorMessages[0]?.timestamp, 1_700_000_005_000);

    const { container } = render(
      <AppBanners
        errorMessages={result.current.errorMessages}
        formatErrorTime={(ts) => (ts === 1_700_000_005_000 ? '01:13:10' : '01:13:06')}
        onDismissError={() => undefined}
        legacyPasswordNotice={false}
        onDismissLegacyPasswordNotice={() => undefined}
        plaintextSecretNotice={false}
        onDismissPlaintextSecretNotice={() => undefined}
        secretNotPersistedNotice={false}
        onDismissSecretNotPersistedNotice={() => undefined}
      />,
    );
    assert.equal(container.querySelector('.status-strip-error-time')?.textContent, '01:13:10');
  } finally {
    now.mockRestore();
  }
});
