import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { SiteManagerDialog } from '../../../src/features/sites/ui.ts';
import type { SiteManagerDialogProps } from '../../../src/features/sites/SiteManagerDialog.tsx';
import type { ManagedSite } from '../../../src/shared/siteContracts.ts';
import { createPaneSiteForm, createSiteForm } from '../../../src/features/sites/siteForm.ts';
import { tauriApi } from '../../../src/platform/tauriApi.ts';
import { useVaultSettings } from '../../../src/features/settings/hooks/useVaultSettings.ts';
import { vaultLockEvents } from '../helpers/vaultLocks.ts';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const entries: ManagedSite[] = [
  { id: 'folder-1', kind: 'folder', name: 'Servers', parentId: null },
  {
    id: 'local-folder-1',
    kind: 'folder',
    managerScope: 'localPaths',
    name: 'Projects',
    parentId: null,
  },
  {
    id: 'local-1',
    kind: 'local',
    name: 'Workspace',
    localPath: 'C:\\Workspace',
    parentId: 'local-folder-1',
  },
  {
    id: 'site-1',
    kind: 'site',
    name: 'Production',
    protocol: 'sftp',
    host: 'prod.example.test',
    port: 22,
    user: 'deploy',
    hasPassword: true,
    remotePath: '/',
    parentId: 'folder-1',
  },
];

const searchEntries: ManagedSite[] = [
  ...entries,
  {
    id: 'site-2',
    kind: 'site',
    name: 'Docs Bucket',
    protocol: 'webdav',
    webdavUrl: 'https://docs.example.test/dav',
    user: 'reader',
    remotePath: '/',
    parentId: null,
  },
];

