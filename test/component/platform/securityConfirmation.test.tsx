import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import SecurityConfirmation from '../../../src/platform/SecurityConfirmation.tsx';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  respond: vi.fn(),
  close: vi.fn(),
  setSize: vi.fn(),
  language: vi.fn(),
  i18n: {},
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ close: mocks.close, setSize: mocks.setSize }),
}));
vi.mock('../../../src/i18n/index.ts', () => ({
  matchSupportedLanguage: (locale: string) => (locale === 'en' ? locale : null),
  changeLanguage: mocks.language,
  default: { t: (key: string) => key },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: mocks.i18n,
    t: (key: string, values?: Record<string, unknown>) =>
      `${key}${values ? ' ' + JSON.stringify(values) : ''}`,
  }),
}));

const prefix = 'plugin:sensitive|';
beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { ready: Promise.resolve() },
  });
  mocks.respond.mockResolvedValue(undefined);
  mocks.close.mockResolvedValue(undefined);
  mocks.setSize.mockResolvedValue(undefined);
  mocks.language.mockResolvedValue(undefined);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    callback(0);
    return 1;
  });
});

async function open(overrides: Record<string, unknown> = {}) {
  mocks.invoke.mockImplementation((command: string, args: unknown) => {
    if (command === `${prefix}sensitive_confirmation_prompt`)
      return Promise.resolve({
        kind: 'vaultReset',
        locale: 'en',
        requiresReauthentication: false,
        ...overrides,
      });
    if (command === `${prefix}respond_sensitive_confirmation`) return mocks.respond(args);
    return Promise.resolve();
  });
  const view = render(<SecurityConfirmation requestId="request-1" />);
  await screen.findByText('securityConfirmation.title');
  await waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith(`${prefix}sensitive_confirmation_ready`, {
      requestId: 'request-1',
    }),
  );
  return view;
}
const approve = () => screen.getByRole('button', { name: /\.approve/ }) as HTMLButtonElement;

test('loads the request, falls back to English, sizes the window and reports ready', async () => {
  await open({ locale: 'unknown-locale' });
  expect(mocks.invoke).toHaveBeenCalledWith(`${prefix}sensitive_confirmation_prompt`, {
    requestId: 'request-1',
  });
  expect(mocks.language).toHaveBeenCalledWith('en');
  expect(mocks.setSize).toHaveBeenCalledTimes(2);
  expect(approve().disabled).toBe(false);
  const dialog = screen.getByRole('alertdialog', { name: 'securityConfirmation.title' });
  expect(dialog.getAttribute('aria-modal')).toBe('true');
  expect(dialog.getAttribute('aria-describedby')).toBeTruthy();
});

test('sizes the window in physical pixels at the page scale, no larger than the screen', async () => {
  vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(1.5);
  vi.spyOn(window.screen, 'availWidth', 'get').mockReturnValue(1920);
  vi.spyOn(window.screen, 'availHeight', 'get').mockReturnValue(100);
  await open();
  const [width, height] = [
    mocks.setSize.mock.lastCall?.[0].width,
    mocks.setSize.mock.lastCall?.[0].height,
  ];
  // 440 CSS pixels at 150 %; jsdom lays nothing out, so the height is the
  // screen's 100 CSS pixels at most.
  expect(width).toBe(660);
  expect(height).toBeLessThanOrEqual(150);
});

test('a hidden WebKit window with zero height gets a valid initial size', async () => {
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(0);
  vi.spyOn(window.screen, 'availHeight', 'get').mockReturnValue(768);
  await open();
  expect(mocks.setSize.mock.calls[0]?.[0].height).toBeGreaterThan(0);
});

test('Linux fills the allocated viewport after the native confirmation is shown', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Linux');
  const view = await open();
  const modal = view.container.querySelector<HTMLElement>('.security-confirmation')!;
  expect(modal.style.width).toBe('');
  expect(modal.style.height).toBe('');
});

test('a hidden window reports ready without waiting for an animation frame', async () => {
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  await open();
  expect(mocks.invoke).toHaveBeenCalledWith(`${prefix}sensitive_confirmation_ready`, {
    requestId: 'request-1',
  });
});

