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

const treeContainer = (root: ParentNode = document) =>
  requireHtml(root.querySelector('.site-manage-content'));

const inspectorContainer = (root: ParentNode = document) =>
  requireHtml(root.querySelector('.bm-inspector'));

const toolbarButton = (action: string, root: ParentNode = document) =>
  requireHtml(root.querySelector(`button[data-action="${action}"]`));

const rowById = (id: string, root: ParentNode = document) =>
  requireHtml(root.querySelector(`[role="treeitem"][data-row-id="${id}"]`));

const folderHeaderById = (id: string, root: ParentNode = document) =>
  requireHtml(rowById(id, root).querySelector('.site-manage-row.is-folder'));

let locks: ReturnType<typeof vaultLockEvents>;

function installSiteManagerApiMocks() {
  localStorage.clear();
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
    'prefills and saves a %s connection using the compact save dialog and closes on save',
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
      expect(screen.queryByRole('tablist')).toBeNull();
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
          port: protocol === 'webdav' ? null : 2222,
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
      expect(props.onClose).toHaveBeenCalledOnce();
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
    const newFolder = toolbarButton('add-folder');
    await user.click(newFolder);
    const field = screen.getByRole('textbox', { name: 'siteManagerDialog.folderNamePlaceholder' });
    await user.click(newFolder);
    await user.click(newFolder);
    expect(screen.getByRole('textbox', { name: 'siteManagerDialog.folderNamePlaceholder' })).toBe(
      field,
    );
    expect(document.activeElement).toBe(field);
  });

  test('creates and edits a bookmark in the inspector', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    await user.click(toolbarButton('add-item'));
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

    // Select existing bookmark in the tree and edit it in the right-pane inspector.
    await user.click(rowById('site-1'));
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
    fireEvent.contextMenu(rowById('folder-1'));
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
    await user.click(toolbarButton('add-item'));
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
    await user.click(rowById('site-1'));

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
    await user.click(rowById('site-1'));
    const settings = renderHook(useVaultSettings);

    const input = screen.getByLabelText<HTMLInputElement>('connectionBar.fields.password');
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    await waitFor(() => expect(input.value).toBe('revealed-bookmark-secret'));

    await act(async () => {
      await settings.result.current.lockVault();
    });
    expect(window.api.vault.lock).toHaveBeenCalledOnce();
    await waitFor(() => expect(input.value).toBe(''));
  });

  test('a saved password separates locked viewing from replacement editing and toggles dirty footer', async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(window.api.sites.revealSecret).mockResolvedValue({ ok: true, value: 'saved-secret' });
    const { props } = renderManager();
    await user.click(rowById('site-1'));
    const input = screen.getByLabelText<HTMLInputElement>('connectionBar.fields.password');
    const edit = screen.getByRole('button', { name: 'siteManagerDialog.changeSavedPassword' });
    expect(input.readOnly).toBe(true);
    expect(screen.queryByText('siteManagerDialog.savedSecretHint')).toBeNull();
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();

    // While locked, Show Password reveals the saved password read-only without marking dirty.
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    await waitFor(() => expect(input.value).toBe('saved-secret'));
    expect(window.api.sites.revealSecret).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();

    // Entering replace mode clears any revealed password and hides the eye until new text is typed.
    await user.click(edit);
    expect(input.readOnly).toBe(false);
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
    expect(screen.getByText('siteManagerDialog.savedSecretHint')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'common.showPassword' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'common.hidePassword' })).toBeNull();

    // Typing a new password immediately marks dirty and shows Discard / Save footer.
    await user.type(input, 'draft');
    expect(screen.getByText('siteManagerDialog.savedSecretReplaceHint')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'common.save' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    expect(input.type).toBe('text');
    expect(input.value).toBe('draft');
    expect(window.api.sites.revealSecret).toHaveBeenCalledTimes(1);

    // Pressed again, it drops the draft, re-locks, and returns the footer to Connect.
    await user.click(edit);
    expect(input.readOnly).toBe(true);
    expect(input.value).toBe('');
    expect(screen.queryByText('siteManagerDialog.savedSecretHint')).toBeNull();
    expect(screen.getByRole('button', { name: 'common.showPassword' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();

    // Editing another field saves with empty replacement password (keeps saved secret intact).
    await user.type(screen.getByLabelText('siteManagerDialog.fields.name'), ' 2');
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ password: '' }));
  });

  test('a password typed right after removing the saved one is taken in full', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();
    await user.click(rowById('site-1'));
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
    await user.click(rowById('site-1'));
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
    await user.click(screen.getByRole('button', { name: 'common.save' }));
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
    const password = () => screen.getByLabelText<HTMLInputElement>('connectionBar.fields.password');

    // Asked for Production, answered after switching selection to Staging.
    await user.click(rowById('site-1'));
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    await user.click(rowById('site-3'));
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
    await user.click(rowById('site-1'));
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

    await user.click(toolbarButton('add-item'));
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

    await user.click(toolbarButton('delete-item'));
    const confirm = screen.getByRole('alertdialog');
    fireEvent.click(
      within(confirm).getByRole('button', { name: 'siteManagerDialog.deleteBookmarkLabel' }),
    );

    await waitFor(() => expect(onVaultUnlockRequired).toHaveBeenCalledOnce());
    // Until the vault is unlocked the bookmark stays, and the refusal is not shown as an error.
    expect(within(treeContainer()).getByText('Production')).toBeTruthy();
    expect(screen.queryByText('vault is locked')).toBeNull();
    expect(onDelete).toHaveBeenCalledOnce();

    onVaultUnlockRequired.mock.calls[0]?.[0]();
    await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(2));
    expect(onDelete).toHaveBeenLastCalledWith('site-1');
    await waitFor(() => expect(within(treeContainer()).queryByText('Production')).toBeNull());
  });

  test('switches cleanly between Servers and Local Paths via header tabs with dirty protection', async () => {
    const user = userEvent.setup({ delay: null });
    renderManager();

    expect(within(treeContainer()).getByText('Production')).toBeTruthy();
    expect(within(treeContainer()).queryByText('Workspace')).toBeNull();
    expect(toolbarButton('add-item').getAttribute('aria-label')).toBe(
      'siteManagerDialog.addBookmark',
    );

    // Nothing is selected on open; select site-1 first to test dirty protection on tab switch.
    expect(within(inspectorContainer()).getByText('siteManagerDialog.selectItemHint')).toBeTruthy();
    await user.click(rowById('site-1'));

    // Dirty edit blocks silent scope switch and opens UnsavedChangesDialog (Cancel focused).
    await user.type(screen.getByLabelText('siteManagerDialog.fields.name'), ' edited');
    await user.click(screen.getByRole('tab', { name: 'siteManagerDialog.scopeLocalPaths' }));
    const prompt = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    expect(document.activeElement).toBe(
      within(prompt).getByRole('button', { name: 'common.cancel' }),
    );
    await user.click(within(prompt).getByRole('button', { name: 'settings.discardChanges' }));

    expect(within(treeContainer()).getByText('Workspace')).toBeTruthy();
    expect(within(treeContainer()).queryByText('Production')).toBeNull();
    expect(toolbarButton('add-item').getAttribute('aria-label')).toBe(
      'siteManagerDialog.addLocalBookmark',
    );
    // First visit to Local Paths leaves the right panel empty with a hint until an item is clicked.
    expect(
      within(inspectorContainer()).getByText('siteManagerDialog.selectLocalPathHint'),
    ).toBeTruthy();
    await user.click(rowById('local-1'));
    expect(
      screen.getByRole('textbox', { name: 'siteManagerDialog.fields.localPath' }),
    ).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'connectionBar.fields.address' })).toBeNull();
  });

  test('sort dropdown offers Sort modes, hides protocol sort in Local Paths, and disables drag reorder when sorted', async () => {
    const errors = vi.spyOn(console, 'error');
    try {
      const user = userEvent.setup({ delay: null });
      const { props } = renderManager({
        entries: [
          ...entries,
          {
            id: 'site-2',
            kind: 'site',
            name: 'Alpha',
            protocol: 'ftp',
            host: 'alpha.test',
            parentId: null,
          },
          {
            id: 'site-3',
            kind: 'site',
            name: 'Zulu',
            protocol: 'sftp',
            host: 'zulu.test',
            parentId: null,
          },
        ],
      });

      const sortTrigger = () => screen.getByRole('button', { name: 'siteManagerDialog.sortMode' });
      await user.click(sortTrigger());
      expect(screen.getByRole('option', { name: 'siteManagerDialog.sortProtocol' })).toBeTruthy();
      await user.click(screen.getByRole('option', { name: 'siteManagerDialog.sortName' }));
      expect(localStorage.getItem('bookmarkSortMode:bookmarks')).toBe('name');

      // Alt+ArrowDown does not reorder when sorted by Name.
      fireEvent.keyDown(rowById('site-2'), { key: 'ArrowDown', altKey: true });
      expect(props.onApplyLayout).not.toHaveBeenCalled();

      // More menu keeps folder/transfer actions without duplicating sort options.
      await user.click(toolbarButton('more-actions'));
      expect(
        screen.queryByRole('menuitemradio', { name: 'siteManagerDialog.sortName' }),
      ).toBeNull();
      expect(
        screen.getByRole('menuitem', { name: 'siteManagerDialog.importBookmarks' }),
      ).toBeTruthy();
      await user.click(toolbarButton('more-actions'));

      // Switch to Local Paths -> Protocol sort option is omitted.
      await user.click(screen.getByRole('tab', { name: 'siteManagerDialog.scopeLocalPaths' }));
      await user.click(sortTrigger());
      expect(screen.queryByRole('option', { name: 'siteManagerDialog.sortProtocol' })).toBeNull();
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
    await user.click(toolbarButton('add-item'));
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
      await user.click(toolbarButton('add-item'));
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

    await user.click(toolbarButton('add-item'));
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

    await user.click(toolbarButton('add-item'));
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.protocol' }));
    await user.click(screen.getByRole('option', { name: 'SFTP' }));
    await user.click(screen.getByRole('checkbox', { name: 'connectionBar.authToggle.label' }));
    await user.click(screen.getByRole('button', { name: 'siteManagerDialog.fields.keyFile' }));

    expect(within(inspectorContainer()).getByRole('status').textContent).toBe(
      'connectionBar.rsaKeyWarning',
    );
  });

  test('creates, renames and deletes folders and bookmarks with Cancel focused by default on every delete', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    await user.click(toolbarButton('add-folder'));
    const newFolder = screen.getByRole('textbox', {
      name: 'siteManagerDialog.folderNamePlaceholder',
    });
    await user.type(newFolder, 'Archive{Enter}');
    expect(props.onSaveFolder).toHaveBeenCalledWith({
      name: 'Archive',
      parentId: null,
      managerScope: 'bookmarks',
    });

    fireEvent.contextMenu(rowById('folder-1'));
    await user.click(screen.getByRole('menuitem', { name: 'filePane.rename' }));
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

    // Deleting a bookmark focuses Cancel by default (P0 safety fix).
    fireEvent.contextMenu(rowById('site-1'));
    await user.click(screen.getByRole('menuitem', { name: 'paneMenu.delete' }));
    const siteConfirm = screen.getByRole('alertdialog');
    expect(document.activeElement).toBe(
      within(siteConfirm).getByRole('button', { name: 'common.cancel' }),
    );
    fireEvent.click(
      within(siteConfirm).getByRole('button', { name: 'siteManagerDialog.deleteBookmarkLabel' }),
    );
    await waitFor(() => expect(props.onDelete).toHaveBeenCalledWith('site-1'));

    // Deleting a folder ALSO focuses Cancel by default (Enter must NOT delete!).
    fireEvent.contextMenu(rowById('folder-1'));
    await user.click(screen.getByRole('menuitem', { name: 'siteManagerDialog.deleteFolderLabel' }));
    const folderConfirm = screen.getByRole('alertdialog');
    expect(document.activeElement).toBe(
      within(folderConfirm).getByRole('button', { name: 'common.cancel' }),
    );
    fireEvent.click(
      within(folderConfirm).getByRole('button', { name: 'siteManagerDialog.deleteFolderLabel' }),
    );
    await waitFor(() => expect(props.onDeleteFolder).toHaveBeenCalledWith('folder-1'));
  });

  test('FolderInspector shows branch stats, saves rename/reparent, blocks sibling duplicates, and disables New subfolder at depth 4', async () => {
    const user = userEvent.setup({ delay: null });
    const deepEntries: ManagedSite[] = [
      { id: 'f1', kind: 'folder', name: 'Clients', parentId: null },
      { id: 'f2', kind: 'folder', name: 'EU', parentId: 'f1' },
      { id: 'f3', kind: 'folder', name: 'Prod', parentId: 'f2' },
      { id: 'f4', kind: 'folder', name: 'Edge', parentId: 'f3' },
      { id: 'other', kind: 'folder', name: 'Other', parentId: null },
      { id: 's1', kind: 'site', name: 'Direct', host: 'a.test', parentId: 'f1' },
      { id: 's2', kind: 'site', name: 'Deep', host: 'b.test', parentId: 'f4' },
    ];
    const { props } = renderManager({ entries: deepEntries });

    await user.click(folderHeaderById('f1'));
    const insp = inspectorContainer();
    // Single-line summary shows both subfolders and items in branch without KPI blocks.
    expect(insp.querySelector('.folder-summary-value')?.textContent).toBe(
      'filePane.summaryFoldersAndFiles',
    );
    expect(insp.querySelector('.folder-stats-grid')).toBeNull();
    expect(
      within(insp).getByRole<HTMLButtonElement>('button', {
        name: 'siteManagerDialog.newSubfolder',
      }).disabled,
    ).toBe(false);

    // Duplicate sibling name (`Other`) shows inline error without calling onSaveFolder.
    const nameInput = within(insp).getByLabelText<HTMLInputElement>(
      'siteManagerDialog.folderInspector.nameLabel',
    );
    await user.clear(nameInput);
    await user.type(nameInput, 'other');
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSaveFolder).not.toHaveBeenCalled();
    expect(within(insp).getByRole('alert').textContent).toBe(
      'siteManagerDialog.validation.duplicateFolderName',
    );

    // Valid rename saves via onSaveFolder.
    await user.clear(nameInput);
    await user.type(nameInput, 'Accounts');
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    expect(props.onSaveFolder).toHaveBeenCalledWith({
      id: 'f1',
      name: 'Accounts',
      parentId: null,
      managerScope: 'bookmarks',
    });

    // Depth-4 folder disables "New subfolder".
    await user.click(folderHeaderById('f4'));
    expect(
      within(inspectorContainer()).getByRole<HTMLButtonElement>('button', {
        name: 'siteManagerDialog.newSubfolder',
      }).disabled,
    ).toBe(true);
  });

  test('keeps the appearance dropdown fully inside the window when its trigger sits at an edge', async () => {
    const user = userEvent.setup({ delay: null });
    renderManager();
    await user.click(toolbarButton('add-item'));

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
    await user.click(toolbarButton('add-item'));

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
    const { props } = renderManager({ onSaveFolder, onSave, onVaultUnlockRequired });

    await user.click(toolbarButton('add-item'));
    await user.type(screen.getByLabelText('siteManagerDialog.fields.name'), 'Client FTP');
    await user.type(screen.getByLabelText('connectionBar.fields.address'), 'client.example.test');

    // Creating a folder inline defers persistence until Save.
    await user.click(
      within(inspectorContainer()).getByRole('button', { name: 'siteManagerDialog.newFolder' }),
    );
    const folderInput = screen.getByLabelText<HTMLInputElement>(
      'siteManagerDialog.folderNamePlaceholder',
    );
    await user.type(folderInput, 'Clients{Enter}');
    expect(onSaveFolder).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: 'siteManagerDialog.fields.folder' }).textContent,
    ).toContain('Clients');

    // Save creates the folder, rolls it back on vaultLocked so cancelling unlock
    // leaves no stray empty folder, and recreates it cleanly on retry.
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(onVaultUnlockRequired).toHaveBeenCalledOnce());
    expect(onSaveFolder).toHaveBeenCalledOnce();
    expect(onSaveFolder).toHaveBeenCalledWith({
      name: 'Clients',
      parentId: null,
      managerScope: 'bookmarks',
    });
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ parentId: 'folder-new' }));
    expect(props.onDeleteFolder).toHaveBeenCalledWith('folder-new');

    await act(async () => {
      pendingRetry?.();
    });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSaveFolder).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ parentId: 'folder-new' }));
  });

  test('cancelling an editor with an inline folder draft creates no folder and exact match reuses existing folder', async () => {
    const user = userEvent.setup({ delay: null });
    const onSaveFolder = vi.fn(async () => ({ ok: true as const, id: 'folder-new' }));
    const { props } = renderManager({ onSaveFolder });

    await user.click(toolbarButton('add-item'));
    await user.click(
      within(inspectorContainer()).getByRole('button', { name: 'siteManagerDialog.newFolder' }),
    );
    await user.type(
      screen.getByLabelText('siteManagerDialog.folderNamePlaceholder'),
      'Temporary{Enter}',
    );
    await user.click(toolbarButton('discard-changes'));
    expect(onSaveFolder).not.toHaveBeenCalled();

    // Exact case-insensitive match to existing "Servers" folder selects it without calling onSaveFolder.
    await user.click(toolbarButton('add-item'));
    await user.type(screen.getByLabelText('siteManagerDialog.fields.name'), 'Backup');
    await user.type(screen.getByLabelText('connectionBar.fields.address'), 'backup.example.test');
    await user.click(
      within(inspectorContainer()).getByRole('button', { name: 'siteManagerDialog.newFolder' }),
    );
    await user.type(
      screen.getByLabelText('siteManagerDialog.folderNamePlaceholder'),
      'servers{Enter}',
    );
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(props.onSave).toHaveBeenCalledOnce());
    expect(onSaveFolder).not.toHaveBeenCalled();
    expect(props.onSave).toHaveBeenCalledWith(expect.objectContaining({ parentId: 'folder-1' }));
  });

  test('context menu Move to folder reparents bookmark and passes managerScope to onApplyLayout', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager({ entries: searchEntries });

    fireEvent.contextMenu(rowById('site-2'));
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'siteManagerDialog.moveToFolder' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Servers' }));

    expect(props.onApplyLayout).toHaveBeenCalledWith(
      expect.arrayContaining([{ id: 'site-2', parentId: 'folder-1' }]),
      'bookmarks',
    );
  });
});

