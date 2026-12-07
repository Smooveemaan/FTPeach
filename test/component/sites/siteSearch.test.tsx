import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import SiteSearchResults from '../../../src/features/sites/SiteSearchResults.tsx';
import { useSiteSearch } from '../../../src/features/sites/useSiteSearch.ts';
import { SITE_ICONS, SITE_ICON_LABEL_KEYS } from '../../../src/features/sites/siteMeta.ts';
import type { ManagedSite } from '../../../src/shared/siteContracts.ts';

test('typing reuses search text and replacing site data invalidates the index', () => {
  let reads = 0;
  const folder: ManagedSite = { id: 'folder', name: 'Before', kind: 'folder' };
  const site: ManagedSite = {
    id: 'site',
    name: 'Site',
    parentId: 'folder',
    get host() {
      reads++;
      return 'example.test';
    },
  };
  const entries = [folder, site];
  const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
  const { result, rerender } = renderHook((props) => useSiteSearch(props), {
    initialProps: { entries, entriesById },
  });
  const initialReads = reads;
  act(() => result.current.setSearchQuery('before'));
  expect(result.current.filteredSites).toEqual([site]);
  act(() => result.current.setSearchQuery('example'));
  expect(result.current.filteredSites).toEqual([site]);
  expect(reads).toBe(initialReads);
  const renamedFolder = { ...folder, name: 'After' };
  rerender({
    entries: [renamedFolder, site],
    entriesById: new Map([
      ['folder', renamedFolder],
      ['site', site],
    ]),
  });
  act(() => result.current.setSearchQuery('before'));
  expect(result.current.filteredSites).toEqual([]);
  act(() => result.current.setSearchQuery('after'));
  expect(result.current.filteredSites).toEqual([site]);

  // Closing the search bar clears the active query so no bookmarks stay hidden out of sight.
  act(() => result.current.setSearchOpen(true));
  act(() => result.current.closeSearch());
  expect(result.current.searchOpen).toBe(false);
  expect(result.current.searchQuery).toBe('');
  expect(result.current.isSearching).toBe(false);
});

test('SiteSearchResults supports keyboard navigation and actions without hijacking inner controls', () => {
  const sites: ManagedSite[] = [
    { id: 's1', name: 'Alpha', protocol: 'sftp', host: 'alpha.test' },
    { id: 's2', name: 'Beta', protocol: 'sftp', host: 'beta.test' },
    { id: 's3', name: 'Gamma', protocol: 'sftp', host: 'gamma.test' },
  ];
  const entriesById = new Map(sites.map((site) => [site.id, site]));
  const onConnect = vi.fn();
  const onEdit = vi.fn();
  const onRequestDelete = vi.fn();

  render(
    <SiteSearchResults
      sites={sites}
      entriesById={entriesById}
      onConnect={onConnect}
      onEdit={onEdit}
      onDuplicate={vi.fn()}
      onRequestDelete={onRequestDelete}
      renamingSiteId={null}
      renameSiteName=""
      onRenameSiteNameChange={vi.fn()}
      onCommitRenameSite={vi.fn()}
      onCancelRenameSite={vi.fn()}
      onStartRenameSite={vi.fn()}
      t={(key: string) => key}
    />,
  );

  expect(screen.getByRole('list')).toBeTruthy();
  const rows = screen.getAllByRole('listitem');
  expect(rows).toHaveLength(3);

  rows[0]!.focus();
  fireEvent.keyDown(rows[0]!, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(rows[1]);
  fireEvent.keyDown(rows[1]!, { key: 'End' });
  expect(document.activeElement).toBe(rows[2]);
  fireEvent.keyDown(rows[2]!, { key: 'ArrowUp' });
  expect(document.activeElement).toBe(rows[1]);
  fireEvent.keyDown(rows[1]!, { key: 'Home' });
  expect(document.activeElement).toBe(rows[0]);

  fireEvent.keyDown(rows[0]!, { key: 'Enter' });
  expect(onConnect).toHaveBeenCalledWith(sites[0]);
  fireEvent.keyDown(rows[1]!, { key: ' ' });
  expect(onConnect).toHaveBeenCalledWith(sites[1]);
  fireEvent.keyDown(rows[1]!, { key: 'F2' });
  expect(onEdit).toHaveBeenCalledWith(sites[1]);
  fireEvent.keyDown(rows[2]!, { key: 'Delete' });
  expect(onRequestDelete).toHaveBeenCalledWith({ kind: 'site', id: 's3', name: 'Gamma' });

  // Keys pressed on inner action buttons must not trigger row shortcuts.
  onConnect.mockClear();
  const innerButton = rows[0]!.querySelector('button')!;
  fireEvent.keyDown(innerButton, { key: 'Enter' });
  expect(onConnect).not.toHaveBeenCalled();
});

test('every site icon maps to a unique aria-label translation key', () => {
  const keys = SITE_ICONS.map(
    (icon) => SITE_ICON_LABEL_KEYS[icon] ?? `siteManagerDialog.icons.${icon}`,
  );
  expect(new Set(keys).size).toBe(SITE_ICONS.length);
});