test.each([0.8, 1, 1.5])(
  'macOS prepares the complete layout at interface scale %s without viewport events',
  async (interfaceScale) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Macintosh');
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(2);
    vi.spyOn(window.screen, 'availWidth', 'get').mockReturnValue(1920);
    vi.spyOn(window.screen, 'availHeight', 'get').mockReturnValue(1080);
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(460);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(170);
    const view = await open({ interfaceScale });
    const modal = view.container.querySelector<HTMLElement>('.security-confirmation')!;
    const finalSize = mocks.setSize.mock.lastCall![0];
    expect(finalSize.width).toBe(Math.max(440 * interfaceScale, 400) * 2);
    expect(finalSize.height).toBe(320);
    expect(Number.parseFloat(modal.style.width)).toBeCloseTo(Math.max(440, 400 / interfaceScale));
    expect(Number.parseFloat(modal.style.height)).toBeCloseTo(160 / interfaceScale);
    expect(window.innerWidth).toBe(460);
    expect(window.innerHeight).toBe(170);
  },
);

test('waits for fonts before sizing and reporting the confirmation ready', async () => {
  let fontsReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    fontsReady = resolve;
  });
  const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready } });
  try {
    mocks.invoke.mockResolvedValue({ kind: 'trustHostKey', locale: 'en' });
    render(<SecurityConfirmation requestId="request-1" />);
    await screen.findByText('securityConfirmation.title');
    expect(mocks.setSize).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalledWith(`${prefix}sensitive_confirmation_ready`, {
      requestId: 'request-1',
    });
    fontsReady();
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith(`${prefix}sensitive_confirmation_ready`, {
        requestId: 'request-1',
      }),
    );
    expect(mocks.setSize).toHaveBeenCalledTimes(2);
  } finally {
    if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts);
    else Reflect.deleteProperty(document, 'fonts');
  }
});