describe('Site Manager tree: selection, keyboard model, dirty guards and quick actions', () => {
  beforeEach(() => {
    installSiteManagerApiMocks();
  });

  test('single-click selects a row into inspector; double-click connects', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager({ entries: searchEntries });

    await user.click(rowById('site-2'));
    expect(props.onConnect).not.toHaveBeenCalled();
    expect(screen.getByLabelText<HTMLInputElement>('siteManagerDialog.fields.name').value).toBe(
      'Docs Bucket',
    );
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();

    await user.dblClick(rowById('site-2'));
    expect(props.onConnect).toHaveBeenCalledWith(expect.objectContaining({ id: 'site-2' }));

    // Hover inline connect button on a row connects without switching selection or showing a footer.
    vi.mocked(props.onConnect).mockClear();
    const rowConnectBtn = within(rowById('site-2')).getByRole('button', {
      name: 'connectionBar.connectTooltip.connect',
    });
    expect(rowConnectBtn.tabIndex).toBe(-1);
    await user.click(rowConnectBtn);
    expect(props.onConnect).toHaveBeenCalledWith(expect.objectContaining({ id: 'site-2' }));
  });

  test('Enter connects a focused site row and toggles a focused folder row', () => {
    const { props } = renderManager();

    fireEvent.keyDown(rowById('site-1'), { key: 'Enter' });
    expect(props.onConnect).toHaveBeenCalledWith(expect.objectContaining({ id: 'site-1' }));

    const folderRow = rowById('folder-1');
    expect(folderRow.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(folderRow, { key: 'Enter' });
    expect(folderRow.getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(folderRow, { key: 'Enter' });
    expect(folderRow.getAttribute('aria-expanded')).toBe('true');
  });

  test('F2 inline-renames both focused bookmarks and focused folders', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    fireEvent.keyDown(rowById('site-1'), { key: 'F2' });
    const siteRename = screen.getByRole<HTMLInputElement>('textbox', { name: 'filePane.rename' });
    expect(siteRename.value).toBe('Production');
    await user.clear(siteRename);
    await user.type(siteRename, 'Prod F2{Enter}');
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'site-1', name: 'Prod F2', host: 'prod.example.test' }),
    );

    fireEvent.keyDown(rowById('folder-1'), { key: 'F2' });
    const folderRename = screen.getByRole<HTMLInputElement>('textbox', {
      name: 'siteManagerDialog.folderNamePlaceholder',
    });
    expect(folderRename.value).toBe('Servers');
    fireEvent.keyDown(folderRename, { key: 'Escape' });
    expect(props.onSaveFolder).not.toHaveBeenCalled();
  });

  test('asks before Escape or a click outside drops an edited bookmark, with Cancel focused', async () => {
    const user = userEvent.setup({ delay: null });
    const { props, container } = renderManager();
    await user.click(rowById('site-1'));

    const name = screen.getByRole<HTMLInputElement>('textbox', {
      name: 'siteManagerDialog.fields.name',
    });
    await user.type(name, ' 2');

    fireEvent.keyDown(document, { key: 'Escape' });
    const prompt = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    expect(document.activeElement).toBe(
      within(prompt).getByRole('button', { name: 'common.cancel' }),
    );
    // Escape on the prompt dismisses only the prompt; the edit survives.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeNull();
    expect(name.value).toBe('Production 2');

    fireEvent.mouseDown(requireHtml(container.querySelector('.modal-overlay')));
    const prompt2 = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    await user.click(within(prompt2).getByRole('button', { name: 'settings.discardChanges' }));

    expect(props.onSave).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  test('saves an edited bookmark from the unsaved-changes prompt', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();
    await user.click(rowById('site-1'));

    await user.type(screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' }), ' 2');
    await user.click(screen.getByRole('button', { name: 'common.close' }));

    const prompt = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    await user.click(within(prompt).getByRole('button', { name: 'common.save' }));

    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'site-1', name: 'Production 2' }),
    );
    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
  });

  test('a revealed saved password is not an unsaved change, a typed one is', async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(window.api.sites.revealSecret).mockResolvedValue({ ok: true, value: 'revealed' });
    const { props } = renderManager();
    await user.click(rowById('site-1'));

    const input = screen.getByLabelText<HTMLInputElement>('connectionBar.fields.password');
    await user.click(screen.getByRole('button', { name: 'common.showPassword' }));
    await waitFor(() => expect(input.value).toBe('revealed'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeNull();
    expect(props.onClose).toHaveBeenCalledOnce();

    vi.mocked(props.onClose).mockClear();
    await user.click(toolbarButton('add-item'));
    await user.type(screen.getByLabelText('connectionBar.fields.password'), 'typed');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeTruthy();
  });

  test('Escape on the duplicate warning keeps the bookmark form open', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    await user.click(toolbarButton('add-item'));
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
    fireEvent.keyDown(rowById('site-1'), { key: 'Delete' });
    expect(
      screen.getByRole('alertdialog', { name: 'siteManagerDialog.deleteBookmarkTitle' }),
    ).toBeTruthy();
  });

  test('ArrowDown moves focus from a folder header to its own expanded child and Space selects it', () => {
    renderManager();
    const folderRow = rowById('folder-1');
    const siteRow = rowById('site-1');
    fireEvent.keyDown(folderRow, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(siteRow);
    fireEvent.keyDown(siteRow, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(folderRow);
    fireEvent.keyDown(folderRow, { key: ' ' });
    expect(
      within(inspectorContainer()).getByLabelText<HTMLInputElement>(
        'siteManagerDialog.folderInspector.nameLabel',
      ).value,
    ).toBe('Servers');
  });

  test('collapsing a folder restores the roving tab stop from its hidden child', async () => {
    renderManager();
    const folderRow = rowById('folder-1');
    const siteRow = rowById('site-1');
    fireEvent.focus(siteRow);
    expect(siteRow.tabIndex).toBe(0);
    expect(folderRow.tabIndex).toBe(-1);

    fireEvent.click(
      within(folderRow).getByRole('button', { name: 'siteManagerDialog.collapseFolder' }),
    );

    await waitFor(() => expect(folderRow.tabIndex).toBe(0));
    expect(document.querySelector('[data-row-id="site-1"]')).toBeNull();
  });

  test('tree uses roving tabindex so exactly one row is in the Tab order', () => {
    renderManager({ entries: searchEntries });
    const rows = Array.from(document.querySelectorAll<HTMLElement>('[role="treeitem"]'));
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(rows.filter((r) => r.tabIndex === 0)).toHaveLength(1);
    expect(rows.filter((r) => r.tabIndex === -1)).toHaveLength(rows.length - 1);
  });

  test('nests a folder child group inside its parent treeitem', () => {
    renderManager();
    const folder = rowById('folder-1');
    const group = within(folder).getByRole('group');
    expect(within(group).getByRole('treeitem', { name: /^Production\b/ })).not.toBeNull();
    expect(folder.parentElement?.getAttribute('role')).toBe('tree');
  });

  test('duplicating a site saves a copy at once under the next free name', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    await user.click(toolbarButton('duplicate-item'));

    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Production (2)',
        host: 'prod.example.test',
        parentId: 'folder-1',
      }),
    );
    expect(vi.mocked(props.onSave).mock.calls[0]?.[0]).not.toHaveProperty('id');
  });

  test('a failure in the list shows a persistent dismissible alert instead of a transient footer notice', async () => {
    const user = userEvent.setup({ delay: null });
    const { container, props } = renderManager();
    vi.mocked(props.onSave).mockResolvedValueOnce({ ok: false, error: 'disk is full' });

    await user.click(toolbarButton('duplicate-item'));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('disk is full');
    expect(container.querySelector('.site-manager-footer')).toBeNull();
    expect(alert.className).toContain('status-strip-error');
    expect(within(alert).getByRole('button', { name: 'common.copy' })).toBeTruthy();
    expect(document.querySelector('.form-error')).toBeNull();

    await user.click(within(alert).getByRole('button', { name: 'common.close' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  test('local-path delete confirmation focuses Cancel by default and surfaces delete failures as an alert', async () => {
    const user = userEvent.setup({ delay: null });
    const onDelete = vi.fn().mockResolvedValueOnce({ ok: false, error: 'cannot delete' });
    renderManager({ managerKind: 'localPaths', onDelete });

    await user.click(toolbarButton('delete-item'));
    const confirm = screen.getByRole('alertdialog', {
      name: 'siteManagerDialog.deleteLocalPathTitle',
    });
    expect(document.activeElement).toBe(
      within(confirm).getByRole('button', { name: 'common.cancel' }),
    );
    fireEvent.click(
      within(confirm).getByRole('button', { name: 'siteManagerDialog.deleteLocalPathLabel' }),
    );

    expect((await screen.findByRole('alert')).textContent).toContain('cannot delete');
  });

  test('inline row actions duplicate or delete without switching selection and stay out of Tab order', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager({ entries: searchEntries });
    expect(screen.queryByRole('button', { name: 'toolbarOverflowMenu.more' })).toBeNull();

    // Select Production (site-1) in the inspector.
    await user.click(rowById('site-1'));
    expect(screen.getByLabelText<HTMLInputElement>('siteManagerDialog.fields.name').value).toBe(
      'Production',
    );

    const otherRow = rowById('site-2');
    const duplicateBtn = within(otherRow).getByRole('button', {
      name: 'siteManagerDialog.duplicate',
    });
    const deleteBtn = within(otherRow).getByRole('button', { name: 'paneMenu.delete' });
    const folderDeleteBtn = within(folderHeaderById('folder-1')).getByRole('button', {
      name: 'paneMenu.delete',
    });
    expect(duplicateBtn.tabIndex).toBe(-1);
    expect(deleteBtn.tabIndex).toBe(-1);
    expect(folderDeleteBtn.tabIndex).toBe(-1);

    // Clicking Delete on a non-selected bookmark opens confirmation for that row without switching inspector.
    await user.click(deleteBtn);
    expect(
      screen.getByRole('alertdialog', { name: 'siteManagerDialog.deleteBookmarkTitle' }),
    ).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('siteManagerDialog.fields.name').value).toBe(
      'Production',
    );
    expect(props.onConnect).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'common.cancel' }));

    // Clicking Delete on a folder row opens folder confirmation without switching inspector to FolderInspector.
    await user.click(folderDeleteBtn);
    expect(
      screen.getByRole('alertdialog', { name: 'siteManagerDialog.deleteFolderTitle' }),
    ).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('siteManagerDialog.fields.name').value).toBe(
      'Production',
    );
    await user.click(screen.getByRole('button', { name: 'common.cancel' }));

    // Clicking Duplicate on a non-selected row while inspector is dirty asks before dropping edits.
    await user.type(screen.getByLabelText('siteManagerDialog.fields.name'), ' Edited');
    await user.click(duplicateBtn);
    expect(screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeTruthy();
    expect(props.onSave).not.toHaveBeenCalled();
  });

  test('right-click rename on a bookmark edits its name inline', async () => {
    const user = userEvent.setup({ delay: null });
    const { props } = renderManager();

    fireEvent.contextMenu(rowById('site-1'), { clientX: 10, clientY: 10 });
    await user.click(screen.getByRole('menuitem', { name: 'filePane.rename' }));

    const rename = screen.getByRole('textbox', { name: 'filePane.rename' });
    expect((rename as HTMLInputElement).value).toBe('Production');
    await user.clear(rename);
    await user.type(rename, 'Prod Renamed{Enter}');

    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'site-1', name: 'Prod Renamed', host: 'prod.example.test' }),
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

    if (field === 'search') {
      await user.click(toolbarButton('toggle-search'));
      await user.type(screen.getByRole('textbox', { name: label }), 'prod');
    } else if (field === 'new folder') {
      await user.click(toolbarButton('add-folder'));
    } else if (field === 'bookmark rename') {
      fireEvent.contextMenu(rowById('site-1'), { clientX: 10, clientY: 10 });
      await user.click(screen.getByRole('menuitem', { name: 'filePane.rename' }));
    } else if (field === 'folder rename') {
      fireEvent.keyDown(rowById('folder-1'), { key: 'F2' });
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

    const alpha = rowById('site-a');
    fireEvent.keyDown(alpha, { key: 'ArrowDown', altKey: true });

    expect((await screen.findByRole('alert')).textContent).toContain('Layout failed');
    expect(onApplyLayout).toHaveBeenCalledOnce();
    expect(screen.getAllByRole('treeitem').map((row) => row.dataset.rowId)).toEqual([
      'site-a',
      'site-b',
    ]);

    // A subsequent successful reorder clears the previous error banner.
    fireEvent.keyDown(rowById('site-a'), {
      key: 'ArrowDown',
      altKey: true,
    });
    await waitFor(() => expect(onApplyLayout).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('narrow viewport navigates between tree and inspector with back button and dirty guard', async () => {
    const user = userEvent.setup({ delay: null });
    vi.stubGlobal('innerWidth', 520);
    const { container } = renderManager();

    const body = requireHtml(container.querySelector('.bm-body'));
    expect(body.dataset.narrowPane).toBe('tree');

    await user.click(rowById('site-1'));
    expect(body.dataset.narrowPane).toBe('inspector');
    expect(toolbarButton('narrow-back')).toBeTruthy();

    await user.type(screen.getByLabelText('siteManagerDialog.fields.name'), ' modified');
    await user.click(toolbarButton('narrow-back'));
    const prompt = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
    await user.click(within(prompt).getByRole('button', { name: 'settings.discardChanges' }));
    expect(body.dataset.narrowPane).toBe('tree');
  });
});

