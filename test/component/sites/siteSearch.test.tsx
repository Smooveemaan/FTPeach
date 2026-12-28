import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, test, vi } from 'vitest';
import { SiteManagerDialog } from '../../../src/features/sites/ui.ts';
import { SITE_ICONS, SITE_ICON_LABEL_KEYS } from '../../../src/features/sites/siteMeta.ts';
import type { ManagedSite } from '../../../src/shared/siteContracts.ts';
import { tauriApi } from '../../../src/platform/tauriApi.ts';
import { vaultLockEvents } from '../helpers/vaultLocks.ts';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

beforeEach(() => {
  localStorage.clear();
  const locks = vaultLockEvents();
  window.api = {
    ...tauriApi,
    vault: {
      ...tauriApi.vault,
      onLocked: locks.onLocked,
      onUnlocked: locks.onUnlocked,
      lock: vi.fn(async () => ({ ok: true })),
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
});

function baseProps(entries: ManagedSite[]) {
  return {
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
  };
}

test('in-tree search preserves folder hierarchy, shows matchDetail only outside name, and supports keyboard shortcuts', async () => {
  const user = userEvent.setup({ delay: null });
  const entries: ManagedSite[] = [
    { id: 'f-clients', kind: 'folder', name: 'Clients', parentId: null },
    { id: 'f-eu', kind: 'folder', name: 'Europe', parentId: 'f-clients' },
    {
      id: 's1',
      kind: 'site',
      name: 'Main App',
      protocol: 'sftp',
      host: 'eu-prod.example.test',
      port: 22,
      user: 'deploy',
      parentId: 'f-eu',
    },
    {
      id: 's2',
      kind: 'site',
      name: 'Docs Bucket',
      protocol: 'webdav',
      webdavUrl: 'https://docs.example.test/dav',
      user: 'reader',
      parentId: null,
    },
  ];
  const props = baseProps(entries);
  const { container } = render(<SiteManagerDialog {...props} />);
  const tree = () => within(container.querySelector<HTMLElement>('.site-manage-content')!);
  const toggle = screen.getByRole('button', { name: 'siteManagerDialog.searchPlaceholder' });
  const toolbar = container.querySelector<HTMLElement>('.site-manage-toolbar')!;
  expect(toolbar.classList.contains('search-open')).toBe(false);
  await user.click(toggle);
  expect(toolbar.classList.contains('search-open')).toBe(true);
  const search = screen.getByRole<HTMLInputElement>('textbox', {
    name: 'siteManagerDialog.searchPlaceholder',
  });
  expect(document.activeElement).toBe(search);

  // Matching host outside the name keeps Clients -> Europe visible and shows matchDetail.
  await user.type(search, 'eu-prod');
  expect(tree().getByText('Clients')).toBeTruthy();
  expect(tree().getByText('Europe')).toBeTruthy();
  expect(tree().getByText('Main App')).toBeTruthy();
  expect(tree().getByText('SFTP · deploy@eu-prod.example.test:22')).toBeTruthy();
  expect(tree().queryByText('Docs Bucket')).toBeNull();

  // Matching directly by name keeps the row single-line (no secondary matchDetail line).
  await user.clear(search);
  await user.type(search, 'Main App');
  expect(tree().getByText('Main App')).toBeTruthy();
  expect(tree().queryByText('SFTP · deploy@eu-prod.example.test:22')).toBeNull();

  // Keyboard navigation inside filtered tree: ArrowDown / Home / End / Enter / F2 / Delete.
  const rows = container.querySelectorAll<HTMLElement>('[role="treeitem"][data-row-id]');
  expect(Array.from(rows).map((r) => r.dataset.rowId)).toEqual(['f-clients', 'f-eu', 's1']);
  rows[0]!.focus();
  fireEvent.keyDown(rows[0]!, { key: 'End' });
  expect(document.activeElement).toBe(rows[2]);
  fireEvent.keyDown(rows[2]!, { key: 'Enter' });
  expect(props.onConnect).toHaveBeenCalledWith(expect.objectContaining({ id: 's1' }));

  fireEvent.keyDown(rows[2]!, { key: 'Delete' });
  expect(
    screen.getByRole('alertdialog', { name: 'siteManagerDialog.deleteBookmarkTitle' }),
  ).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });

  // Escape in search input clears query and collapses search without closing the dialog.
  fireEvent.keyDown(search, { key: 'Escape' });
  expect(search.value).toBe('');
  expect(toolbar.classList.contains('search-open')).toBe(false);
  expect(props.onClose).not.toHaveBeenCalled();
  expect(tree().getByText('Docs Bucket')).toBeTruthy();
});