function renderManager(overrides: Partial<SiteManagerDialogProps> = {}) {
  const props = {
    entries,
    onSave: vi.fn(async () => ({ ok: true })),
    onDelete: vi.fn(async () => ({ ok: true })),
    onApplyLayout: vi.fn(async () => ({ ok: true })),
    onSaveFolder: vi.fn(async () => ({ ok: true })),
    onDeleteFolder: vi.fn(async () => ({ ok: true })),
    onConnect: vi.fn(),
    settingsTransfer: {
      exportSettings: vi.fn(),
      previewImport: vi.fn(),
      applyImport: vi.fn(),
      discardImport: vi.fn(),
    },
    onVaultUnlockRequired: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  return { ...render(<SiteManagerDialog {...props} />), props };
}

function requireHtml(element: Element | null | undefined): HTMLElement {
  if (!(element instanceof HTMLElement)) throw new Error('Expected an HTML element');
  return element;
}

let locks: ReturnType<typeof vaultLockEvents>;

function installSiteManagerApiMocks() {
  locks = vaultLockEvents();
  window.api = {
    ...tauriApi,
    vault: {
      ...tauriApi.vault,
      onLocked: locks.onLocked,
      onUnlocked: locks.onUnlocked,
      // As the backend does: lock, then announce.
      lock: vi.fn(async () => {
        locks.announce('user');
        return { ok: true };
      }),
      status: vi.fn(async () => ({
        configured: false,
        locked: false,
        systemUnlockAvailable: false,
        systemUnlockEnabled: false,
      })),
    },
    sites: { ...tauriApi.sites, revealSecret: vi.fn() },
    fsLocal: { ...tauriApi.fsLocal, selectKeyFile: vi.fn() },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('Site Manager workflows', () => {
  beforeEach(() => {
    installSiteManagerApiMocks();
  });

  test.each(['ftp', 'ftps', 'sftp', 'webdav'] as const)(
    'prefills and saves a %s connection using the manager form',
    async (protocol) => {
      const user = userEvent.setup({ delay: null });
      const useKeyAuth = protocol === 'sftp';
      const initialForm = createPaneSiteForm({
        kind: 'remote',
        path: '/uploads/current',
        form: {
          ...createSiteForm(),
          protocol,
          host: 'draft.example.test',
          port: '2222',
          webdavUrl: 'https://draft.example.test/dav',
          user: 'draft-user',
          password: 'draft-password',
          useKeyAuth,
          keyPath: 'C:\\keys\\private-key',
          keyPassphrase: 'draft-passphrase',
          caCertPath: 'C:\\certs\\ca.pem',
          allowInvalidCert: true,
        },
      });
      const { props } = renderManager({ initialForm });
      expect(screen.queryByRole('tree')).toBeNull();
      expect(screen.getByLabelText<HTMLInputElement>('siteManagerDialog.fields.name').value).toBe(
        protocol === 'webdav' ? initialForm.webdavUrl : initialForm.host,
      );
      expect(screen.getByLabelText<HTMLInputElement>('connectionBar.fields.address').value).toBe(
        protocol === 'webdav' ? initialForm.webdavUrl : initialForm.host,
      );
      expect(screen.getByLabelText<HTMLInputElement>('connectionBar.fields.user').value).toBe(
        'draft-user',
      );
      expect(
        screen.getByLabelText<HTMLInputElement>('siteManagerDialog.fields.remotePath').value,
      ).toBe('/uploads/current');
      const secret = screen.getByLabelText<HTMLInputElement>(
        useKeyAuth ? 'connectionBar.fields.passphrase' : 'connectionBar.fields.password',
      );
      expect(secret.value).toBe(useKeyAuth ? 'draft-passphrase' : 'draft-password');
      expect(secret.type).toBe('password');
      await user.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.folder' }));
      await user.click(screen.getByRole('option', { name: 'Servers' }));
      await user.click(screen.getByRole('button', { name: 'common.save' }));
      expect(props.onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          protocol,
          host: initialForm.host,
          port: 2222,
          webdavUrl: initialForm.webdavUrl,
          user: 'draft-user',
          remotePath: '/uploads/current',
          password: useKeyAuth ? '' : 'draft-password',
          keyPassphrase: useKeyAuth ? 'draft-passphrase' : '',
          useKeyAuth,
          keyPath: initialForm.keyPath,
          caCertPath: initialForm.caCertPath,
          allowInvalidCert: true,
          parentId: 'folder-1',
        }),
      );
    },
  );

  test('opens a prefilled local path and closes on cancel without saving', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager({
      managerKind: 'localPaths',
      initialForm: createPaneSiteForm({
        kind: 'local',
        path: 'C:\\Projects',
        form: createSiteForm(),
      }),
    });
    expect(screen.getByLabelText<HTMLInputElement>('siteManagerDialog.fields.name').value).toBe(
      'Projects',
    );
    expect(
      screen.getByLabelText<HTMLInputElement>('siteManagerDialog.fields.localPath').value,
    ).toBe('C:\\Projects');
    await user.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(props.onSave).not.toHaveBeenCalled();
  });

  test('pressing New Folder again keeps the open folder field', async () => {
    const user = userEvent.setup({ delay: null });
    renderManager();
    const newFolder = screen.getByRole('button', { name: 'siteManagerDialog.newFolder' });
    await user.click(newFolder);
    const field = screen.getByRole('textbox', { name: 'siteManagerDialog.folderNamePlaceholder' });
    await user.click(newFolder);
    await user.click(newFolder);
    expect(screen.getByRole('textbox', { name: 'siteManagerDialog.folderNamePlaceholder' })).toBe(
      field,
    );
    expect(document.activeElement).toBe(field);
  });

  test('creates and edits a bookmark through the form', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));
    await user.type(screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' }), 'Test');
    await user.type(
      screen.getByRole('textbox', { name: 'connectionBar.fields.address' }),
      'test.example',
    );
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.folder' }));
    expect(screen.queryByRole('option', { name: 'Projects' })).toBeNull();
    await user.click(screen.getByRole('option', { name: 'Servers' }));
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Test', host: 'test.example', parentId: 'folder-1' }),
    );
    // A new bookmark carries no `id` key at all — that absence is what tells
    // the backend to create rather than update.
    expect(vi.mocked(props.onSave).mock.calls[0]?.[0]).not.toHaveProperty('id');

    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(
      within(requireHtml(row)).getByRole('button', { name: 'siteManagerDialog.titleEdit' }),
    );
    const name = screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' });
    await user.clear(name);
    await user.type(name, 'Production 2');
    const editFolder = screen.getByRole('button', {
      name: 'siteManagerDialog.fields.folder',
    });
    expect(editFolder.textContent).toContain('Servers');
    await user.click(editFolder);
    await user.click(screen.getByRole('option', { name: 'siteManagerDialog.noFolder' }));
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'site-1', name: 'Production 2', password: '', parentId: null }),
    );
  });

  test('New Bookmark Here in a folder context menu saves the bookmark into that folder', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();
    fireEvent.contextMenu(requireHtml(screen.getByText('Servers').closest('.site-manage-row')));
    await user.click(
      screen.getByRole('menuitem', { name: 'siteManagerDialog.newBookmarkInFolder' }),
    );
    expect(
      screen.getByRole('button', { name: 'siteManagerDialog.fields.folder' }).textContent,
    ).toContain('Servers');
    await user.type(screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' }), 'Here');
    await user.type(
      screen.getByRole('textbox', { name: 'connectionBar.fields.address' }),
      'here.example',
    );
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Here', host: 'here.example', parentId: 'folder-1' }),
    );
  });

  test('creates a local path in a selected local-path folder', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager({ managerKind: 'localPaths' });
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addLocalBookmark' }));
    await user.type(
      screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' }),
      'New path',
    );
    await user.type(
      screen.getByRole('textbox', { name: 'siteManagerDialog.fields.localPath' }),
      'C:\\New',
    );
    const folder = screen.getByRole('button', {
      name: 'siteManagerDialog.fields.folder',
    });
    expect(folder.textContent).toContain('siteManagerDialog.noFolder');
    await user.click(folder);
    expect(screen.queryByRole('option', { name: 'Servers' })).toBeNull();
    await user.click(screen.getByRole('option', { name: 'Projects' }));
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'local', localPath: 'C:\\New', parentId: 'local-folder-1' }),
    );
  });

  test('keeps saved secrets out of form state and clears an explicit reveal on blur and lock', async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(window.api.sites.revealSecret).mockResolvedValue({
      ok: true,
      value: 'revealed-bookmark-secret',
    });
    renderManager();

    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(
      within(requireHtml(row)).getByRole('button', { name: 'siteManagerDialog.titleEdit' }),
    );
    const input = screen.getByLabelText<HTMLInputElement>('connectionBar.fields.password');
    expect(input.value).toBe('');

    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    await waitFor(() => expect(input.value).toBe('revealed-bookmark-secret'));
    expect(input.readOnly).toBe(true);
    expect(screen.queryByText('siteManagerDialog.savedSecretReplaceHint')).toBeNull();
    window.dispatchEvent(new Event('blur'));
    await waitFor(() => expect(input.value).toBe(''));

    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    await waitFor(() => expect(input.value).toBe('revealed-bookmark-secret'));
    act(() => locks.announce('idle'));
    await waitFor(() => expect(input.value).toBe(''));
  });

  test('locking from the settings dialog clears a password revealed here', async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(window.api.sites.revealSecret).mockResolvedValue({
      ok: true,
      value: 'revealed-bookmark-secret',
    });
    renderManager();
    const settings = renderHook(useVaultSettings);

    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(
      within(requireHtml(row)).getByRole('button', { name: 'siteManagerDialog.titleEdit' }),
    );
    const input = screen.getByLabelText<HTMLInputElement>('connectionBar.fields.password');
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    await waitFor(() => expect(input.value).toBe('revealed-bookmark-secret'));

    await act(async () => {
      await settings.result.current.lockVault();
    });
    expect(window.api.vault.lock).toHaveBeenCalledOnce();
    await waitFor(() => expect(input.value).toBe(''));
  });

  test('a saved password separates locked viewing from replacement editing', async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(window.api.sites.revealSecret).mockResolvedValue({ ok: true, value: 'saved-secret' });
    const { props } = renderManager();
    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(
      within(requireHtml(row)).getByRole('button', { name: 'siteManagerDialog.titleEdit' }),
    );
    const input = screen.getByLabelText<HTMLInputElement>('connectionBar.fields.password');
    const edit = screen.getByRole('button', { name: 'siteManagerDialog.changeSavedPassword' });
    expect(input.readOnly).toBe(true);
    expect(screen.queryByText('siteManagerDialog.savedSecretHint')).toBeNull();

    // While locked, Show Password reveals the saved password read-only.
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    await waitFor(() => expect(input.value).toBe('saved-secret'));
    expect(window.api.sites.revealSecret).toHaveBeenCalledTimes(1);

    // Entering replace mode clears any revealed password and hides the eye until new text is typed.
    await user.click(edit);
    expect(input.readOnly).toBe(false);
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
    expect(screen.getByText('siteManagerDialog.savedSecretHint')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'common.showPassword' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'common.hidePassword' })).toBeNull();

    // Typing a new password shows the replace hint and toggles visibility locally without revealing the saved secret.
    await user.type(input, 'draft');
    expect(screen.getByText('siteManagerDialog.savedSecretReplaceHint')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    expect(input.type).toBe('text');
    expect(input.value).toBe('draft');
    expect(window.api.sites.revealSecret).toHaveBeenCalledTimes(1);

    // Pressed again, it drops the draft, re-locks, and keeps the saved password.
    await user.click(edit);
    expect(input.readOnly).toBe(true);
    expect(input.value).toBe('');
    expect(screen.queryByText('siteManagerDialog.savedSecretHint')).toBeNull();
    expect(screen.getByRole('button', { name: 'common.showPassword' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ password: '' }));
  });

  test('a password typed right after removing the saved one is taken in full', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();
    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(
      within(requireHtml(row)).getByRole('button', { name: 'siteManagerDialog.titleEdit' }),
    );
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.removeSavedPassword' }));
    const input = screen.getByLabelText<HTMLInputElement>('connectionBar.fields.password');
    await user.type(input, 'new-secret');
    expect(input.readOnly).toBe(false);
    expect(input.value).toBe('new-secret');
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ password: 'new-secret', removePassword: false }),
    );
  });

  test('limits connections only when a limit is chosen', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();
    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(
      within(requireHtml(row)).getByRole('button', { name: 'siteManagerDialog.titleEdit' }),
    );
    expect(screen.queryByLabelText('siteManagerDialog.connectionLimit.count')).toBeNull();
    expect(screen.queryByText('siteManagerDialog.maxConnectionsHint')).toBeNull();
    expect(screen.queryByText('siteManagerDialog.maxConnectionsChanged')).toBeNull();

    await user.click(
      screen.getByRole('button', { name: 'siteManagerDialog.fields.maxConnections' }),
    );
    await user.click(
      screen.getByRole('option', { name: 'siteManagerDialog.connectionLimit.limited' }),
    );
    const count = screen.getByLabelText<HTMLInputElement>(
      'siteManagerDialog.connectionLimit.count',
    );
    expect(count.value).toBe('4');
    expect(screen.getByText('siteManagerDialog.maxConnectionsHint')).toBeTruthy();
    expect(screen.getByText('siteManagerDialog.maxConnectionsChanged')).toBeTruthy();

    await user.clear(count);
    await user.type(count, '1');
    const saveButton = screen.getByRole<HTMLButtonElement>('button', { name: 'common.save' });
    expect(saveButton.disabled).toBe(false);
    await user.click(saveButton);
    expect(props.onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(
      'siteManagerDialog.validation.invalidConnections',
    );
    expect(document.activeElement).toBe(count);

    await user.clear(count);
    await user.type(count, '6');
    expect(screen.queryByRole('alert')).toBeNull();
    await user.click(saveButton);
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ maxConnections: 6 }));
  });

  test('a late reveal never fills a field the user moved on from', async () => {
    const user = userEvent.setup({ delay: null });
    const pending: Array<(_value: { ok: true; value: string }) => void> = [];
    vi.mocked(window.api.sites.revealSecret).mockImplementation(
      () => new Promise((resolve) => pending.push(resolve)),
    );
    renderManager({
      entries: [
        ...entries,
        {
          id: 'site-3',
          kind: 'site',
          name: 'Staging',
          protocol: 'sftp',
          host: 'staging.example.test',
          port: 22,
          user: 'deploy',
          hasPassword: true,
          remotePath: '/',
          parentId: null,
        },
      ],
    });

    const editFirst = async (name: string) => {
      const row = screen.getByText(name).closest('.site-manage-row');
      await user.click(
        within(requireHtml(row)).getByRole('button', { name: 'siteManagerDialog.titleEdit' }),
      );
    };
    const password = () => screen.getByLabelText<HTMLInputElement>('connectionBar.fields.password');

    // Asked for one bookmark, answered after another one was opened.
    await editFirst('Production');
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    await user.click(screen.getByRole('button', { name: 'common.cancel' }));
    await editFirst('Staging');
    act(() => pending[0]?.({ ok: true, value: 'secret-of-production' }));
    await waitFor(() => expect(pending.length).toBe(1));
    expect(password().value).toBe('');
    expect(screen.queryByRole('button', { name: 'common.hidePassword' })).toBeNull();

    // Asked, then the vault locked before the answer arrived.
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    act(() => locks.announce('idle'));
    act(() => pending[1]?.({ ok: true, value: 'secret-of-staging' }));
    await waitFor(() => expect(pending.length).toBe(2));
    expect(password().value).toBe('');

    // Asked, then a password typed by hand while it was on its way.
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.changeSavedPassword' }));
    await user.type(password(), 'typed-by-hand');
    act(() => pending[2]?.({ ok: true, value: 'secret-of-staging' }));
    await waitFor(() => expect(pending.length).toBe(3));
    expect(password().value).toBe('typed-by-hand');
  });

  test('the confirmation window taking focus does not drop the reveal it asked for', async () => {
    const user = userEvent.setup({ delay: null });
    let answer: (_value: { ok: true; value: string }) => void = () => {};
    vi.mocked(window.api.sites.revealSecret).mockImplementation(
      () => new Promise((resolve) => (answer = resolve)),
    );
    renderManager();
    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(
      within(requireHtml(row)).getByRole('button', { name: 'siteManagerDialog.titleEdit' }),
    );
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    window.dispatchEvent(new Event('blur'));
    act(() => answer({ ok: true, value: 'revealed' }));
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>('connectionBar.fields.password').value).toBe(
        'revealed',
      ),
    );
  });

  test('requests vault unlock and retries saving a bookmark with the password typed', async () => {
    const user = userEvent.setup({ delay: null });
    const onSave = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, errorCode: 'vaultLocked', error: 'vault is locked' })
      .mockResolvedValueOnce({ ok: true });
    const onVaultUnlockRequired = vi.fn();
    renderManager({ onSave, onVaultUnlockRequired });

    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));
    await user.type(screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' }), 'Test');
    await user.type(
      screen.getByRole('textbox', { name: 'connectionBar.fields.address' }),
      'test.example',
    );
    await user.type(screen.getByLabelText('connectionBar.fields.password'), 'secret');
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => expect(onVaultUnlockRequired).toHaveBeenCalledOnce());
    // Windows Hello takes the focus, and the password field clears with it.
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    onVaultUnlockRequired.mock.calls[0]?.[0]();
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ password: 'secret' }));
  });

  test('requests vault unlock and retries deleting a bookmark', async () => {
    const user = userEvent.setup({ delay: null });
    const onDelete = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, errorCode: 'vaultLocked', error: 'vault is locked' })
      .mockResolvedValueOnce({ ok: true });
    const onVaultUnlockRequired = vi.fn();
    renderManager({ onDelete, onVaultUnlockRequired });

    const siteRow = document.querySelector('.site-manage-content .site-manage-row.is-site');
    await user.click(within(requireHtml(siteRow)).getByRole('button', { name: 'paneMenu.delete' }));
    const confirm = screen.getByRole('alertdialog');
    fireEvent.click(
      within(confirm).getByRole('button', { name: 'siteManagerDialog.deleteBookmarkLabel' }),
    );

    await waitFor(() => expect(onVaultUnlockRequired).toHaveBeenCalledOnce());
    // Until the vault is unlocked the bookmark stays, and the refusal is not shown as an error.
    expect(screen.getByText('Production')).toBeTruthy();
    expect(screen.queryByText('vault is locked')).toBeNull();
    expect(onDelete).toHaveBeenCalledOnce();

    onVaultUnlockRequired.mock.calls[0]?.[0]();
    await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(2));
    expect(onDelete).toHaveBeenLastCalledWith('site-1');
    await waitFor(() => expect(screen.queryByText('Production')).toBeNull());
  });

  test('keeps the bookmark and local-path managers independent', async () => {
    const user = userEvent.setup({ delay: null });
    const bookmarkManager = renderManager();

    expect(screen.getByText('Production')).toBeTruthy();
    expect(screen.queryByText('Workspace')).toBeNull();
    expect(screen.queryByRole('button', { name: 'siteManagerDialog.addLocalBookmark' })).toBeNull();
    bookmarkManager.unmount();

    renderManager({ managerKind: 'localPaths' });
    expect(screen.getByText('Workspace')).toBeTruthy();
    expect(screen.queryByText('Production')).toBeNull();
    expect(screen.queryByRole('button', { name: 'siteManagerDialog.addBookmark' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addLocalBookmark' }));
    expect(screen.getByText('siteManagerDialog.titleNewLocalPath')).toBeTruthy();
    expect(
      screen.getByRole('textbox', { name: 'siteManagerDialog.fields.localPath' }),
    ).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'connectionBar.fields.address' })).toBeNull();
  });

  test('does not offer protocol sorting in the local-path manager', async () => {
    const user = userEvent.setup({ delay: null });
    renderManager({ managerKind: 'localPaths' });
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.sortMode' }));
    expect(screen.queryByRole('option', { name: 'siteManagerDialog.sortProtocol' })).toBeNull();
  });

  test('uses the app-styled bookmark sorting menu', async () => {
    const user = userEvent.setup({ delay: null });
    renderManager();

    const trigger = screen.getByRole('button', { name: 'siteManagerDialog.sortMode' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    await user.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    const byName = screen.getByRole('option', { name: 'siteManagerDialog.sortName' });
    await user.click(byName);
    expect(trigger.textContent).toContain('siteManagerDialog.sortName');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  test('sorting disables drag handles without changing sensor effect dependencies', async () => {
    const errors = vi.spyOn(console, 'error');
    try {
      const user = userEvent.setup({ delay: null });
      const { container } = renderManager();
      const handles = () =>
        Array.from(container.querySelectorAll('.site-manage-list [aria-disabled]'));
      expect(handles().length).toBeGreaterThan(0);
      await user.click(screen.getByRole('button', { name: 'siteManagerDialog.sortMode' }));
      await user.click(screen.getByRole('option', { name: 'siteManagerDialog.sortName' }));
      expect(handles().every((node) => node.getAttribute('aria-disabled') === 'true')).toBe(true);
      await user.click(screen.getByRole('button', { name: 'siteManagerDialog.sortMode' }));
      await user.click(screen.getByRole('option', { name: 'siteManagerDialog.sortManual' }));
      expect(handles().every((node) => node.getAttribute('aria-disabled') === 'false')).toBe(true);
      expect(
        errors.mock.calls.some((args) => String(args[0]).includes('changed size between renders')),
      ).toBe(false);
    } finally {
      errors.mockRestore();
    }
  });

  test('warns before saving a probable duplicate and allows explicit confirmation', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));
    await user.type(screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' }), 'Copy');
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.protocol' }));
    await user.click(screen.getByRole('option', { name: 'SFTP' }));
    await user.type(
      screen.getByRole('textbox', { name: 'connectionBar.fields.address' }),
      'prod.example.test',
    );
    await user.clear(screen.getByRole('textbox', { name: 'connectionBar.fields.port' }));
    await user.type(screen.getByRole('textbox', { name: 'connectionBar.fields.port' }), '22');
    await user.type(screen.getByRole('textbox', { name: 'connectionBar.fields.user' }), 'deploy');
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    expect(props.onSave).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.saveAnyway' }));
    expect(props.onSave).toHaveBeenCalledOnce();
  });

  test.each([
    ['SFTP', 'connectionBar.authToggle.label', false],
    ['FTPS', 'connectionBar.secureToggle.label', true],
  ] as const)(
    '%s checkbox uses Space and leaves Enter unchanged',
    async (protocol, label, initial) => {
      const user = userEvent.setup({ delay: null });
      const { props } = renderManager();
      await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));
      await user.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.protocol' }));
      await user.click(screen.getByRole('option', { name: protocol }));
      const checkbox = screen.getByRole<HTMLInputElement>('checkbox', { name: label });
      const changes = vi.fn();
      checkbox.addEventListener('change', changes);
      checkbox.focus();
      expect(checkbox.checked).toBe(initial);
      await user.keyboard('{Enter}');
      expect(checkbox.checked).toBe(initial);
      expect(changes).not.toHaveBeenCalled();
      await user.keyboard(' ');
      expect(checkbox.checked).toBe(!initial);
      expect(changes).toHaveBeenCalledTimes(1);
      await user.keyboard(' ');
      expect(checkbox.checked).toBe(initial);
      expect(changes).toHaveBeenCalledTimes(2);
      expect(props.onSave).not.toHaveBeenCalled();
    },
  );

  test('a password typed after switching from SFTP with a key to WebDAV is saved', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));
    await user.type(screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' }), 'Dav');
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.protocol' }));
    await user.click(screen.getByRole('option', { name: 'SFTP' }));
    await user.click(screen.getByRole('checkbox', { name: 'connectionBar.authToggle.label' }));
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.protocol' }));
    await user.click(screen.getByRole('option', { name: 'WebDAV' }));
    await user.type(
      screen.getByRole('textbox', { name: 'connectionBar.fields.address' }),
      'https://dav.example.test/',
    );
    await user.type(screen.getByLabelText('connectionBar.fields.password'), 'typed');
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ protocol: 'webdav', password: 'typed', useKeyAuth: false }),
    );
  });

  test('warns when the selected SSH private key uses RSA', async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(window.api.fsLocal.selectKeyFile).mockResolvedValue({
      path: 'C:\\keys\\legacy-rsa',
      isRsa: true,
    });
    renderManager();

    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.protocol' }));
    await user.click(screen.getByRole('option', { name: 'SFTP' }));
    await user.click(screen.getByRole('checkbox', { name: 'connectionBar.authToggle.label' }));
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.keyFile' }));

    expect(screen.getByRole('status').textContent).toBe('connectionBar.rsaKeyWarning');
  });

  test('creates, renames and deletes folders and deletes a bookmark', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.newFolder' }));
    const newFolder = screen.getByRole('textbox', {
      name: 'siteManagerDialog.folderNamePlaceholder',
    });
    await user.type(newFolder, 'Archive{Enter}');
    expect(props.onSaveFolder).toHaveBeenCalledWith({
      name: 'Archive',
      parentId: null,
      managerScope: 'bookmarks',
    });

    const folderRow = screen.getByText('Servers').closest('.site-manage-row');
    await user.click(
      within(requireHtml(folderRow)).getByRole('button', { name: 'filePane.rename' }),
    );
    const rename = screen.getByRole('textbox', {
      name: 'siteManagerDialog.folderNamePlaceholder',
    });
    await user.clear(rename);
    await user.type(rename, 'Hosts{Enter}');
    expect(props.onSaveFolder).toHaveBeenLastCalledWith({
      id: 'folder-1',
      name: 'Hosts',
      parentId: null,
      managerScope: 'bookmarks',
    });

    const siteRow = document.querySelector('.site-manage-content .site-manage-row.is-site');
    await user.click(within(requireHtml(siteRow)).getByRole('button', { name: 'paneMenu.delete' }));
    const siteConfirm = screen.getByRole('alertdialog');
    expect(document.activeElement).toBe(
      within(siteConfirm).getByRole('button', { name: 'common.cancel' }),
    );
    fireEvent.click(
      within(siteConfirm).getByRole('button', { name: 'siteManagerDialog.deleteBookmarkLabel' }),
    );
    await waitFor(() => expect(props.onDelete).toHaveBeenCalledWith('site-1'));

    await user.click(
      within(requireHtml(folderRow)).getByRole('button', { name: 'paneMenu.delete' }),
    );
    const folderConfirm = screen.getByRole('alertdialog');
    expect(document.activeElement).toBe(
      within(folderConfirm).getByRole('button', { name: 'siteManagerDialog.deleteFolderLabel' }),
    );
    await user.keyboard('{Enter}');
    await waitFor(() => expect(props.onDeleteFolder).toHaveBeenCalledWith('folder-1'));
  });

  test('keeps the appearance dropdown fully inside the window when its trigger sits at an edge', async () => {
    const user = userEvent.setup({ delay: null });
    renderManager();
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));

    vi.stubGlobal('innerWidth', 400);
    vi.stubGlobal('innerHeight', 300);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 270,
      bottom: 290,
      left: 350,
      right: 390,
      width: 40,
      height: 20,
      x: 350,
      y: 270,
      toJSON() {},
    });

    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.icon' }));

    const dropdown = requireHtml(document.querySelector('.site-appearance-dropdown'));
    // Mirrors the fixed 6-column, 30px-cell grid .site-icon-dropdown
    // .menu-items sets for SITE_ICONS (24 icons -> 6x4, padding 6px).
    const menuWidth = 6 * 30 + 5 * 4 + 2 * 6;
    const menuHeight = 4 * 30 + 3 * 4 + 2 * 6;
    const top = parseFloat(dropdown.style.top);
    const left = parseFloat(dropdown.style.left);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(left).toBeGreaterThanOrEqual(0);
    expect(top + menuHeight).toBeLessThanOrEqual(window.innerHeight);
    expect(left + menuWidth).toBeLessThanOrEqual(window.innerWidth);
  });

  test('validates required fields on submit, focuses the first invalid field and clears errors on edit', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));

    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).not.toHaveBeenCalled();
    expect(screen.getByText('siteManagerDialog.validation.nameRequired')).toBeTruthy();
    expect(screen.getByText('siteManagerDialog.validation.addressRequired')).toBeTruthy();
    const nameInput = screen.getByLabelText<HTMLInputElement>('siteManagerDialog.fields.name');
    expect(document.activeElement).toBe(nameInput);

    await user.type(nameInput, 'Staging');
    expect(screen.queryByText('siteManagerDialog.validation.nameRequired')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).not.toHaveBeenCalled();
    const hostInput = screen.getByLabelText<HTMLInputElement>('connectionBar.fields.address');
    expect(document.activeElement).toBe(hostInput);

    await user.type(hostInput, 'staging.example.test');
    const portInput = screen.getByLabelText<HTMLInputElement>('connectionBar.fields.port');
    await user.type(portInput, '99999');
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).not.toHaveBeenCalled();
    expect(screen.getByText('siteManagerDialog.validation.invalidPort')).toBeTruthy();
    expect(document.activeElement).toBe(portInput);

    await user.clear(portInput);
    await user.type(portInput, '2121');
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Staging', host: 'staging.example.test', port: 2121 }),
    );
  });

  test('creates a folder inline from the bookmark editor only on save and reuses it on vault retry', async () => {
    const user = userEvent.setup({ delay: null });
    let pendingRetry: (() => void) | null = null;
    const onSaveFolder = vi.fn(async () => ({ ok: true as const, id: 'folder-new' }));
    const onSave = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, errorCode: 'vaultLocked' })
      .mockResolvedValueOnce({ ok: true });
    const onVaultUnlockRequired = vi.fn((retry: () => void) => {
      pendingRetry = retry;
    });
    renderManager({ onSaveFolder, onSave, onVaultUnlockRequired });

    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));
    await user.type(screen.getByLabelText('siteManagerDialog.fields.name'), 'Client FTP');
    await user.type(screen.getByLabelText('connectionBar.fields.address'), 'client.example.test');

    // Creating a folder inline defers persistence until Save.
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.newFolder' }));
    const folderInput = screen.getByLabelText<HTMLInputElement>(
      'siteManagerDialog.folderNamePlaceholder',
    );
    await user.type(folderInput, 'Clients{Enter}');
    expect(onSaveFolder).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: 'siteManagerDialog.fields.folder' }).textContent,
    ).toContain('Clients');

    // Save creates the folder once, then vaultLocked triggers retry without creating a duplicate folder.
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(onVaultUnlockRequired).toHaveBeenCalledOnce());
    expect(onSaveFolder).toHaveBeenCalledOnce();
    expect(onSaveFolder).toHaveBeenCalledWith({
      name: 'Clients',
      parentId: null,
      managerScope: 'bookmarks',
    });
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ parentId: 'folder-new' }));

    await act(async () => {
      pendingRetry?.();
    });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSaveFolder).toHaveBeenCalledOnce();
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ parentId: 'folder-new' }));
  });

  test('cancelling an editor with an inline folder draft creates no folder and exact match reuses existing folder', async () => {
    const user = userEvent.setup({ delay: null });
    const onSaveFolder = vi.fn(async () => ({ ok: true as const, id: 'folder-new' }));
    const { props } = renderManager({ onSaveFolder });

    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.newFolder' }));
    await user.type(
      screen.getByLabelText('siteManagerDialog.folderNamePlaceholder'),
      'Temporary{Enter}',
    );
    await user.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(onSaveFolder).not.toHaveBeenCalled();

    // Exact case-insensitive match to existing "Servers" folder selects it without calling onSaveFolder.
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));
    await user.type(screen.getByLabelText('siteManagerDialog.fields.name'), 'Backup');
    await user.type(screen.getByLabelText('connectionBar.fields.address'), 'backup.example.test');
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.newFolder' }));
    await user.type(
      screen.getByLabelText('siteManagerDialog.folderNamePlaceholder'),
      'servers{Enter}',
    );
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(props.onSave).toHaveBeenCalledOnce());
    expect(onSaveFolder).not.toHaveBeenCalled();
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ parentId: 'folder-1' }));
  });

  test('search filters bookmarks by name, host, user and folder, and connects from results', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager({ entries: searchEntries });

    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.searchPlaceholder' }));
    const search = screen.getByRole('textbox', { name: 'siteManagerDialog.searchPlaceholder' });

    // Matches by remote host, even though the query itself isn't in the name.
    await user.type(search, 'prod.example');
    screen.getByText('Production');
    expect(screen.queryByText('Docs Bucket')).toBeNull();
    // The matched bookmark's parent folder and summary are shown for context.
    screen.getByText('Servers · SFTP · deploy@prod.example.test:22');

    // Matches by WebDAV URL for a root-level bookmark with no parent folder.
    await user.clear(search);
    await user.type(search, 'docs.example');
    screen.getByText('Docs Bucket');
    expect(screen.queryByText('Production')).toBeNull();

    // Matches by folder name too.
    await user.clear(search);
    await user.type(search, 'Servers');
    screen.getByText('Production');
    expect(screen.queryByText('Docs Bucket')).toBeNull();

    // Connecting from a search result behaves like connecting from the tree.
    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(
      within(requireHtml(row)).getByRole('button', {
        name: 'connectionBar.connectTooltip.connect',
      }),
    );
    expect(props.onConnect).toHaveBeenCalledWith(expect.objectContaining({ id: 'site-1' }));

    // A query matching nothing shows the empty state instead of a blank list.
    await user.clear(search);
    await user.type(search, 'no such bookmark');
    screen.getByText('siteManagerDialog.noSearchResults');

    // Clearing the search restores the normal folder tree.
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.clearSearch' }));
    expect((search as HTMLInputElement).value).toBe('');
    expect(screen.getByText('Servers').closest('.site-manage-row.is-folder')).not.toBeNull();
  });
});