test('the footer stays quiet at rest and reports an import from More menu', async () => {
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
  expect(container.querySelector('.site-manager-footer')).toBeNull();

  await user.click(toolbarButton('more-actions'));
  await user.click(screen.getByRole('menuitem', { name: 'siteManagerDialog.importBookmarks' }));
  await user.click(screen.getByRole('button', { name: 'importSettingsDialog.confirmLabel' }));
  await waitFor(() => expect(settingsTransfer.applyImport).toHaveBeenCalledOnce());
  await waitFor(() =>
    expect(requireHtml(container.querySelector('.site-manager-footer')).textContent).toBe(
      'Imported: BookmarksImported: Bookmarks',
    ),
  );
});

test('local path inspector shows location path with quiet footer when clean', async () => {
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
  const user = userEvent.setup({ delay: null });
  renderManager({ managerKind: 'localPaths', entries: localOnly });
  expect(
    within(inspectorContainer()).getByText('siteManagerDialog.selectLocalPathHint'),
  ).toBeTruthy();
  await user.click(rowById('local-1'));
  expect(within(inspectorContainer()).getByDisplayValue('C:\\Workspace')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
  expect(document.querySelector('.modal-footer [data-action="close-manager"]')).not.toBeNull();
});

test('editor save failures dock in StatusStripMessage outside the form and dismiss cleanly', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  const onSave = vi.fn().mockResolvedValueOnce({ ok: false, error: 'vault locked' });
  renderManager({ onSave });

  await user.click(toolbarButton('add-item'));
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

test('empty local paths list shows local-path empty copy once and CTA to add a local path', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  renderManager({ managerKind: 'localPaths', entries: [] });

  expect(screen.getByText('siteManager.emptyLocalPaths')).toBeTruthy();
  await user.click(toolbarButton('empty-add-item'));
  expect(screen.getByRole('textbox', { name: 'siteManagerDialog.fields.name' })).toBeTruthy();
});

test('opening selects nothing by default and switching tabs remembers the last selected entry per tab', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  const { props } = renderManager();

  // On open, the tree is shown on the left and nothing is auto-selected on the right.
  expect(within(inspectorContainer()).getByText('siteManagerDialog.selectItemHint')).toBeTruthy();
  expect(rowById('folder-1').getAttribute('aria-selected')).toBe('false');
  expect(rowById('site-1').getAttribute('aria-selected')).toBe('false');

  // Select Production in Bookmarks, then switch to Local Paths -> empty until user selects.
  await user.click(rowById('site-1'));
  await user.click(screen.getByRole('tab', { name: 'siteManagerDialog.scopeLocalPaths' }));
  expect(
    within(inspectorContainer()).getByText('siteManagerDialog.selectLocalPathHint'),
  ).toBeTruthy();

  // Select Workspace in Local Paths, edit and save -> must send id: 'local-1'.
  await user.click(rowById('local-1'));
  const localName = within(inspectorContainer()).getByRole<HTMLInputElement>('textbox', {
    name: 'siteManagerDialog.fields.name',
  });
  expect(localName.value).toBe('Workspace');
  await user.clear(localName);
  await user.type(localName, 'Workspace Updated');
  await user.click(screen.getByRole('button', { name: 'common.save' }));
  expect(props.onSave).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: 'local-1', kind: 'local', name: 'Workspace Updated' }),
  );

  // Switch back to Bookmarks -> restores Production (site-1) and saving updates it in place.
  await user.click(screen.getByRole('tab', { name: 'siteManagerDialog.scopeServers' }));
  const serverName = within(inspectorContainer()).getByRole<HTMLInputElement>('textbox', {
    name: 'siteManagerDialog.fields.name',
  });
  expect(serverName.value).toBe('Production');
  await user.clear(serverName);
  await user.type(serverName, 'Production Renamed');
  await user.click(screen.getByRole('button', { name: 'common.save' }));
  expect(props.onSave).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: 'site-1', name: 'Production Renamed' }),
  );
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