test('a missing prompt keeps approval disabled without authorizing or closing via window ACL', async () => {
  mocks.invoke.mockRejectedValue(new Error('expired request'));
  render(<SecurityConfirmation requestId="expired" />);
  await waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith(`${prefix}sensitive_confirmation_prompt`, {
      requestId: 'expired',
    }),
  );
  expect(
    (screen.getByRole('button', { name: 'securityConfirmation.allow' }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(mocks.close).not.toHaveBeenCalled();
  expect(mocks.respond).not.toHaveBeenCalled();
});

test('confirmation phrase must match exactly before a click or Enter can approve', async () => {
  await open({ confirmationPhrase: 'RESET' });
  const phrase = screen.getByPlaceholderText('RESET');
  expect(document.activeElement).toBe(phrase);
  fireEvent.change(phrase, { target: { value: 'reset' } });
  fireEvent.keyDown(phrase, { key: 'Enter' });
  fireEvent.click(approve());
  expect(mocks.respond).not.toHaveBeenCalled();
  fireEvent.change(phrase, { target: { value: 'RESET' } });
  fireEvent.keyDown(phrase, { key: 'Enter' });
  await waitFor(() =>
    expect(mocks.respond).toHaveBeenCalledWith({
      requestId: 'request-1',
      approved: true,
      masterPassword: null,
      useSystemUnlock: false,
    }),
  );
  fireEvent.click(approve());
  expect(mocks.respond).toHaveBeenCalledOnce();
});

test.each(['password', 'phrase'])(
  'Enter in the %s field cannot bypass the other requirement',
  async (field) => {
    await open({ confirmationPhrase: 'RESET', requiresReauthentication: true });
    const phrase = screen.getByPlaceholderText('RESET');
    const password = screen.getByLabelText('settings.security.masterPassword');
    expect(document.activeElement).toBe(phrase);
    const filled = field === 'password' ? password : phrase;
    if (field === 'password') {
      password.focus();
      expect(document.activeElement).toBe(password);
    }
    fireEvent.change(filled, { target: { value: field === 'password' ? 'secret' : 'RESET' } });
    // Typing in the password field must not yank focus back to the confirmation phrase.
    if (field === 'password') expect(document.activeElement).toBe(password);
    expect(approve().disabled).toBe(true);
    fireEvent.keyDown(filled, { key: 'Enter' });
    expect(mocks.respond).not.toHaveBeenCalled();
    fireEvent.change(field === 'password' ? phrase : password, {
      target: { value: field === 'password' ? 'RESET' : 'secret' },
    });
    fireEvent.click(approve());
    await waitFor(() =>
      expect(mocks.respond).toHaveBeenCalledWith({
        requestId: 'request-1',
        approved: true,
        masterPassword: 'secret',
        useSystemUnlock: false,
      }),
    );
  },
);

test('with Windows Hello on, Hello is asked alone and the password is the fallback', async () => {
  mocks.respond.mockRejectedValueOnce(new Error('cancelled'));
  await open({ requiresReauthentication: true, systemUnlock: true });
  await waitFor(() =>
    expect(mocks.respond).toHaveBeenCalledWith({
      requestId: 'request-1',
      approved: true,
      masterPassword: '',
      useSystemUnlock: true,
    }),
  );
  await screen.findByText(/^securityConfirmation.systemUnlockFailed/);
  // The window showed only once Hello did not confirm.
  const commands = mocks.invoke.mock.calls.map(([command]) => command as string);
  expect(commands.indexOf(`${prefix}respond_sensitive_confirmation`)).toBeLessThan(
    commands.indexOf(`${prefix}sensitive_confirmation_ready`),
  );

  // Windows Hello can be asked again from beside the password.
  mocks.respond.mockRejectedValueOnce(new Error('cancelled'));
  fireEvent.click(screen.getByRole('button', { name: 'settings.security.unlockWithSystem' }));
  await waitFor(() =>
    expect(mocks.respond).toHaveBeenLastCalledWith({
      requestId: 'request-1',
      approved: true,
      masterPassword: null,
      useSystemUnlock: true,
    }),
  );

  const password = screen.getByLabelText('settings.security.masterPassword');
  await waitFor(() => expect(approve().disabled).toBe(true));
  expect(document.activeElement).toBe(password);
  fireEvent.change(password, { target: { value: 'secret' } });
  fireEvent.click(approve());
  await waitFor(() =>
    expect(mocks.respond).toHaveBeenLastCalledWith({
      requestId: 'request-1',
      approved: true,
      masterPassword: 'secret',
      useSystemUnlock: false,
    }),
  );
  expect(mocks.respond).toHaveBeenCalledTimes(3);
});

test('retrying Windows Hello surfaces an unreadable vault instead of a generic Hello refusal', async () => {
  mocks.respond.mockRejectedValueOnce(new Error('cancelled'));
  await open({ requiresReauthentication: true, systemUnlock: true });
  await screen.findByText(/^securityConfirmation.systemUnlockFailed/);

  mocks.respond.mockRejectedValueOnce({ code: 'vaultUnreadable', message: 'damaged vault' });
  fireEvent.click(screen.getByRole('button', { name: 'settings.security.unlockWithSystem' }));
  await screen.findByText('errors.vaultUnreadable');
  expect(screen.queryByText(/^securityConfirmation.systemUnlockFailed/)).toBeNull();
});

test.each([
  ['a phrase to type', { confirmationPhrase: 'RESET' }],
  ['weakened protections to read', { securityChanges: { strictHostKeyCheck: false } }],
])('with %s, Hello waits for Allow', async (_, prompt) => {
  await open({ requiresReauthentication: true, systemUnlock: true, ...prompt });
  expect(screen.queryByLabelText('settings.security.masterPassword')).toBeNull();
  expect(mocks.respond).not.toHaveBeenCalled();
  if ('confirmationPhrase' in prompt)
    fireEvent.change(screen.getByPlaceholderText('RESET'), { target: { value: 'RESET' } });
  fireEvent.click(approve());
  await waitFor(() =>
    expect(mocks.respond).toHaveBeenCalledWith(expect.objectContaining({ useSystemUnlock: true })),
  );
});

test('a vault that cannot be read is not reported as a wrong password', async () => {
  mocks.respond.mockRejectedValueOnce({ code: 'vaultUnreadable', message: 'damaged vault' });
  await open({ requiresReauthentication: true });
  const password = screen.getByLabelText('settings.security.masterPassword');
  fireEvent.change(password, { target: { value: 'correct' } });
  fireEvent.keyDown(password, { key: 'Enter' });
  await screen.findByText('errors.vaultUnreadable');
  expect(screen.queryByText('settings.security.unlockRefused')).toBeNull();
});

test('failed reauthentication clears the password and allows a corrected retry', async () => {
  mocks.respond.mockRejectedValueOnce(new Error('wrong password'));
  await open({ confirmationPhrase: 'RESET', requiresReauthentication: true });
  const phrase = screen.getByPlaceholderText('RESET');
  const password = screen.getByLabelText('settings.security.masterPassword') as HTMLInputElement;
  fireEvent.change(phrase, { target: { value: 'RESET' } });
  fireEvent.change(password, { target: { value: 'wrong' } });
  fireEvent.keyDown(password, { key: 'Enter' });
  await screen.findByText('settings.security.unlockRefused');
  expect(password.value).toBe('');
  expect(password.getAttribute('aria-invalid')).toBe('true');
  expect(document.activeElement).toBe(password);
  expect(approve().disabled).toBe(true);
  expect(mocks.close).not.toHaveBeenCalled();
  fireEvent.change(password, { target: { value: 'correct' } });
  expect(screen.queryByText('settings.security.unlockRefused')).toBeNull();
  fireEvent.click(approve());
  await waitFor(() => expect(mocks.respond).toHaveBeenCalledTimes(2));
  expect(password.value).toBe('');
});

test.each([0, 1])(
  'cancel control %s never sends a typed password or requires a phrase',
  async (index) => {
    await open({ requiresReauthentication: true, confirmationPhrase: 'RESET' });
    fireEvent.change(screen.getByLabelText('settings.security.masterPassword'), {
      target: { value: 'secret' },
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'common.cancel' })[index]!);
    await waitFor(() =>
      expect(mocks.respond).toHaveBeenCalledWith({
        requestId: 'request-1',
        approved: false,
        masterPassword: null,
        useSystemUnlock: false,
      }),
    );
  },
);

test('Escape cancels the confirmation without sending a typed password', async () => {
  await open({ requiresReauthentication: true, confirmationPhrase: 'RESET' });
  fireEvent.change(screen.getByLabelText('settings.security.masterPassword'), {
    target: { value: 'secret' },
  });
  fireEvent.keyDown(window, { key: 'Escape' });
  await waitFor(() =>
    expect(mocks.respond).toHaveBeenCalledWith({
      requestId: 'request-1',
      approved: false,
      masterPassword: null,
      useSystemUnlock: false,
    }),
  );
});

test.each([
  ['executeLocalFile', { kind: 'executeLocalFile', target: 'C:\\safe\\tool.exe' }],
  ['executeRemoteFile', { kind: 'executeRemoteFile', target: '/remote/script.sh' }],
  ['weakenSecuritySettings', { kind: 'weakenSecuritySettings' }],
  ['useSystemProtection', { kind: 'useSystemProtection' }],
  ['transferSecret', { kind: 'transferSecret' }],
  ['exportSecrets', { kind: 'exportSecrets' }],
  ['vaultReset', { kind: 'vaultReset' }],
  ['vaultStartOver', { kind: 'vaultStartOver' }],
  [
    'trustHostKey with changed fingerprint',
    {
      kind: 'trustHostKey',
      target: 'sftp.example',
      hostKey: { expected: 'SHA256:old', actual: 'SHA256:new' },
    },
  ],
  [
    'trustHostKey on first connection',
    {
      kind: 'trustHostKey',
      target: 'sftp.example',
      hostKey: { expected: null, actual: 'SHA256:new' },
    },
  ],
  [
    'openWithApplication with secretTransfer',
    {
      kind: 'openWithApplication',
      target: 'remote.txt',
      secretTransfer: { from: 'a', to: 'b', lessSecure: false },
    },
  ],
  ['openWithApplication without secret transfer', { kind: 'openWithApplication', target: 'a.txt' }],
  ['revealSiteSecret without reauth', { kind: 'revealSiteSecret' }],
])(
  'button-only prompt (%s) uniformly focuses Approve with primary styling',
  async (_, overrides) => {
    await open(overrides);
    expect(document.activeElement).toBe(approve());
    expect(approve().className).toContain('btn-primary');
    expect(approve().className).not.toContain('btn-danger');
  },
);

test('a failed response without reauthentication unlocks buttons without calling window.close', async () => {
  mocks.respond.mockRejectedValueOnce(new Error('expired'));
  await open();
  fireEvent.click(approve());
  await waitFor(() => expect(mocks.respond).toHaveBeenCalledOnce());
  await waitFor(() => expect(approve().disabled).toBe(false));
  expect(mocks.close).not.toHaveBeenCalled();
});

test.each([1, 2])(
  'a resize failure on pass %i cancels via the sensitive plugin instead of window.close',
  async (pass) => {
    if (pass === 1) {
      mocks.setSize.mockRejectedValueOnce(new Error('resize failed'));
      mocks.respond.mockRejectedValueOnce(new Error('already closed'));
    } else {
      mocks.setSize
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('final resize failed'));
    }
    mocks.invoke.mockImplementation((command: string, args: unknown) => {
      if (command === `${prefix}sensitive_confirmation_prompt`)
        return Promise.resolve({
          kind: 'vaultReset',
          locale: 'en',
          requiresReauthentication: false,
        });
      if (command === `${prefix}respond_sensitive_confirmation`) return mocks.respond(args);
      return Promise.resolve();
    });
    render(<SecurityConfirmation requestId="resize-fail" />);
    await waitFor(() =>
      expect(mocks.respond).toHaveBeenCalledWith({
        requestId: 'resize-fail',
        approved: false,
        masterPassword: null,
        useSystemUnlock: false,
      }),
    );
    expect(mocks.close).not.toHaveBeenCalled();
  },
);

