import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import PaneSourceSwitcher from '../../../src/features/file-browser/components/PaneSourceSwitcher.tsx';
import { initialForm } from '../../../src/features/file-browser/panes/paneModel.ts';
import type { PaneKind } from '../../../src/shared/paneContracts.ts';
import type { ComponentProps } from 'react';

function sourceProps(): ComponentProps<typeof PaneSourceSwitcher> {
  return {
    pane: {
      kind: 'remote',
      status: 'connected',
      siteLabel: 'Server',
      siteId: null,
      form: { ...initialForm, host: 'example.org', protocol: 'sftp', port: '2222' },
      sshFingerprint: 'abcdef',
    },
    orderedSites: [],
    localPaths: [],
    formatDate: () => '',
    onSwitchLocal: vi.fn(),
    onStartConnect: vi.fn(),
    onFormChange: vi.fn(),
    onConnect: vi.fn(),
    onDisconnect: vi.fn(),
    onCancelConnect: vi.fn(),
    onSiteConnect: vi.fn(),
    onLocalPathOpen: vi.fn(),
    onSaveSite: vi.fn(),
    onOpenSiteManager: vi.fn(),
    onOpenLocalPathManager: vi.fn(),
  };
}

test('right click offers connection actions and copies the address and verified SSH fingerprint', () => {
  const props = sourceProps();
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  try {
    const { container } = render(<PaneSourceSwitcher {...props} />);
    const source = container.querySelector<HTMLButtonElement>('.pane-source')!;
    fireEvent.contextMenu(source);
    expect(screen.queryByText('paneSourceSwitcher.connectToServer')).toBeNull();
    fireEvent.click(
      screen.getByRole('menuitem', { name: 'paneSourceSwitcher.copyConnectionAddress' }),
    );
    expect(writeText).toHaveBeenLastCalledWith('example.org:2222');
    fireEvent.contextMenu(source);
    fireEvent.click(
      screen.getByRole('menuitem', { name: 'paneSourceSwitcher.copySshFingerprint' }),
    );
    expect(writeText).toHaveBeenLastCalledWith('abcdef');
    fireEvent.contextMenu(source);
    fireEvent.click(
      screen.getByRole('menuitem', { name: 'connectionBar.connectTooltip.disconnect' }),
    );
    expect(props.onDisconnect).toHaveBeenCalledOnce();
    expect(props.onConnect).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

test('a disconnected server offers connect and hides an unavailable fingerprint', () => {
  const props = sourceProps();
  props.pane = { ...props.pane, status: 'idle', sshFingerprint: undefined };
  const { container } = render(<PaneSourceSwitcher {...props} />);
  fireEvent.contextMenu(container.querySelector('.pane-source')!);
  expect(
    screen.queryByRole('menuitem', { name: 'paneSourceSwitcher.copySshFingerprint' }),
  ).toBeNull();
  fireEvent.click(screen.getByRole('menuitem', { name: 'connectionBar.connectTooltip.connect' }));
  expect(props.onConnect).toHaveBeenCalledOnce();
  expect(props.onDisconnect).not.toHaveBeenCalled();
});

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

test('the source selector opens a server form and returns to the computer', () => {
  const connect = vi.fn();
  function Pane() {
    const [kind, setKind] = useState<PaneKind>('local');
    const [form, setForm] = useState(initialForm);
    return (
      <PaneSourceSwitcher
        pane={{ kind, status: 'idle', siteLabel: '', siteId: null, form }}
        orderedSites={[]}
        localPaths={[]}
        formatDate={() => ''}
        onSwitchLocal={() => setKind('local')}
        onStartConnect={() => setKind('remote')}
        onFormChange={setForm}
        onConnect={() => connect(form)}
        onDisconnect={vi.fn()}
        onCancelConnect={vi.fn()}
        onSiteConnect={vi.fn()}
        onLocalPathOpen={vi.fn()}
        onSaveSite={vi.fn()}
        onOpenSiteManager={vi.fn()}
        onOpenLocalPathManager={vi.fn()}
      />
    );
  }
  render(<Pane />);
  expect(screen.queryByLabelText('connectionBar.fields.address')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /paneSourceSwitcher\.local/ }));
  fireEvent.click(screen.getByText('paneSourceSwitcher.connectToServer'));
  fireEvent.change(screen.getByLabelText('connectionBar.fields.address'), {
    target: { value: 'files.example.com' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'connectionBar.connectTooltip.connect' }));
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({ host: 'files.example.com' }));
  fireEvent.click(screen.getByRole('button', { name: /paneSourceSwitcher\.remote/ }));
  fireEvent.click(screen.getByText('paneSourceSwitcher.local'));
  expect(screen.queryByLabelText('connectionBar.fields.address')).toBeNull();
  expect(screen.getByRole('button', { name: /paneSourceSwitcher\.local/ })).toBeTruthy();
});