test('Duplicate guards unsaved inspector edits and deleting a parent folder rebases dirty child parentId', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  const { props } = renderManager();
  await user.click(rowById('site-1'));

  // Edit Production -> triggering Duplicate from tree context menu must ask before dropping edits.
  const nameInput = within(inspectorContainer()).getByRole<HTMLInputElement>('textbox', {
    name: 'siteManagerDialog.fields.name',
  });
  await user.type(nameInput, ' Dirty');
  fireEvent.contextMenu(rowById('site-1'));
  await user.click(screen.getByRole('menuitem', { name: 'siteManagerDialog.duplicate' }));
  expect(screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' })).toBeTruthy();
  expect(props.onSave).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'common.cancel' }));

  // While Production (parentId: 'folder-1') is still dirty, delete folder-1 from tree context menu.
  fireEvent.contextMenu(folderHeaderById('folder-1'));
  await user.click(screen.getByRole('menuitem', { name: 'siteManagerDialog.deleteFolderLabel' }));
  await user.click(screen.getByRole('button', { name: 'siteManagerDialog.deleteFolderLabel' }));
  await waitFor(() => expect(props.onDeleteFolder).toHaveBeenCalledWith('folder-1'));

  // Saving the still-dirty child must send parentId: null (promoted to root), not deleted 'folder-1'.
  await user.click(screen.getByRole('button', { name: 'common.save' }));
  expect(props.onSave).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'site-1', name: 'Production Dirty', parentId: null }),
  );
});

