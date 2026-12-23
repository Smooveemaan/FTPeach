import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';

import '../../../src/i18n/index.ts';
import PaneConnectEmptyState from '../../../src/features/file-browser/components/PaneConnectEmptyState.tsx';
import type { ManagedSite } from '../../../src/shared/siteContracts.ts';

describe('PaneConnectEmptyState', () => {
  test('shows accurate empty-bookmarks wording when no bookmarks are saved', () => {
    const onOpenSiteManager = vi.fn();
    render(
      <PaneConnectEmptyState
        sites={[]}
        orderedSites={[]}
        onSiteConnect={vi.fn()}
        onOpenSiteManager={onOpenSiteManager}
      />,
    );

    expect(screen.getByText('No saved bookmarks')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Manage Bookmarks' }));
    expect(onOpenSiteManager).toHaveBeenCalledTimes(1);
  });

  test('shows Recent Bookmarks heading and connects when clicking a saved bookmark row', () => {
    const sites: ManagedSite[] = [
      { id: 'recent', name: 'Staging', protocol: 'sftp', host: 'staging.example.com', port: 22 },
      { id: 'older', name: 'Prod', protocol: 'ftp', host: 'prod.example.com', port: 21 },
    ];
    const onSiteConnect = vi.fn();
    const onOpenSiteManager = vi.fn();
    render(
      <PaneConnectEmptyState
        sites={sites}
        orderedSites={sites}
        onSiteConnect={onSiteConnect}
        onOpenSiteManager={onOpenSiteManager}
      />,
    );

    expect(screen.getByText('Recent Bookmarks')).toBeTruthy();
    fireEvent.click(screen.getByText('Staging'));
    expect(onSiteConnect).toHaveBeenCalledWith(sites[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Manage Bookmarks' }));
    expect(onOpenSiteManager).toHaveBeenCalledTimes(1);
  });
});