test('remote dropdown shows Recent plus cascading bookmark folders and connects nested items', () => {
  const props = sourceProps();
  const deepSite = {
    id: 's-deep',
    kind: 'site' as const,
    name: 'EU Prod',
    protocol: 'sftp' as const,
    host: 'eu.example.test',
    parentId: 'f-eu',
  };
  const rootSite = {
    id: 's-root',
    kind: 'site' as const,
    name: 'Root Box',
    protocol: 'ftp' as const,
    host: 'root.example.test',
    parentId: null,
  };
  props.allSites = [
    { id: 'f-clients', kind: 'folder', name: 'Clients', parentId: null },
    { id: 'f-eu', kind: 'folder', name: 'EU', parentId: 'f-clients' },
    { id: 'f-empty', kind: 'folder', name: 'Empty', parentId: null },
    deepSite,
    rootSite,
    { id: 'local-1', kind: 'local', name: 'Local Only', localPath: 'C:\\Work', parentId: null },
  ];
  props.recentSites = [rootSite];

  const { container } = render(<PaneSourceSwitcher {...props} />);
  fireEvent.click(container.querySelector('.pane-source')!);

  expect(screen.getByText('tray.recentConnections')).toBeTruthy();
  expect(container.querySelector('.menu-items-scroll')).toBeTruthy();
  expect(screen.queryByText('Local Only')).toBeNull();

  // Hover Clients -> EU -> click EU Prod.
  fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Clients' }));
  fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'EU' }));
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'EU Prod' }));
  expect(props.onSiteConnect).toHaveBeenCalledWith(deepSite);

  // Empty folder renders a disabled placeholder inside its submenu.
  fireEvent.click(container.querySelector('.pane-source')!);
  fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Empty' }));
  const emptyItem = screen.getByRole<HTMLButtonElement>('menuitem', {
    name: 'siteManagerDialog.emptyFolderMenu',
  });
  expect(emptyItem.disabled).toBe(true);
});

test('local dropdown shows cascading local-path folders and opens nested paths', () => {
  const props = sourceProps();
  props.pane = { ...props.pane, kind: 'local', status: 'idle', siteId: null };
  const nestedLocal = {
    id: 'lp-1',
    kind: 'local' as const,
    name: 'Backend',
    localPath: 'C:\\Dev\\Backend',
    parentId: 'lf-1',
  };
  props.allSites = [
    { id: 'f-remote', kind: 'folder', name: 'Remote Folder', parentId: null },
    { id: 's-remote', kind: 'site', name: 'Remote Site', host: 'r.test', parentId: 'f-remote' },
    {
      id: 'lf-1',
      kind: 'folder',
      managerScope: 'localPaths',
      name: 'Projects',
      parentId: null,
    },
    nestedLocal,
  ];

  const { container } = render(<PaneSourceSwitcher {...props} />);
  fireEvent.click(container.querySelector('.pane-source')!);

  expect(screen.queryByText('Remote Folder')).toBeNull();
  fireEvent.mouseEnter(screen.getByRole('menuitem', { name: 'Projects' }));
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Backend' }));
  expect(props.onLocalPathOpen).toHaveBeenCalledWith(nestedLocal);
});