test('inline new-folder draft triggers dirty footer immediately and vault lock resets typed secret dirty state', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  renderManager();
  await user.click(rowById('site-1'));

  // Typing an unconfirmed inline folder name marks inspector dirty right away.
  await user.click(
    within(inspectorContainer()).getByRole('button', { name: 'siteManagerDialog.newFolder' }),
  );
  const inlineFolder = within(inspectorContainer()).getByRole('textbox', {
    name: 'siteManagerDialog.folderNamePlaceholder',
  });
  await user.type(inlineFolder, 'Staging');
  expect(screen.getByRole('button', { name: 'common.save' })).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'siteManagerDialog.discard' }));
  expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();

  // Typing a replacement password marks inspector dirty; locking vault clears it and restores clean state.
  await user.click(
    within(inspectorContainer()).getByRole('button', {
      name: 'siteManagerDialog.changeSavedPassword',
    }),
  );
  const passwordInput = within(inspectorContainer()).getByLabelText<HTMLInputElement>(
    'connectionBar.fields.password',
  );
  await user.type(passwordInput, 'new-secret');
  expect(screen.getByRole('button', { name: 'common.save' })).toBeTruthy();
  expect(
    within(inspectorContainer()).getByText('siteManagerDialog.savedSecretReplaceHint'),
  ).toBeTruthy();

  locks.announce('user');
  await waitFor(() => expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull());
  expect(
    within(inspectorContainer()).queryByText('siteManagerDialog.savedSecretReplaceHint'),
  ).toBeNull();
});