describe('Site Manager tree: click-to-connect, keyboard model and quick actions', () => {
  beforeEach(() => {
    installSiteManagerApiMocks();
  });

  test('clicking a site row connects; clicking its own buttons does not', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(requireHtml(row));
    expect(props.onConnect).toHaveBeenCalledWith(expect.objectContaining({ id: 'site-1' }));

    vi.mocked(props.onConnect).mockClear();
    await user.click(
      within(requireHtml(row)).getByRole('button', { name: 'siteManagerDialog.titleEdit' }),
    );
    expect(props.onConnect).not.toHaveBeenCalled();
  });

  test('Enter connects a focused site row and toggles a focused folder row', () => {
    const { props } = renderManager();

    const siteRow = screen.getByText('Production').closest('.site-manage-row');
    fireEvent.keyDown(requireHtml(siteRow), { key: 'Enter' });
    expect(props.onConnect).toHaveBeenCalledWith(expect.objectContaining({ id: 'site-1' }));

    const folderRow = screen.getByRole('treeitem', { name: 'Servers' });
    expect(folderRow.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(folderRow, { key: 'Enter' });
    expect(folderRow.getAttribute('aria-expanded')).toBe('false');
    // Restore the shared module-level expanded-state before the next test —
    // collapsedFolderIds persists across every test in this file.
    fireEvent.keyDown(folderRow, { key: 'Enter' });
    expect(folderRow.getAttribute('aria-expanded')).toBe('true');
  });

  test('F2 opens the edit form for a site and inline-renames a focused folder', async () => {
    const { props } = renderManager();

    const siteRow = screen.getByText('Production').closest('.site-manage-row');
    fireEvent.keyDown(requireHtml(siteRow), { key: 'F2' });
    expect(
      screen.getByRole<HTMLInputElement>('textbox', { name: 'siteManagerDialog.fields.name' })
        .value,
    ).toBe('Production');
    await userEvent
      .setup({ delay: null })
      .click(screen.getByRole('button', { name: 'common.cancel' }));

    const folderRow = screen.getByRole('treeitem', { name: 'Servers' });
    fireEvent.keyDown(folderRow, { key: 'F2' });
    expect(
      screen.getByRole<HTMLInputElement>('textbox', {
        name: 'siteManagerDialog.folderNamePlaceholder',
      }).value,
    ).toBe('Servers');
    fireEvent.keyDown(
      screen.getByRole('textbox', { name: 'siteManagerDialog.folderNamePlaceholder' }),
      { key: 'Escape' },
    );
    expect(props.onSaveFolder).not.toHaveBeenCalled();
  });

  test('Escape and the ✕ button back out of the edit form instead of closing the whole dialog', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));
    expect(screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' })).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: 'siteManagerDialog.fields.name' })).toBeNull();
    expect(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));
    await user.click(screen.getByRole('button', { name: 'common.close' }));
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' })).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  test('asks before Escape or a click outside drops an edited bookmark', async () => {
    const user = userEvent.setup({ delay: null });
    const { props, container } = renderManager();

    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(
      within(requireHtml(row)).getByRole('button', { name: 'siteManagerDialog.titleEdit' }),
    );
    const name = screen.getByRole<HTMLInputElement>('textbox', {
      name: 'siteManagerDialog.fields.name',
    });
    await user.type(name, ' 2');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeTruthy();
    // Escape on the prompt dismisses only the prompt; the edit survives.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeNull();
    expect(name.value).toBe('Production 2');

    fireEvent.mouseDown(requireHtml(container.querySelector('.modal-overlay')));
    const prompt = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    await user.click(within(prompt).getByRole('button', { name: 'settings.discardChanges' }));

    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' })).toBeTruthy();
  });

  test('saves an edited bookmark from the unsaved-changes prompt', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(
      within(requireHtml(row)).getByRole('button', { name: 'siteManagerDialog.titleEdit' }),
    );
    await user.type(screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' }), ' 2');
    await user.click(screen.getByRole('button', { name: 'common.close' }));

    const prompt = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    await user.click(within(prompt).getByRole('button', { name: 'common.save' }));

    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'site-1', name: 'Production 2' }),
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' })).toBeTruthy(),
    );
  });

  test('a revealed saved password is not an unsaved change, a typed one is', async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(window.api.sites.revealSecret).mockResolvedValue({ ok: true, value: 'revealed' });
    renderManager();

    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(
      within(requireHtml(row)).getByRole('button', { name: 'siteManagerDialog.titleEdit' }),
    );
    const input = screen.getByLabelText<HTMLInputElement>('connectionBar.fields.password');
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    await waitFor(() => expect(input.value).toBe('revealed'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeNull();
    expect(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));
    await user.type(screen.getByLabelText('connectionBar.fields.password'), 'typed');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeTruthy();
  });

  test('Escape on the duplicate warning keeps the bookmark form open', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));
    await user.type(screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' }), 'Copy');
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.protocol' }));
    await user.click(screen.getByRole('option', { name: 'SFTP' }));
    await user.type(
      screen.getByRole('textbox', { name: 'connectionBar.fields.address' }),
      'prod.example.test',
    );
    await user.type(screen.getByRole('textbox', { name: 'connectionBar.fields.user' }), 'deploy');
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(screen.getByRole('button', { name: 'siteManagerDialog.saveAnyway' })).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'siteManagerDialog.saveAnyway' })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' })).toBeTruthy();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  test('Delete opens a confirmation for the focused row', () => {
    renderManager();
    const siteRow = screen.getByText('Production').closest('.site-manage-row');
    fireEvent.keyDown(requireHtml(siteRow), { key: 'Delete' });
    expect(
      screen.getByRole('alertdialog', { name: 'siteManagerDialog.deleteBookmarkTitle' }),
    ).toBeTruthy();
  });

  test('ArrowDown moves focus from a folder header to its own expanded child', () => {
    renderManager();
    const folderRow = screen.getByRole('treeitem', { name: 'Servers' });
    const siteRow = screen.getByText('Production').closest('.site-manage-row');
    fireEvent.keyDown(folderRow, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(siteRow);
    fireEvent.keyDown(requireHtml(siteRow), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(folderRow);
  });

  test('collapsing a folder restores the roving tab stop from its hidden child', async () => {
    renderManager();
    const folderRow = screen.getByRole('treeitem', { name: 'Servers' });
    const siteRow = requireHtml(screen.getByText('Production').closest('.site-manage-row'));
    fireEvent.focus(siteRow);

    fireEvent.click(
      within(folderRow).getByRole('button', { name: 'siteManagerDialog.collapseFolder' }),
    );

    await waitFor(() => expect(folderRow.tabIndex).toBe(0));
    expect(screen.queryByRole('treeitem', { name: /^Production\b/ })).toBeNull();

    // Restore the shared module-level expanded-state for following cases.
    fireEvent.click(
      within(folderRow).getByRole('button', { name: 'siteManagerDialog.expandFolder' }),
    );
  });

  test('nests a folder child group inside its parent treeitem', () => {
    renderManager();
    const folder = screen.getByRole('treeitem', { name: 'Servers' });
    const group = within(folder).getByRole('group');
    expect(within(group).getByRole('treeitem', { name: /^Production\b/ })).not.toBeNull();
    expect(folder.parentElement?.getAttribute('role')).toBe('tree');
  });

  test('duplicating a site saves a copy at once under the next free name', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(
      within(requireHtml(row)).getByRole('button', { name: 'siteManagerDialog.duplicate' }),
    );

    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Production (2)',
        host: 'prod.example.test',
        parentId: 'folder-1',
      }),
    );
    expect(screen.queryByRole('textbox', { name: 'siteManagerDialog.fields.name' })).toBeNull();
    // A duplicate is a new bookmark: no `id` key, so the backend creates it.
    expect(vi.mocked(props.onSave).mock.calls[0]?.[0]).not.toHaveProperty('id');
  });

  test('a failure in the list shows a persistent dismissible alert instead of a transient footer notice', async () => {
    const user = userEvent.setup({ delay: null });
    const { container, props } = renderManager();
    vi.mocked(props.onSave).mockResolvedValueOnce({ ok: false, error: 'disk is full' });

    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(
      within(requireHtml(row)).getByRole('button', { name: 'siteManagerDialog.duplicate' }),
    );

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('disk is full');
    const footer = requireHtml(container.querySelector('.site-manager-footer'));
    expect(footer.className).not.toContain('is-leaving');
    expect(within(footer).getByRole('status').textContent).toBe('');
    expect(alert.className).toContain('status-strip-error');
    expect(within(alert).getByRole('button', { name: 'common.copy' })).toBeTruthy();
    expect(document.querySelector('.form-error')).toBeNull();

    await user.click(within(alert).getByRole('button', { name: 'common.close' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  test('local-path delete confirmation names the object and surfaces delete failures as an alert', async () => {
    const user = userEvent.setup({ delay: null });
    const onDelete = vi.fn().mockResolvedValueOnce({ ok: false, error: 'cannot delete' });
    renderManager({ managerKind: 'localPaths', onDelete });

    const row = requireHtml(screen.getByText('Workspace').closest('.site-manage-row'));
    await user.click(within(row).getByRole('button', { name: 'paneMenu.delete' }));
    const confirm = screen.getByRole('alertdialog', {
      name: 'siteManagerDialog.deleteLocalPathTitle',
    });
    expect(document.activeElement).toBe(
      within(confirm).getByRole('button', { name: 'siteManagerDialog.deleteLocalPathLabel' }),
    );
    await user.keyboard('{Enter}');

    expect((await screen.findByRole('alert')).textContent).toContain('cannot delete');
  });

  test('"New Bookmark Here" from a folder saves the new bookmark into that folder', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    const folderRow = screen.getByText('Servers').closest('.site-manage-row.is-folder');
    await user.click(
      within(requireHtml(folderRow)).getByRole('button', {
        name: 'siteManagerDialog.newBookmarkInFolder',
      }),
    );

    await user.type(screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' }), 'X');
    await user.type(
      screen.getByRole('textbox', { name: 'connectionBar.fields.address' }),
      'x.example',
    );
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ parentId: 'folder-1' }));
  });

  test('search results expose connect, duplicate and context-menu quick actions', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager({ entries: searchEntries });
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.searchPlaceholder' }));
    await user.type(
      screen.getByRole('textbox', { name: 'siteManagerDialog.searchPlaceholder' }),
      'Production',
    );

    const row = screen.getByText('Production').closest('.site-manage-row');
    await user.click(
      within(requireHtml(row)).getByRole('button', {
        name: 'connectionBar.connectTooltip.connect',
      }),
    );
    expect(props.onConnect).toHaveBeenCalledWith(expect.objectContaining({ id: 'site-1' }));

    fireEvent.contextMenu(requireHtml(row), { clientX: 20, clientY: 20 });
    await user.click(screen.getByText('siteManagerDialog.duplicate'));
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ name: 'Production (2)' }));
  });

  test('the "..." overflow trigger is gone from bookmark and folder rows', () => {
    renderManager();
    expect(screen.queryByRole('button', { name: 'toolbarOverflowMenu.more' })).toBeNull();
  });

  test('right-click rename on a bookmark edits its name inline without opening the full editor', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    const row = screen.getByText('Production').closest('.site-manage-row');
    fireEvent.contextMenu(requireHtml(row), { clientX: 10, clientY: 10 });
    await user.click(screen.getByText('filePane.rename'));

    const rename = screen.getByRole('textbox', { name: 'filePane.rename' });
    expect((rename as HTMLInputElement).value).toBe('Production');
    await user.clear(rename);
    await user.type(rename, 'Prod Renamed{Enter}');

    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'site-1', name: 'Prod Renamed', host: 'prod.example.test' }),
    );
    expect(screen.queryByRole('textbox', { name: 'siteManagerDialog.fields.name' })).toBeNull();
  });

  test('Tab reaches every row, folder headers included, on every pass', async () => {
    const user = userEvent.setup({ delay: null });
    renderManager();

    const reached: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      await user.tab();
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.getAttribute('role') === 'treeitem') {
        reached.push(active.dataset.rowId ?? '');
      }
    }

    expect(reached.filter((id) => id === 'folder-1').length).toBeGreaterThanOrEqual(2);
    expect(reached.filter((id) => id === 'site-1').length).toBeGreaterThanOrEqual(2);
    expect(reached.slice(0, 4)).toEqual(['folder-1', 'site-1', 'folder-1', 'site-1']);
  });

  test('Space on a focused folder row picks it up, and Escape then only drops it', async () => {
    const { props } = renderManager();

    const folderRow = screen.getByRole('treeitem', { name: 'Servers' });
    act(() => {
      fireEvent.keyDown(folderRow, { key: ' ', code: 'Space' });
    });
    expect(folderRow.classList.contains('dragging')).toBe(true);

    // dnd-kit's KeyboardSensor starts listening for keys on the next tick.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' });
    });
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('treeitem', { name: 'Servers' }).classList.contains('dragging')).toBe(
      false,
    );
  });

  test.each([
    ['search', 'siteManagerDialog.searchPlaceholder'],
    ['new folder', 'siteManagerDialog.folderNamePlaceholder'],
    ['bookmark rename', 'filePane.rename'],
    ['folder rename', 'siteManagerDialog.folderNamePlaceholder'],
  ])('Escape in the %s field backs out of it without closing the dialog', async (field, label) => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    if (field === 'new folder') {
      await user.click(screen.getByRole('button', { name: 'siteManagerDialog.newFolder' }));
    } else if (field === 'bookmark rename') {
      const row = screen.getByText('Production').closest('.site-manage-row');
      fireEvent.contextMenu(requireHtml(row), { clientX: 10, clientY: 10 });
      await user.click(screen.getByText('filePane.rename'));
    } else if (field === 'folder rename') {
      fireEvent.keyDown(screen.getByRole('treeitem', { name: 'Servers' }), { key: 'F2' });
    }

    fireEvent.keyDown(screen.getByRole('textbox', { name: label }), { key: 'Escape' });
    expect(props.onClose).not.toHaveBeenCalled();
  });

  test('reports and rolls back a failed keyboard reorder', async () => {
    const sourceSite = entries.find((entry) => entry.id === 'site-1')!;
    const rootEntries = [
      { ...sourceSite, id: 'site-a', name: 'Alpha', parentId: null },
      { ...sourceSite, id: 'site-b', name: 'Beta', parentId: null },
    ];
    const onApplyLayout = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'Layout failed' })
      .mockResolvedValueOnce({ ok: true });
    renderManager({
      entries: rootEntries,
      onApplyLayout,
    });

    const alpha = screen.getByRole('treeitem', { name: /^Alpha\b/ });
    fireEvent.keyDown(alpha, { key: 'ArrowDown', altKey: true });

    expect((await screen.findByRole('alert')).textContent).toContain('Layout failed');
    expect(onApplyLayout).toHaveBeenCalledOnce();
    expect(screen.getAllByRole('treeitem').map((row) => row.dataset.rowId)).toEqual([
      'site-a',
      'site-b',
    ]);

    // A subsequent successful reorder clears the previous error banner.
    fireEvent.keyDown(screen.getByRole('treeitem', { name: /^Alpha\b/ }), {
      key: 'ArrowDown',
      altKey: true,
    });
    await waitFor(() => expect(onApplyLayout).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

test('the footer counts the entries and an import here reports in their place', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  const done = { text: 'Imported: Bookmarks', short: 'Imported' };
  const settingsTransfer = {
    exportSettings: vi.fn(),
    previewImport: vi.fn(async () => ({ hasSecrets: false })),
    applyImport: vi.fn(async () => ({ done, warnings: null })),
    discardImport: vi.fn(),
  };
  const { container } = renderManager({ settingsTransfer });
  const footer = requireHtml(container.querySelector('.site-manager-footer'));
  expect(within(footer).getByText('siteManagerDialog.footerFolders')).toBeTruthy();
  expect(within(footer).getByText('siteManagerDialog.footerSites')).toBeTruthy();

  await user.click(screen.getByRole('button', { name: 'siteManagerDialog.importBookmarks' }));
  await user.click(screen.getByRole('button', { name: 'importSettingsDialog.confirmLabel' }));
  await waitFor(() => expect(settingsTransfer.applyImport).toHaveBeenCalledOnce());
  expect(footer.className).toContain('is-leaving');
  // jsdom has no AnimationEvent, so React listens for the prefixed name there.
  fireEvent(
    within(footer).getByText('siteManagerDialog.footerFolders'),
    new Event('webkitAnimationEnd', { bubbles: true }),
  );
  // Screen readers get the full text; jsdom lays nothing out, so it fits.
  expect(within(footer).getByRole('status').textContent).toBe(
    'Imported: BookmarksImported: Bookmarks',
  );
  expect(within(footer).queryByText('siteManagerDialog.footerFolders')).toBeNull();
});

