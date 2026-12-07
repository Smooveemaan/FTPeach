/* eslint no-unused-vars: ["warn", { "argsIgnorePattern": "^_|^this$" }] -- TypeScript receiver annotations are not runtime arguments. */
import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import ConnectionBar from '../../../src/features/connections/ConnectionBar.tsx';
import { initialForm, makePane } from '../../../src/features/file-browser/panes/paneModel.ts';
import type { ConnectionForm } from '../../../src/shared/siteContracts.ts';
import type { PaneStatus } from '../../../src/shared/paneContracts.ts';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

function open(initial: Partial<ConnectionForm> = {}, status: PaneStatus = 'idle', narrow = false) {
  const callbacks = {
    onConnect: vi.fn(),
    onDisconnect: vi.fn(),
    onCancelConnect: vi.fn(),
    onSaveSite: vi.fn(),
    onOpenSiteManager: vi.fn(),
  };
  function Form() {
    const [form, onChange] = useState({ ...initialForm, host: 'example', port: '21', ...initial });
    return (
      <>
        <ConnectionBar
          {...callbacks}
          form={form}
          onChange={onChange}
          status={status}
          narrow={narrow}
          connectionVisualState="idle"
        />
        <output data-testid="form">{JSON.stringify(form)}</output>
      </>
    );
  }
  const view = render(<Form />);
  return {
    ...view,
    callbacks,
    form: () => JSON.parse(screen.getByTestId('form').textContent!) as ConnectionForm,
  };
}

test('switching protocol remembers it for new server panes', () => {
  const h = open();
  fireEvent.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.protocol' }));
  fireEvent.click(screen.getByRole('option', { name: 'WebDAV' }));
  expect(localStorage.getItem('lastConnectionProtocol')).toBe('webdav');
  expect(makePane('b', 'remote').form.protocol).toBe('webdav');
  h.unmount();
  localStorage.removeItem('lastConnectionProtocol');
});

test('switching protocol empties a default port and keeps a custom one', () => {
  for (const [port, expected] of [
    ['21', ''],
    ['', ''],
    ['22', ''],
    ['2121', '2121'],
  ] as const) {
    const h = open({ port });
    fireEvent.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.protocol' }));
    fireEvent.click(screen.getByRole('option', { name: 'SFTP' }));
    expect(h.form().protocol).toBe('sftp');
    expect(h.form().port).toBe(expected);
    // An empty port is the default, and the field says which.
    expect(
      screen.getByRole<HTMLInputElement>('textbox', { name: 'connectionBar.fields.port' })
        .placeholder,
    ).toBe('22');
    h.unmount();
  }
});

test.each(['idle', 'connecting', 'connected'] as const)(
  'connection state %s routes actions without duplicate connects',
  (status) => {
    const h = open({}, status);
    const action =
      status === 'idle' ? 'connect' : status === 'connecting' ? 'cancel' : 'disconnect';
    fireEvent.click(screen.getByRole('button', { name: `connectionBar.connectTooltip.${action}` }));
    expect(h.callbacks.onConnect).toHaveBeenCalledTimes(status === 'idle' ? 1 : 0);
    expect(h.callbacks.onCancelConnect).toHaveBeenCalledTimes(status === 'connecting' ? 1 : 0);
    expect(h.callbacks.onDisconnect).toHaveBeenCalledTimes(status === 'connected' ? 1 : 0);
    expect(
      (screen.getByLabelText('connectionBar.fields.address') as HTMLInputElement).disabled,
    ).toBe(status !== 'idle');
    fireEvent.click(screen.getByRole('button', { name: 'menu.file.saveConnection' }));
    fireEvent.click(screen.getByRole('button', { name: 'menu.file.manageBookmarks' }));
    expect(h.callbacks.onSaveSite).toHaveBeenCalledOnce();
    expect(h.callbacks.onOpenSiteManager).toHaveBeenCalledOnce();
  },
);