test('in-tree search matches multi-level paths, supports F2 folder rename, and avoids mutating collapsed state on ArrowLeft', async () => {
  const user = userEvent.setup({ delay: null });
  const entries: ManagedSite[] = [
    { id: 'f-clients', kind: 'folder', name: 'Clients', parentId: null },
    { id: 'f-eu', kind: 'folder', name: 'Europe', parentId: 'f-clients' },
    {
      id: 's1',
      kind: 'site',
      name: 'Main App',
      protocol: 'sftp',
      host: 'eu-prod.example.test',
      port: 22,
      user: 'deploy',
      parentId: 'f-eu',
    },
  ];
  const props = baseProps(entries);
  const { container } = render(<SiteManagerDialog {...props} />);
  await user.click(screen.getByRole('button', { name: 'siteManagerDialog.searchPlaceholder' }));
  const search = screen.getByRole<HTMLInputElement>('textbox', {
    name: 'siteManagerDialog.searchPlaceholder',
  });

  // Multi-level folder path query matches nested branch.
  await user.type(search, 'clients / europe');
  const rows = container.querySelectorAll<HTMLElement>('[role="treeitem"][data-row-id]');
  expect(Array.from(rows).map((r) => r.dataset.rowId)).toEqual(['f-clients', 'f-eu', 's1']);

  // ArrowLeft on nested folder navigates to parent without mutating persisted collapse state.
  rows[1]!.focus();
  fireEvent.keyDown(rows[1]!, { key: 'ArrowLeft' });
  expect(document.activeElement).toBe(rows[0]);
  expect(localStorage.getItem('collapsedBookmarkFolders')).toBeNull();

  // F2 on focused folder in search results opens inline rename and saves on Enter.
  fireEvent.keyDown(rows[1]!, { key: 'F2' });
  const renameInput = screen.getByRole<HTMLInputElement>('textbox', { name: 'filePane.rename' });
  await user.clear(renameInput);
  await user.type(renameInput, 'EMEA{Enter}');
  expect(props.onSaveFolder).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'f-eu', name: 'EMEA' }),
  );
});

test('in-tree search shows local-path empty copy when no local path matches', async () => {
  const user = userEvent.setup({ delay: null });
  const entries: ManagedSite[] = [
    { id: 'lp-1', kind: 'local', name: 'Workspace', localPath: 'C:\\Work', parentId: null },
  ];
  render(<SiteManagerDialog {...baseProps(entries)} managerKind="localPaths" />);
  await user.click(screen.getByRole('button', { name: 'siteManagerDialog.searchPlaceholder' }));
  const search = screen.getByRole('textbox', { name: 'siteManagerDialog.searchPlaceholder' });
  await user.type(search, 'absent-path');
  expect(screen.getByText('siteManagerDialog.noLocalPathSearchResults')).toBeTruthy();
});

test('every site icon maps to a unique aria-label translation key', () => {
  const keys = SITE_ICONS.map(
    (icon) => SITE_ICON_LABEL_KEYS[icon] ?? `siteManagerDialog.icons.${icon}`,
  );
  expect(new Set(keys).size).toBe(SITE_ICONS.length);
});

test('in-tree search hides filtered-out selection, updates toggle label, omits aria-expanded on flat search folders, and disables expand/collapse all', async () => {
  const user = userEvent.setup({ delay: null });
  const entries: ManagedSite[] = [
    { id: 'f-clients', kind: 'folder', name: 'Clients', parentId: null },
    {
      id: 's1',
      kind: 'site',
      name: 'Main App',
      protocol: 'sftp',
      host: 'eu-prod.example.test',
      port: 22,
      user: 'deploy',
      parentId: 'f-clients',
    },
    {
      id: 's2',
      kind: 'site',
      name: 'Docs Bucket',
      protocol: 'webdav',
      webdavUrl: 'https://docs.example.test/dav',
      user: 'reader',
      parentId: null,
    },
  ];
  const { container } = render(<SiteManagerDialog {...baseProps(entries)} />);
  const inspector = () => within(container.querySelector<HTMLElement>('.bm-inspector')!);

  // Select s1 explicitly before filtering.
  await user.click(container.querySelector<HTMLElement>('[role="treeitem"][data-row-id="s1"]')!);
  expect(inspector().getByLabelText<HTMLInputElement>('siteManagerDialog.fields.name').value).toBe(
    'Main App',
  );

  // Opening search updates the toggle button's accessible label to closeSearch.
  const toggle = container.querySelector<HTMLButtonElement>('button[data-action="toggle-search"]')!;
  expect(toggle.getAttribute('aria-label')).toBe('siteManagerDialog.searchPlaceholder');
  await user.click(toggle);
  expect(toggle.getAttribute('aria-label')).toBe('siteManagerDialog.closeSearch');
  expect(toggle.getAttribute('data-tooltip')).toBe('siteManagerDialog.closeSearch');

  // Filtering to Docs Bucket hides s1 in the tree and replaces the inspector with the neutral hint.
  const search = screen.getByRole<HTMLInputElement>('textbox', {
    name: 'siteManagerDialog.searchPlaceholder',
  });
  await user.type(search, 'Docs Bucket');
  expect(inspector().queryByLabelText('siteManagerDialog.fields.name')).toBeNull();
  expect(inspector().getByText('siteManagerDialog.selectItemHint')).toBeTruthy();

  // Filtering to Main App shows Clients folder without contradictory aria-expanded.
  await user.clear(search);
  await user.type(search, 'Main App');
  const folderRow = container.querySelector<HTMLElement>(
    '[role="treeitem"][data-row-id="f-clients"]',
  )!;
  expect(folderRow.hasAttribute('aria-expanded')).toBe(false);

  // Expand all / Collapse all are disabled while searchQuery is active.
  const moreBtn = container.querySelector<HTMLButtonElement>('button[data-action="more-actions"]')!;
  await user.click(moreBtn);
  const expandAll = screen.getByRole<HTMLButtonElement>('menuitem', {
    name: 'siteManagerDialog.expandAllFolders',
  });
  const collapseAll = screen.getByRole<HTMLButtonElement>('menuitem', {
    name: 'siteManagerDialog.collapseAllFolders',
  });
  expect(expandAll.disabled).toBe(true);
  expect(collapseAll.disabled).toBe(true);
  fireEvent.keyDown(document, { key: 'Escape' });

  // Clicking the search toggle closes search and restores its label.
  await user.click(toggle);
  expect(toggle.getAttribute('aria-label')).toBe('siteManagerDialog.searchPlaceholder');
});