test('FolderInspector focuses name input on invalid save and surfaces backend save errors', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  const onSaveFolder = vi.fn().mockResolvedValueOnce({ ok: false, error: 'folder write failed' });
  renderManager({ onSaveFolder });

  await user.click(folderHeaderById('folder-1'));
  const folderName = within(inspectorContainer()).getByLabelText<HTMLInputElement>(
    'siteManagerDialog.folderInspector.nameLabel',
  );
  await user.clear(folderName);
  const saveBtn = screen.getByRole('button', { name: 'common.save' });
  await user.click(saveBtn);
  expect(screen.getByText('siteManagerDialog.validation.nameRequired')).toBeTruthy();
  expect(document.activeElement).toBe(folderName);

  await user.type(folderName, 'Renamed Servers');
  await user.click(screen.getByRole('button', { name: 'common.save' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('folder write failed');
});

test('Ctrl+Click, Shift+Click, and Escape manage multi-selection, bulk move, and safe bulk delete', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  const extraEntries: ManagedSite[] = [
    { id: 'folder-1', kind: 'folder', name: 'Servers', parentId: null },
    { id: 'folder-2', kind: 'folder', name: 'Archive', parentId: null },
    {
      id: 'site-1',
      kind: 'site',
      name: 'Alpha',
      protocol: 'sftp',
      host: 'a.test',
      port: 22,
      parentId: null,
    },
    {
      id: 'site-2',
      kind: 'site',
      name: 'Beta',
      protocol: 'ftp',
      host: 'b.test',
      port: 21,
      parentId: null,
    },
    {
      id: 'site-3',
      kind: 'site',
      name: 'Gamma',
      protocol: 'ftp',
      host: 'c.test',
      port: 21,
      parentId: null,
    },
  ];
  const { props } = renderManager({ entries: extraEntries });

  // Select Alpha first, then Ctrl+Click Gamma selects {Alpha, Gamma}.
  await user.click(rowById('site-1'));
  expect(rowById('site-1').getAttribute('aria-selected')).toBe('true');
  fireEvent.click(rowById('site-3'), { ctrlKey: true });
  expect(rowById('site-1').getAttribute('aria-selected')).toBe('true');
  expect(rowById('site-2').getAttribute('aria-selected')).toBe('false');
  expect(rowById('site-3').getAttribute('aria-selected')).toBe('true');

  // Right inspector shows multi-selection summary & bulk actions; footer shows Close only.
  expect(
    within(inspectorContainer()).getByText('siteManagerDialog.folderInspector.bookmarks'),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();

  // Escape collapses multi-selection without closing the dialog.
  rowById('site-3').focus();
  fireEvent.keyDown(rowById('site-3'), { key: 'Escape' });
  expect(props.onClose).not.toHaveBeenCalled();
  expect(rowById('site-3').getAttribute('aria-selected')).toBe('true');
  expect(rowById('site-1').getAttribute('aria-selected')).toBe('false');

  // Shift+Click from Alpha to Gamma selects contiguous range [Alpha, Beta, Gamma].
  fireEvent.click(rowById('site-1'));
  fireEvent.click(rowById('site-3'), { shiftKey: true });
  expect(rowById('site-1').getAttribute('aria-selected')).toBe('true');
  expect(rowById('site-2').getAttribute('aria-selected')).toBe('true');
  expect(rowById('site-3').getAttribute('aria-selected')).toBe('true');

  // Bulk Move to folder from inspector moves all three in one atomic layout commit.
  await user.click(toolbarButton('move-selected')!);
  await user.click(screen.getByRole('menuitem', { name: 'Archive' }));
  await waitFor(() => expect(props.onApplyLayout).toHaveBeenCalledTimes(1));
  expect(props.onApplyLayout).toHaveBeenCalledWith(
    expect.arrayContaining([
      { id: 'site-1', parentId: 'folder-2' },
      { id: 'site-2', parentId: 'folder-2' },
      { id: 'site-3', parentId: 'folder-2' },
    ]),
    'bookmarks',
  );

  // Bulk Delete focuses Cancel by default and deletes every selected item on confirm.
  await user.click(toolbarButton('delete-selected'));
  const confirmDlg = screen.getByRole('alertdialog', { name: 'paneMenu.delete' });
  expect(document.activeElement).toBe(
    within(confirmDlg).getByRole('button', { name: 'common.cancel' }),
  );
  await user.click(within(confirmDlg).getByRole('button', { name: 'paneMenu.delete' }));
  await waitFor(() => expect(props.onDelete).toHaveBeenCalledTimes(3));
});

test('clicking empty list space deselects, respects unsaved changes, and lets toolbar create at root', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  renderManager();

  // Select folder first so toolbar New Folder would otherwise target it.
  await user.click(folderHeaderById('folder-1'));
  expect(rowById('folder-1').getAttribute('aria-selected')).toBe('true');
  // Untouched FolderInspector shows Close in modal footer and single-line summary.
  expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
  expect(
    within(inspectorContainer()).getByText('siteManagerDialog.folderInspector.bookmarks'),
  ).toBeTruthy();
  expect(
    within(inspectorContainer()).queryByText('siteManagerDialog.folderInspector.deleteNote'),
  ).toBeNull();

  // Clicking empty area in .site-manage-list clears selection and shows selectItemHint (not emptyList).
  const listEl = document.querySelector<HTMLElement>('.site-manage-list')!;
  await user.click(listEl);
  expect(rowById('folder-1').getAttribute('aria-selected')).toBe('false');
  expect(within(inspectorContainer()).getByText('siteManagerDialog.selectItemHint')).toBeTruthy();
  expect(within(inspectorContainer()).queryByText('siteManager.emptyList')).toBeNull();
  expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();

  // With nothing selected, toolbar New Bookmark opens draft at root with a draft heading.
  await user.click(toolbarButton('add-item'));
  expect(within(inspectorContainer()).getByText('siteManagerDialog.titleNew')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'common.save' })).toBeTruthy();

  // Dirty edit + click empty space prompts UnsavedChangesDialog instead of dropping edits.
  const nameInput = within(inspectorContainer()).getByLabelText<HTMLInputElement>(
    'siteManagerDialog.fields.name',
  );
  await user.type(nameInput, 'Draft Server');
  await user.click(listEl);
  const unsaved = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
  await user.click(within(unsaved).getByRole('button', { name: 'settings.discardChanges' }));
  expect(within(inspectorContainer()).getByText('siteManagerDialog.selectItemHint')).toBeTruthy();
});

test('zero-match search hides unrelated bookmark editor', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  const keyEntries: ManagedSite[] = [
    {
      id: 'site-key',
      kind: 'site',
      name: 'KeyHost',
      protocol: 'sftp',
      host: 'key.test',
      port: 22,
      user: 'dev',
      useKeyAuth: true,
      keyPath: 'C:\\Users\\dev\\.ssh\\id_ed25519',
      parentId: null,
    },
  ];
  renderManager({ entries: keyEntries });
  await user.click(rowById('site-key'));

  expect(within(inspectorContainer()).getByLabelText('siteManagerDialog.fields.name')).toBeTruthy();

  // Searching with no matches hides the unrelated bookmark editor.
  await user.click(toolbarButton('toggle-search'));
  const searchInput = screen.getByRole('textbox', { name: 'siteManagerDialog.searchPlaceholder' });
  await user.type(searchInput, 'no-such-bookmark');
  expect(screen.getByText('siteManagerDialog.noSearchResults')).toBeTruthy();
  expect(within(inspectorContainer()).queryByLabelText('siteManagerDialog.fields.name')).toBeNull();
});

test('inline rename of a dirty selected bookmark prompts before discarding or saving edits and duplicate ignores double-clicks while saving', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  let resolveDuplicate: ((_value: { ok: true; id: string }) => void) | null = null;
  const onSave = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, id: 'site-1' })
    .mockImplementationOnce(
      () =>
        new Promise<{ ok: true; id: string }>((resolve) => {
          resolveDuplicate = resolve;
        }),
    );
  renderManager({ onSave });
  await user.click(rowById('site-1'));

  // Dirty edit in inspector + F2 on the same selected row prompts UnsavedChangesDialog;
  // choosing Save commits the new name and opens the inline rename input with that new name.
  const nameInput = within(inspectorContainer()).getByLabelText<HTMLInputElement>(
    'siteManagerDialog.fields.name',
  );
  await user.type(nameInput, ' Renamed');
  const selectedRow = rowById('site-1');
  selectedRow.focus();
  fireEvent.keyDown(selectedRow, { key: 'F2' });
  const unsaved = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
  await user.click(within(unsaved).getByRole('button', { name: 'common.save' }));

  const renameInput = await within(selectedRow).findByRole<HTMLInputElement>('textbox', {
    name: 'filePane.rename',
  });
  expect(renameInput.value).toBe('Production Renamed');
  fireEvent.keyDown(renameInput, { key: 'Escape' });

  // Double-clicking Duplicate while the first duplicate save is in flight only saves once.
  const dupBtn = within(selectedRow).getByRole('button', { name: 'siteManagerDialog.duplicate' });
  await user.click(dupBtn);
  await user.click(dupBtn);
  expect(onSave).toHaveBeenCalledTimes(2);

  await act(async () => {
    resolveDuplicate?.({ ok: true, id: 'site-dup' });
  });
});

test('reparenting a selected folder externally syncs FolderInspector without marking it dirty', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  const initialEntries: ManagedSite[] = [
    { id: 'folder-1', kind: 'folder', name: 'Parent', parentId: null },
    { id: 'folder-2', kind: 'folder', name: 'Child', parentId: 'folder-1' },
  ];
  const { rerender, props } = renderManager({ entries: initialEntries });

  await user.click(within(rowById('folder-2')).getByText('Child'));
  expect(
    within(inspectorContainer()).getByRole('button', {
      name: 'siteManagerDialog.folderInspector.parentLabel',
    }).textContent,
  ).toContain('Parent');
  expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();

  // Simulate DnD reparenting folder-2 to root: inspector must sync cleanly with no dirty prompt.
  const movedEntries: ManagedSite[] = [
    { id: 'folder-1', kind: 'folder', name: 'Parent', parentId: null },
    { id: 'folder-2', kind: 'folder', name: 'Child', parentId: null },
  ];
  rerender(<SiteManagerDialog {...props} entries={movedEntries} />);

  expect(
    within(inspectorContainer()).getByRole('button', {
      name: 'siteManagerDialog.folderInspector.parentLabel',
    }).textContent,
  ).toContain('siteManagerDialog.noFolder');
  expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
});