test('flat lists omit folder indent and local path rows show their path and local tooltips', () => {
  installSiteManagerApiMocks();
  const localOnly: ManagedSite[] = [
    {
      id: 'local-1',
      kind: 'local',
      name: 'Workspace',
      localPath: 'C:\\Workspace',
      parentId: null,
    },
  ];
  const { container } = renderManager({ managerKind: 'localPaths', entries: localOnly });
  const content = requireHtml(container.querySelector('.site-manage-content'));
  expect(content.classList.contains('no-folders')).toBe(true);
  expect(screen.getByText('C:\\Workspace')).toBeTruthy();
  const row = requireHtml(screen.getByText('Workspace').closest('.site-manage-row'));
  expect(
    within(row).getByRole('button', { name: 'common.open' }).getAttribute('data-tooltip'),
  ).toBe('common.open');
  expect(
    within(row)
      .getByRole('button', { name: 'siteManagerDialog.titleEditLocalPath' })
      .getAttribute('data-tooltip'),
  ).toBe('siteManagerDialog.titleEditLocalPath');
});

test('editor save failures dock in StatusStripMessage outside the form and dismiss cleanly', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  const onSave = vi.fn().mockResolvedValueOnce({ ok: false, error: 'vault locked' });
  renderManager({ onSave });

  await user.click(screen.getByRole('button', { name: 'siteManagerDialog.addBookmark' }));
  await user.type(screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' }), 'New');
  await user.type(
    screen.getByRole('textbox', { name: 'connectionBar.fields.address' }),
    'ftp.example.test',
  );
  await user.click(screen.getByRole('button', { name: 'common.save' }));

  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('vault locked');
  expect(alert.className).toContain('site-manager-error');
  expect(alert.className).toContain('status-strip-error');
  expect(alert.closest('.site-edit-form')).toBeNull();
  expect(within(alert).getByRole('button', { name: 'common.copy' })).toBeTruthy();

  await user.click(within(alert).getByRole('button', { name: 'common.close' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

test('empty local paths list shows local-path empty copy and CTA to add a local bookmark', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  renderManager({ managerKind: 'localPaths', entries: [] });

  expect(screen.getByText('siteManager.emptyLocalPaths')).toBeTruthy();
  const emptyCta = within(requireHtml(document.querySelector('.site-manager-empty'))).getByRole(
    'button',
    { name: 'siteManagerDialog.addLocalBookmark' },
  );
  await user.click(emptyCta);
  expect(screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' })).toBeTruthy();
});