test('blank addresses block connecting inline with focus and disable saving until filled', () => {
  const h = open({ host: '' });
  const connectButton = screen.getByRole<HTMLButtonElement>('button', {
    name: 'connectionBar.connectTooltip.connect',
  });
  const addressInput = screen.getByLabelText<HTMLInputElement>('connectionBar.fields.address');
  expect(connectButton.disabled).toBe(false);
  expect(
    (screen.getByRole('button', { name: 'menu.file.saveConnection' }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);

  fireEvent.click(connectButton);
  expect(h.callbacks.onConnect).not.toHaveBeenCalled();
  expect(addressInput.getAttribute('aria-invalid')).toBe('true');
  expect(document.activeElement).toBe(addressInput);

  for (const [label, value] of [
    ['address', 'host.test'],
    ['port', '2021'],
    ['user', 'alice'],
    ['password', 'secret'],
  ]) {
    fireEvent.change(screen.getByLabelText(`connectionBar.fields.${label}`), { target: { value } });
  }
  expect(addressInput.getAttribute('aria-invalid')).toBeNull();
  expect(h.form()).toMatchObject({
    host: 'host.test',
    port: '2021',
    user: 'alice',
    password: 'secret',
  });
  fireEvent.click(connectButton);
  expect(h.callbacks.onConnect).toHaveBeenCalledOnce();
});

test('pressing Enter on a connection-bar checkbox toggles it without submitting the form', () => {
  const h = open({ protocol: 'sftp', host: 'example.test', useKeyAuth: false });
  const toggle = screen.getByLabelText<HTMLInputElement>('connectionBar.authToggle.label');
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  fireEvent(toggle, event);
  expect(event.defaultPrevented).toBe(true);
  expect(h.form().useKeyAuth).toBe(true);
  expect(h.callbacks.onConnect).not.toHaveBeenCalled();
});

test('the plain FTP warning is announced by name', () => {
  open({ protocol: 'ftp' });
  expect(screen.getByRole('img', { name: 'protocolSelect.insecureWarning' })).toBeTruthy();
});

test('FTPS defaults to port 21 and keeps a custom CA behind certificate verification', async () => {
  const selectCaCertFile = vi.fn().mockResolvedValue('C:\\certs\\ca.pem');
  window.api = { fsLocal: { selectCaCertFile } } as unknown as Window['api'];
  const h = open({ protocol: 'ftps', port: '' });
  expect(screen.getByLabelText('connectionBar.fields.port').getAttribute('placeholder')).toBe('21');
  const verify = screen.getByLabelText<HTMLInputElement>('connectionBar.secureToggle.label');
  expect(verify.checked).toBe(true);
  const ca = screen.getByRole<HTMLButtonElement>('button', {
    name: 'siteManagerDialog.fields.caCertFile',
  });
  fireEvent.click(ca);
  await waitFor(() => expect(h.form().caCertPath).toBe('C:\\certs\\ca.pem'));
  expect(h.form().allowInvalidCert).toBe(false);
  fireEvent.click(verify);
  expect(ca.disabled).toBe(true);
  expect(h.form().allowInvalidCert).toBe(true);
});

test('key authentication clears the password and warns for a selected RSA key', async () => {
  const selectKeyFile = vi.fn().mockResolvedValue({ path: 'C:\\keys\\id_rsa', isRsa: true });
  window.api = { fsLocal: { selectKeyFile } } as unknown as Window['api'];
  const h = open({ protocol: 'sftp', password: 'old-secret' });
  fireEvent.click(screen.getByLabelText('connectionBar.authToggle.label'));
  expect(h.form().password).toBe('');
  expect(screen.queryByLabelText('connectionBar.fields.password')).toBeNull();
  fireEvent.change(screen.getByLabelText('connectionBar.fields.passphrase'), {
    target: { value: 'passphrase' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.keyFile' }));
  await screen.findByLabelText('connectionBar.rsaKeyWarning');
  expect(h.form()).toMatchObject({
    useKeyAuth: true,
    keyPath: 'C:\\keys\\id_rsa',
    keyPassphrase: 'passphrase',
  });
  selectKeyFile.mockResolvedValueOnce(null);
  fireEvent.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.keyFile' }));
  await waitFor(() => expect(selectKeyFile).toHaveBeenCalledTimes(2));
  expect(h.form().keyPath).toBe('C:\\keys\\id_rsa');
});

test('WebDAV distinguishes HTTP authentication permission from certificate validation', async () => {
  for (const narrow of [false, true]) {
    const selectCaCertFile = vi.fn().mockResolvedValue('C:\\cert.pem');
    window.api = { fsLocal: { selectCaCertFile } } as unknown as Window['api'];
    const h = open({ protocol: 'webdav', webdavUrl: 'http://example/dav' }, 'idle', narrow);
    fireEvent.click(screen.getByLabelText('connectionBar.cleartextToggle.label'));
    expect(h.form().allowCleartextAuth).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.caCertFile' }));
    await waitFor(() => expect(h.form().caCertPath).toBe('C:\\cert.pem'));
    fireEvent.click(screen.getByLabelText('connectionBar.secureToggle.label'));
    expect(h.form().allowInvalidCert).toBe(true);
    expect(
      (
        screen.getByRole('button', {
          name: 'siteManagerDialog.fields.caCertFile',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.change(screen.getByLabelText('connectionBar.fields.address'), {
      target: { value: 'https://example/dav' },
    });
    expect(screen.queryByLabelText('connectionBar.cleartextToggle.label')).toBeNull();
    expect(h.form().webdavUrl).toBe('https://example/dav');
    h.unmount();
  }
});

test('a narrow form folds its utility buttons into a "more" menu that still works', () => {
  let rowWidth = 400;
  const clientWidth = vi
    .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
    .mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('connection-row') ? rowWidth : 0;
    });
  const offsetWidth = vi
    .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
    .mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('connection-tools') ? 76 : 20;
    });
  try {
    const wide = open({}, 'idle', true);
    expect(screen.getByRole('button', { name: 'menu.file.manageBookmarks' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'toolbarOverflowMenu.more' })).toBeNull();
    wide.unmount();

    // The other controls take 80px, which leaves 40px: too few for the 76px group.
    rowWidth = 120;
    const narrow = open({}, 'idle', true);
    expect(screen.queryByRole('button', { name: 'menu.file.manageBookmarks' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'toolbarOverflowMenu.more' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'menu.file.manageBookmarks' }));
    expect(narrow.callbacks.onOpenSiteManager).toHaveBeenCalledTimes(1);
    narrow.unmount();
  } finally {
    clientWidth.mockRestore();
    offsetWidth.mockRestore();
  }
});

test('plain FTP carries the unencrypted warning, and an encrypted protocol drops it', () => {
  const { container } = open();
  const warning = () => container.querySelector('[data-tooltip="protocolSelect.insecureWarning"]');
  expect(warning()).not.toBeNull();
  for (const protocol of ['FTPS', 'SFTP']) {
    fireEvent.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.protocol' }));
    fireEvent.click(screen.getByRole('option', { name: protocol }));
    expect(warning()).toBeNull();
  }
});
test('terminal button announces connect-and-open before connecting and open/close once connected', () => {
  const onOpenTerminal = vi.fn();
  const baseProps = {
    form: { ...initialForm, protocol: 'sftp' as const, host: 'example', port: '22' },
    onChange: vi.fn(),
    onConnect: vi.fn(),
    onDisconnect: vi.fn(),
    onCancelConnect: vi.fn(),
    onSaveSite: vi.fn(),
    onOpenTerminal,
    onOpenSiteManager: vi.fn(),
    connectionVisualState: 'idle' as const,
  };
  const { rerender } = render(<ConnectionBar {...baseProps} status="idle" />);
  const idleButton = screen.getByRole('button', { name: 'terminal.connectAndOpen' });
  expect(idleButton.getAttribute('data-tooltip')).toBe('terminal.connectAndOpen');
  fireEvent.click(idleButton);
  expect(onOpenTerminal).toHaveBeenCalledOnce();

  rerender(<ConnectionBar {...baseProps} status="connected" terminalActive={false} />);
  expect(screen.getByRole('button', { name: 'terminal.open' })).toBeTruthy();

  rerender(<ConnectionBar {...baseProps} status="connected" terminalActive={true} />);
  expect(screen.getByRole('button', { name: 'terminal.close' })).toBeTruthy();
});