test('appearance icon/color picker and more menu render in document.body portals and restore focus on Escape', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  renderManager();
  await user.click(rowById('site-1'));

  const iconTrigger = within(inspectorContainer()).getByRole('button', {
    name: 'siteManagerDialog.fields.icon',
  });
  await user.click(iconTrigger);
  const iconDropdown = document.querySelector<HTMLElement>('.site-icon-dropdown');
  expect(iconDropdown).not.toBeNull();
  expect(iconDropdown!.parentElement).toBe(document.body);
  expect(iconDropdown!.hasAttribute('inert')).toBe(false);

  fireEvent.keyDown(document, { key: 'Escape' });
  expect(document.querySelector('.site-icon-dropdown')).toBeNull();
  expect(document.activeElement).toBe(iconTrigger);

  // Clicking outside closes the portaled color picker.
  const colorTrigger = within(inspectorContainer()).getByRole('button', {
    name: 'siteManagerDialog.fields.color',
  });
  await user.click(colorTrigger);
  const colorDropdown = document.querySelector<HTMLElement>('.site-color-dropdown');
  expect(colorDropdown?.parentElement).toBe(document.body);
  fireEvent.mouseDown(inspectorContainer());
  expect(document.querySelector('.site-color-dropdown')).toBeNull();

  // More actions menu is also portaled to document.body.
  await user.click(toolbarButton('more-actions'));
  const moreDropdown = document.querySelector<HTMLElement>('.bm-more-dropdown');
  expect(moreDropdown?.parentElement).toBe(document.body);
});

test('Enter submits SiteEditor (compact and master-detail) and FolderInspector, while inline new-folder Enter only confirms folder', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });

  // 1) Compact save dialog: Enter in name input submits and closes.
  const compactSave = vi.fn(async () => ({ ok: true }));
  const compactClose = vi.fn();
  const compact = renderManager({
    initialForm: createPaneSiteForm({
      kind: 'remote',
      path: '/',
      form: { ...createSiteForm(), protocol: 'sftp', host: 'compact.example.test', port: '22' },
    }),
    onSave: compactSave,
    onClose: compactClose,
  });
  const compactName = screen.getByLabelText<HTMLInputElement>('siteManagerDialog.fields.name');
  await user.type(compactName, '{Enter}');
  expect(compactSave).toHaveBeenCalledOnce();
  expect(compactClose).toHaveBeenCalledOnce();
  compact.unmount();

  // 2) Master-detail SiteEditor: inline folder Enter confirms folder only, form Enter saves.
  const onSave = vi.fn(async () => ({ ok: true }));
  const onSaveFolder = vi.fn(async () => ({ ok: true, id: 'folder-new' }));
  renderManager({ onSave, onSaveFolder });
  await user.click(rowById('site-1'));
  await user.click(
    within(inspectorContainer()).getByRole('button', { name: 'siteManagerDialog.newFolder' }),
  );
  const inlineFolder = within(inspectorContainer()).getByRole<HTMLInputElement>('textbox', {
    name: 'siteManagerDialog.folderNamePlaceholder',
  });
  await user.type(inlineFolder, 'Deferred{Enter}');
  expect(onSave).not.toHaveBeenCalled();
  expect(
    within(inspectorContainer()).getByRole('button', { name: 'siteManagerDialog.fields.folder' })
      .textContent,
  ).toContain('Deferred');

  const nameInput = within(inspectorContainer()).getByLabelText<HTMLInputElement>(
    'siteManagerDialog.fields.name',
  );
  await user.type(nameInput, ' v2{Enter}');
  await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
  expect(onSave).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'site-1', name: 'Production v2', parentId: 'folder-new' }),
  );

  // 3) FolderInspector: Enter submits folder rename.
  await user.click(folderHeaderById('folder-1'));
  const folderName = within(inspectorContainer()).getByLabelText<HTMLInputElement>(
    'siteManagerDialog.folderInspector.nameLabel',
  );
  await user.type(folderName, ' EU{Enter}');
  await waitFor(() =>
    expect(onSaveFolder).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'folder-1', name: 'Servers EU' }),
    ),
  );
});

test('compact save dialog Cancel prompts UnsavedChangesDialog when dirty, matching Esc/X', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  const { props } = renderManager({
    initialForm: createPaneSiteForm({
      kind: 'remote',
      path: '/',
      form: { ...createSiteForm(), protocol: 'sftp', host: 'dirty.example.test', port: '22' },
    }),
  });
  await user.type(
    screen.getByLabelText<HTMLInputElement>('siteManagerDialog.fields.name'),
    ' Edited',
  );
  await user.click(screen.getByRole('button', { name: 'common.cancel' }));
  expect(props.onClose).not.toHaveBeenCalled();
  const unsaved = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
  await user.click(within(unsaved).getByRole('button', { name: 'settings.discardChanges' }));
  expect(props.onClose).toHaveBeenCalledOnce();
});

test('vaultLocked retry preserves hasPassword: true after input clear and ignores stale context switches', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  const retries: Array<() => void> = [];
  const noPassSite: ManagedSite = {
    id: 'site-nopass',
    kind: 'site',
    name: 'NoPass',
    protocol: 'sftp',
    host: 'nopass.example.test',
    port: 22,
    user: 'ops',
    hasPassword: false,
    parentId: null,
  };
  const otherSite: ManagedSite = {
    id: 'site-other',
    kind: 'site',
    name: 'Other',
    protocol: 'sftp',
    host: 'other.example.test',
    port: 22,
    user: 'ops',
    hasPassword: false,
    parentId: null,
  };
  const onSave = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, errorCode: 'vaultLocked' })
    .mockResolvedValueOnce({ ok: true, id: 'site-nopass' })
    .mockResolvedValueOnce({ ok: false, errorCode: 'vaultLocked' })
    .mockResolvedValueOnce({ ok: true, id: 'site-nopass' });

  renderManager({
    entries: [noPassSite, otherSite],
    onSave,
    onVaultUnlockRequired: (retry) => retries.push(retry),
  });
  await user.click(rowById('site-nopass'));

  // 1) Vault locks while saving a newly typed password -> retry still marks hasPassword: true.
  const passwordInput = within(inspectorContainer()).getByLabelText<HTMLInputElement>(
    'connectionBar.fields.password',
  );
  await user.type(passwordInput, 'top-secret');
  await user.click(screen.getByRole('button', { name: 'common.save' }));
  expect(retries).toHaveLength(1);

  // Vault lock clears the DOM input before unlock finishes.
  act(() => locks.announce('idle'));
  expect(passwordInput.value).toBe('');

  await act(async () => {
    retries[0]!();
  });
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
  expect(onSave).toHaveBeenNthCalledWith(2, expect.objectContaining({ password: 'top-secret' }));
  expect(
    within(inspectorContainer()).getByRole('button', {
      name: 'siteManagerDialog.changeSavedPassword',
    }),
  ).toBeTruthy();

  // 2) Stale retry after switching away does not clobber the newly selected item.
  const nameInput = within(inspectorContainer()).getByLabelText<HTMLInputElement>(
    'siteManagerDialog.fields.name',
  );
  await user.type(nameInput, ' Dirty');
  await user.click(rowById('site-other'));
  const unsaved = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
  await user.click(within(unsaved).getByRole('button', { name: 'common.save' }));
  expect(retries).toHaveLength(2);

  // While unlock is pending, user clicks site-other again and discards changes.
  await user.click(rowById('site-other'));
  const unsaved2 = screen.getByRole('dialog', { name: 'settings.unsavedChangesTitle' });
  await user.click(within(unsaved2).getByRole('button', { name: 'settings.discardChanges' }));
  expect(
    within(inspectorContainer()).getByLabelText<HTMLInputElement>('siteManagerDialog.fields.name')
      .value,
  ).toBe('Other');

  // Retrying the old save must bail out without saving discarded edits or overwriting Other's form.
  await act(async () => {
    retries[1]!();
  });
  expect(onSave).toHaveBeenCalledTimes(3);
  expect(
    within(inspectorContainer()).getByLabelText<HTMLInputElement>('siteManagerDialog.fields.name')
      .value,
  ).toBe('Other');
});

test('inline folder creation keeps focus on duplicate name error and Escape restores focus to tree or toolbar', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  const { props } = renderManager();

  const addFolderBtn = toolbarButton('add-folder');
  await user.click(addFolderBtn);
  const input = screen.getByRole<HTMLInputElement>('textbox', {
    name: 'siteManagerDialog.folderNamePlaceholder',
  });
  await user.type(input, 'Servers{Enter}');
  expect(props.onSaveFolder).not.toHaveBeenCalled();
  expect(screen.getByText('siteManagerDialog.validation.duplicateFolderName')).toBeTruthy();
  expect(document.activeElement).toBe(input);

  // Escape cancels, clears the duplicate error, and restores focus to the Add Folder toolbar button.
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(
    screen.queryByRole('textbox', { name: 'siteManagerDialog.folderNamePlaceholder' }),
  ).toBeNull();
  expect(screen.queryByText('siteManagerDialog.validation.duplicateFolderName')).toBeNull();
  expect(document.activeElement).toBe(addFolderBtn);

  // F2 rename on folder-1 + Escape restores focus to folder-1 row.
  const folderRow = rowById('folder-1');
  folderRow.focus();
  fireEvent.keyDown(folderRow, { key: 'F2' });
  const renameInput = screen.getByRole<HTMLInputElement>('textbox', {
    name: 'siteManagerDialog.folderNamePlaceholder',
  });
  fireEvent.keyDown(renameInput, { key: 'Escape' });
  expect(document.activeElement).toBe(folderRow);
});