test('a failed ready signal does not call window.close or cancel a second time', async () => {
  mocks.invoke.mockImplementation((command: string, args: unknown) => {
    if (command === `${prefix}sensitive_confirmation_prompt`)
      return Promise.resolve({
        kind: 'vaultReset',
        locale: 'en',
        requiresReauthentication: false,
      });
    if (command === `${prefix}sensitive_confirmation_ready`)
      return Promise.reject(new Error('expired'));
    if (command === `${prefix}respond_sensitive_confirmation`) return mocks.respond(args);
    return Promise.resolve();
  });
  render(<SecurityConfirmation requestId="ready-fail" />);
  await waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith(`${prefix}sensitive_confirmation_ready`, {
      requestId: 'ready-fail',
    }),
  );
  expect(mocks.close).not.toHaveBeenCalled();
  expect(mocks.respond).not.toHaveBeenCalled();
});

test('host-key confirmation shows the actual and pinned fingerprints', async () => {
  for (const expected of [null, 'SHA256:old']) {
    const { container, unmount } = await open({
      kind: 'trustHostKey',
      target: 'sftp.example',
      hostKey: { expected, actual: 'SHA256:new' },
    });
    expect(container.textContent).toContain('SHA256:new');
    expect(container.textContent).toContain(
      expected ? 'trustHostKeyChanged.message' : 'trustHostKeyFirst.message',
    );
    if (expected) expect(container.textContent).toContain(expected);
    unmount();
  }
});