test('new bookmark omits maxConnectionsChanged hint and folder delete promotes colliding child folder with (2)', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });

  // 1) New bookmark: enabling connection limit does not show maxConnectionsChanged note.
  const collisionEntries: ManagedSite[] = [
    { id: 'f-parent', kind: 'folder', name: 'Parent', parentId: null },
    { id: 'f-root-same', kind: 'folder', name: 'Logs', parentId: null },
    { id: 'f-child-same', kind: 'folder', name: 'Logs', parentId: 'f-parent' },
  ];
  renderManager({ entries: collisionEntries });
  await user.click(toolbarButton('add-item'));
  await user.click(
    within(inspectorContainer()).getByRole('button', {
      name: 'siteManagerDialog.fields.maxConnections',
    }),
  );
  await user.click(
    screen.getByRole('option', { name: 'siteManagerDialog.connectionLimit.limited' }),
  );
  expect(screen.queryByText('siteManagerDialog.maxConnectionsChanged')).toBeNull();

  // Discard draft and delete Parent folder: child "Logs" promotes to root as "Logs (2)".
  await user.click(screen.getByRole('button', { name: 'common.cancel' }));
  await user.click(
    within(folderHeaderById('f-parent')).getByRole('button', { name: 'paneMenu.delete' }),
  );
  const confirm = screen.getByRole('alertdialog');
  await user.click(
    within(confirm).getByRole('button', { name: 'siteManagerDialog.deleteFolderLabel' }),
  );
  await waitFor(() => expect(within(treeContainer()).getByText('Logs (2)')).toBeTruthy());
});

test('renaming an existing bookmark that already shares a destination with another does not prompt Duplicate Bookmark', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  const sharedDestEntries: ManagedSite[] = [
    {
      id: 'dav-1',
      kind: 'site',
      name: 'WebDAV (TLS 1.2)',
      protocol: 'webdav',
      webdavUrl: 'https://127.0.0.1:6444',
      user: 'user',
      parentId: null,
    },
    {
      id: 'dav-2',
      kind: 'site',
      name: 'WebDAV (TLS 1.3)',
      protocol: 'webdav',
      webdavUrl: 'https://127.0.0.1:6444',
      user: 'user',
      parentId: null,
    },
  ];
  const { props } = renderManager({ entries: sharedDestEntries });
  await user.click(rowById('dav-1'));
  const nameInput = within(inspectorContainer()).getByLabelText<HTMLInputElement>(
    'siteManagerDialog.fields.name',
  );
  await user.type(nameInput, '){Enter}');
  expect(screen.queryByRole('alertdialog')).toBeNull();
  await waitFor(() =>
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'dav-1', name: 'WebDAV (TLS 1.2))' }),
    ),
  );
});

test('SelectMenu labels associate with triggers, attached key/CA files display with clear buttons, and bulk delete uses btn-danger-reveal', async () => {
  installSiteManagerApiMocks();
  const user = userEvent.setup({ delay: null });
  const entries: ManagedSite[] = [
    { id: 'f1', kind: 'folder', name: 'Work', parentId: null },
    {
      id: 's-ftp',
      kind: 'site',
      name: 'FTP Server',
      protocol: 'ftp',
      host: 'ftp.example.com',
      port: 21,
      parentId: null,
    },
    {
      id: 's-ftps',
      kind: 'site',
      name: 'FTPS Server',
      protocol: 'ftps',
      host: 'ftps.example.com',
      port: 21,
      caCertPath: 'C:\\certs\\company-ca.pem',
      parentId: null,
    },
    {
      id: 's-sftp',
      kind: 'site',
      name: 'SFTP Key',
      protocol: 'sftp',
      host: 'sftp.example.com',
      port: 22,
      useKeyAuth: true,
      keyPath: '/home/dev/.ssh/id_ed25519',
      parentId: null,
    },
  ];
  renderManager({ entries });

  // FolderInspector Parent folder label associates with SelectMenu trigger and exposes Delete.
  await user.click(folderHeaderById('f1'));
  const parentTrigger = within(inspectorContainer()).getByLabelText(
    'siteManagerDialog.folderInspector.parentLabel',
  );
  expect(parentTrigger.tagName).toBe('BUTTON');
  const folderDeleteBtn = within(inspectorContainer()).getByRole('button', {
    name: 'paneMenu.delete',
  });
  expect(folderDeleteBtn.classList.contains('btn-danger-reveal')).toBe(true);
  await user.click(folderDeleteBtn);
  const folderConfirm = screen.getByRole('alertdialog');
  await user.click(within(folderConfirm).getByRole('button', { name: 'common.cancel' }));

  // SiteEditor FTP labels associate with Folder, Protocol, Encoding, and Connections triggers.
  await user.click(rowById('s-ftp'));
  const folderSelectTrigger = within(inspectorContainer()).getByLabelText(
    'siteManagerDialog.fields.folder',
  );
  expect(folderSelectTrigger.tagName).toBe('BUTTON');
  // Clicking the associated <label> opens the SelectMenu and clicking it again closes it cleanly.
  const folderLabel = within(inspectorContainer()).getByText('siteManagerDialog.fields.folder');
  await user.click(folderLabel);
  expect(folderSelectTrigger.getAttribute('aria-expanded')).toBe('true');
  await user.click(folderLabel);
  expect(folderSelectTrigger.getAttribute('aria-expanded')).toBe('false');
  expect(
    within(inspectorContainer()).getByLabelText('siteManagerDialog.fields.protocol').tagName,
  ).toBe('BUTTON');
  expect(
    within(inspectorContainer()).getByLabelText('siteManagerDialog.fields.encoding').tagName,
  ).toBe('BUTTON');
  expect(
    within(inspectorContainer()).getByLabelText('siteManagerDialog.fields.maxConnections').tagName,
  ).toBe('BUTTON');

  // FTPS displays attached CA certificate basename with full path tooltip, clears it, and restores focus.
  await user.click(rowById('s-ftps'));
  const caFile = within(inspectorContainer()).getByText('company-ca.pem');
  expect(caFile.getAttribute('data-tooltip')).toBe('C:\\certs\\company-ca.pem');
  const caChooseBtn = within(inspectorContainer()).getByRole('button', {
    name: 'siteManagerDialog.fields.caCertFile',
  });
  await user.click(
    within(inspectorContainer()).getByRole('button', {
      name: 'siteManagerDialog.removeCaCertFile',
    }),
  );
  expect(within(inspectorContainer()).queryByText('company-ca.pem')).toBeNull();
  expect(document.activeElement).toBe(caChooseBtn);
  await user.click(screen.getByRole('button', { name: 'siteManagerDialog.discard' }));

  // SFTP displays attached key basename with full path tooltip, clears it, and restores focus.
  await user.click(rowById('s-sftp'));
  const keyFile = within(inspectorContainer()).getByText('id_ed25519');
  expect(keyFile.getAttribute('data-tooltip')).toBe('/home/dev/.ssh/id_ed25519');
  const keyChooseBtn = within(inspectorContainer()).getByRole('button', {
    name: 'siteManagerDialog.fields.keyFile',
  });
  await user.click(
    within(inspectorContainer()).getByRole('button', { name: 'siteManagerDialog.removeKeyFile' }),
  );
  expect(within(inspectorContainer()).queryByText('id_ed25519')).toBeNull();
  expect(document.activeElement).toBe(keyChooseBtn);
  await user.click(screen.getByRole('button', { name: 'siteManagerDialog.discard' }));

  // Multi-select Delete button uses system .btn-danger-reveal.
  fireEvent.click(rowById('s-ftps'), { ctrlKey: true });
  const deleteBtn = within(inspectorContainer()).getByRole('button', { name: 'paneMenu.delete' });
  expect(deleteBtn.classList.contains('btn-danger-reveal')).toBe(true);
  expect(deleteBtn.classList.contains('bm-btn-danger')).toBe(false);
});