test.each([0, 30])(
  'weakening security describes every changed protection (%s minutes)',
  async (minutes) => {
    const { container } = await open({
      kind: 'weakenSecuritySettings',
      securityChanges: {
        strictHostKeyCheck: false,
        showSecurityConfirmations: false,
        vaultAutoLockMinutes: minutes,
      },
    });
    expect(container.textContent).toContain('strictHostKeyOff');
    expect(container.textContent).toContain('confirmationsOff');
    expect(container.textContent).toContain(minutes ? 'autoLockMinutes' : 'autoLockNever');
  },
);

test.each(['transferSecret', 'openWithApplication'])(
  'secret transfer warning identifies both recipients (%s)',
  async (kind) => {
    const { container } = await open({
      kind,
      target: 'remote.txt',
      localName: 'local.txt',
      application: 'editor.exe',
      secretTransfer: { from: 'source', to: 'destination', lessSecure: true },
    });
    for (const text of [
      'remote.txt',
      'local.txt',
      'editor.exe',
      'source',
      'destination',
      'transferLessSecure',
    ]) {
      expect(container.textContent).toContain(text);
    }
  },
);

test('unmount during native resize never reports a detached window as ready', async () => {
  let finish!: () => void;
  mocks.setSize.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  mocks.invoke.mockResolvedValue({
    kind: 'vaultReset',
    locale: 'en',
    requiresReauthentication: false,
  });
  const { unmount } = render(<SecurityConfirmation requestId="gone" />);
  await waitFor(() => expect(mocks.setSize).toHaveBeenCalled());
  unmount();
  await act(async () => finish());
  expect(mocks.invoke).not.toHaveBeenCalledWith(
    `${prefix}sensitive_confirmation_ready`,
    expect.anything(),
  );
});

test('Windows sizes from Rust scaleFactor * interfaceScale even when hidden WebView2 devicePixelRatio lags, and clears fixed modal dimensions', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows');
  vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(1);
  vi.spyOn(window.screen, 'availWidth', 'get').mockReturnValue(1920);
  vi.spyOn(window.screen, 'availHeight', 'get').mockReturnValue(1080);
  const view = await open({ scaleFactor: 1.5, interfaceScale: 1.2 });
  const modal = view.container.querySelector<HTMLElement>('.security-confirmation')!;
  const finalSize = mocks.setSize.mock.lastCall![0];
  expect(finalSize.width).toBe(Math.ceil(440 * 1.5 * 1.2));
  expect(modal.style.width).toBe('');
  expect(modal.style.height).toBe('');
});

test('long prose messages stay at the standard 440px confirmation width instead of inflating', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows');
  vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(1);
  vi.spyOn(window.screen, 'availWidth', 'get').mockReturnValue(1920);
  vi.spyOn(window.screen, 'availHeight', 'get').mockReturnValue(1080);
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(650);
  await open({ kind: 'useSystemProtection', scaleFactor: 1.5, interfaceScale: 1 });
  const finalSize = mocks.setSize.mock.lastCall![0];
  expect(finalSize.width).toBe(Math.ceil(440 * 1.5));
});
