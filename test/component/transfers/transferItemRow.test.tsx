import { fireEvent, render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import TransferItemRow from '../../../src/features/transfers/components/TransferItemRow.tsx';
import { setDateFormatPreference } from '../../../src/features/settings/index.ts';
import type { TransferRow } from '../../../src/features/transfers/transferStore.ts';
import type { ReorderableColumnKey } from '../../../src/features/transfers/transferColumns.ts';

const LABELS: Record<string, string> = { a: 'Production', b: 'Backup' };

const cancelledRow: TransferRow = {
  id: 'cancelled',
  name: 'partial.bin',
  direction: 'down',
  protocol: 'sftp',
  connectionId: 'session',
  remoteFile: '/partial.bin',
  localTarget: 'D:\\partial.bin',
  status: 'stopped',
  bytes: 400,
  total: 1000,
  startedAt: 1,
};

test.each<TransferRow>([
  cancelledRow,
  { ...cancelledRow, direction: 'up', localFile: 'D:\\partial.bin', remoteTarget: '/partial.bin' },
  {
    ...cancelledRow,
    direction: 'copy',
    sourceConnectionId: 'session',
    targetConnectionId: 'other',
    sourcePath: '/partial.bin',
    remoteTarget: '/copy.bin',
  },
  { ...cancelledRow, dragOut: true },
  { ...cancelledRow, dragOut: true, isDirectory: true },
  {
    ...cancelledRow,
    direction: 'recursive',
    intent: {
      id: 'walk',
      source: { kind: 'remote', connectionId: 'session', path: '/folder' },
      target: { kind: 'local', path: 'D:\\folder' },
      moving: false,
      overwrite: false,
    },
  },
])(
  'stopped $direction transfer retains partial progress (dragOut=$dragOut, folder=$isDirectory)',
  (item) => {
    const { container, getByRole } = renderRow(item, ['progress', 'transferred']);
    expect(getByRole('progressbar').getAttribute('aria-valuenow')).toBe('40');
    expect(container.querySelector('.p-pct')?.textContent).toBe('40%');
    expect(container.querySelector('[data-column-cell="transferred"]')?.textContent).toContain(
      '400',
    );
  },
);

test('a stopped transfer without a known total shows an empty progress bar', () => {
  const { container, getByRole } = renderRow({ ...cancelledRow, total: 0 }, ['progress']);
  expect(getByRole('progressbar').getAttribute('aria-valuenow')).toBe('0');
  expect(container.querySelector('.p-pct')?.textContent).toBe('0%');
});

test.each(['progress', 'cancelling', 'paused'] as const)(
  '%s retains partial progress',
  (status) => {
    const { container, getByRole } = renderRow({ ...cancelledRow, status }, ['progress']);
    expect(getByRole('progressbar').getAttribute('aria-valuenow')).toBe('40');
    expect(container.querySelector('.p-pct')?.textContent).toBe('40%');
  },
);

test.each([0, 2048])('completed transfers show 100%% without a total (%s bytes)', (bytes) => {
  const { container } = renderRow(
    {
      id: 'fast',
      name: 'text.txt',
      direction: 'down',
      status: 'done',
      bytes,
      startedAt: 1,
      protocol: 'webdav',
      connectionId: 'session',
      remoteFile: '/text.txt',
      localTarget: 'D:\\text.txt',
    },
    ['progress'],
  );
  expect(container.querySelector('[data-column-cell="progress"]')?.textContent).toContain('100%');
});

function renderRow(
  item: TransferRow,
  columnOrder: ReorderableColumnKey[] = [],
  onStop = vi.fn(),
  compact = false,
) {
  return render(
    <TransferItemRow
      item={item}
      compact={compact}
      connectionLabel={(connectionId) => LABELS[connectionId] ?? '?'}
      columnOrder={[
        'file',
        'status',
        ...columnOrder.filter((key) => key !== 'file' && key !== 'status'),
      ]}
      gridTemplateColumns="1fr"
      speedSamples={{}}
      onRetry={vi.fn()}
      onPause={vi.fn()}
      onStop={onStop}
    />,
  );
}

test.each(['Linux', 'Windows NT', 'Macintosh'])(
  'native folder downloads offer Stop only when supported (%s)',
  (platform) => {
    const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(platform);
    try {
      const onStop = vi.fn();
      const { container } = renderRow(
        {
          id: 'folder-drag-stop',
          name: 'Folder',
          direction: 'down',
          dragOut: true,
          isDirectory: true,
          protocol: 'sftp',
          connectionId: 'session',
          remoteFile: '/Folder',
          status: 'progress',
          bytes: 0,
          startedAt: 1,
        },
        [],
        onStop,
      );
      const stop = container.querySelector('.stop-btn');
      if (platform === 'Windows NT') {
        expect(stop).toBeNull();
      } else {
        expect(stop).not.toBeNull();
        fireEvent.click(stop!);
        expect(onStop).toHaveBeenCalledWith('folder-drag-stop');
      }
    } finally {
      agent.mockRestore();
    }
  },
);

test.each(['D:\\Your\\Local\\Folder', '/remote/Folder/'])(
  'shows only the folder name and keeps the full path in its tooltip (%s)',
  (path) => {
    const { container } = renderRow({
      id: 'folder',
      name: path,
      direction: 'recursive',
      status: 'done',
      bytes: 0,
      startedAt: 1,
      intent: {
        id: 'folder',
        source: { kind: 'local', path },
        target: { kind: 'local', path: 'D:\\target' },
        moving: false,
        overwrite: false,
      },
    });
    expect(container.querySelector('.t-name')?.textContent).toBe('Folder');
    expect(container.querySelector('.t-name')?.getAttribute('data-tooltip')).toBe(path);
    expect(container.querySelector('.transfer-file-icon.is-folder svg')).not.toBeNull();
  },
);

test('uses the standard file type icon and remote path tooltip', () => {
  const { container } = renderRow({
    id: 'file',
    name: 'photo.png',
    direction: 'down',
    status: 'done',
    bytes: 1,
    startedAt: 1,
    protocol: 'sftp',
    connectionId: 'session',
    remoteFile: '/images/photo.png',
    localTarget: 'D:\\photo.png',
  });
  expect(container.querySelector('.t-name')?.textContent).toBe('photo.png');
  expect(container.querySelector('.t-name')?.getAttribute('data-tooltip')).toBe(
    '/images/photo.png',
  );
  expect(container.querySelector('.transfer-file-icon svg')?.getAttribute('fill')).toBe(
    'var(--file-image)',
  );
});

test('dragged folders retain a download arrow beside the orange folder icon', () => {
  const { container } = renderRow({
    id: 'folder-drag',
    name: 'Folder',
    direction: 'down',
    dragOut: true,
    isDirectory: true,
    protocol: 'webdav',
    connectionId: 'session',
    remoteFile: '/parent/Folder',
    status: 'progress',
    bytes: 0,
    startedAt: 1,
  });
  expect(container.querySelector('.dir-icon.dir-down svg')).not.toBeNull();
  expect(container.querySelector('.transfer-file-icon.is-folder svg')).not.toBeNull();
  expect(container.querySelector('.t-name')?.textContent).toBe('Folder');
  expect(container.querySelector('.t-name')?.getAttribute('data-tooltip')).toBe('/parent/Folder');
});

test.each([
  ['local', 'remote:a', 'up', 'Upload', 'Upload'],
  ['remote:a', 'local', 'down', 'Download', 'Download'],
  ['remote:a', 'remote:b', 'copy', 'Copy', 'Copy between servers'],
  ['remote:a', 'remote:a', 'server-copy', 'Copy', 'Copy on the server'],
  // A folder dropped from Explorer onto the local pane never touches a server.
  ['local', 'local', 'local-copy', 'Copy', 'Copy on this computer'],
] as const)(
  'a running %s to %s folder walk reports the direction it is actually going',
  (from, to, icon, label, title) => {
    const endpoint = (kind: 'local' | 'remote:a' | 'remote:b') =>
      kind === 'local'
        ? ({ kind, path: 'D:\\Folder' } as const)
        : ({ kind: 'remote', path: '/Folder', connectionId: kind.slice(7) } as const);
    const { container } = renderRow(
      {
        id: 'walk',
        name: 'Folder',
        direction: 'recursive',
        status: 'progress',
        bytes: 1,
        startedAt: 1,
        ...(to === 'local' ? {} : { targetProtocol: 'sftp' as const }),
        intent: {
          id: 'walk',
          source: endpoint(from),
          target: endpoint(to),
          moving: false,
          overwrite: false,
        },
      },
      [],
    );
    expect(container.querySelector('.status-tag')?.textContent).toBe(label);
    expect(container.querySelector(`.dir-icon.dir-${icon}`)?.getAttribute('data-tooltip')).toBe(
      title,
    );
    // A folder walk keeps a journal it can resume from, whichever way it goes.
    const pause = container.querySelector('.pause-btn');
    expect(pause).toHaveProperty('disabled', false);
    expect(pause?.getAttribute('data-tooltip')).toBe('Pause');
  },
);

test.each(['local', 'remote'] as const)(
  'a %s folder walk into WebDAV cannot pause, since the file it cuts short would start over',
  (from) => {
    const { container } = renderRow({
      id: 'walk',
      name: 'Folder',
      direction: 'recursive',
      status: 'progress',
      bytes: 1,
      startedAt: 1,
      targetProtocol: 'webdav',
      intent: {
        id: 'walk',
        source:
          from === 'local'
            ? { kind: 'local', path: 'D:\\Folder' }
            : { kind: 'remote', path: '/Folder', connectionId: 'a' },
        target: { kind: 'remote', path: '/Folder', connectionId: 'b' },
        moving: false,
        overwrite: false,
      },
    });
    const pause = container.querySelector('.pause-btn');
    expect(pause).toHaveProperty('disabled', true);
    expect(pause?.getAttribute('data-tooltip')).toBe('Pause is not supported by WebDAV');
  },
);

test('a folder moved within one server is a single rename, so it cannot pause', () => {
  const { container } = renderRow({
    id: 'rename',
    name: 'Folder',
    direction: 'recursive',
    status: 'progress',
    bytes: 0,
    startedAt: 1,
    intent: {
      id: 'rename',
      source: { kind: 'remote', path: '/Folder', connectionId: 'a' },
      target: { kind: 'remote', path: '/Moved/Folder', connectionId: 'a' },
      moving: true,
      overwrite: false,
    },
  });
  const pause = container.querySelector('.pause-btn');
  expect(pause).toHaveProperty('disabled', true);
  expect(pause?.getAttribute('data-tooltip')).toBe(
    'Pause is not supported when copying on the server',
  );
});

test.each([
  ['a', 'b', 'Copy between servers', 'Pause is not supported when copying between servers'],
  ['a', 'a', 'Copy on the server', 'Pause is not supported when copying on the server'],
])(
  'a relay copy from session %s to session %s is told apart from a copy on one server',
  (sourceConnectionId, targetConnectionId, title, pauseTooltip) => {
    const { container } = renderRow({
      id: 'relay',
      name: 'photo.png',
      direction: 'copy',
      status: 'progress',
      bytes: 1,
      startedAt: 1,
      protocol: 'sftp',
      sourceConnectionId,
      targetConnectionId,
      sourcePath: '/photo.png',
      remoteTarget: '/backup/photo.png',
    });
    expect(container.querySelector('.dir-icon')?.getAttribute('data-tooltip')).toBe(title);
    expect(container.querySelector('.pause-btn')?.getAttribute('data-tooltip')).toBe(pauseTooltip);
  },
);

const isolated = (text: string) => `\u2068${text}\u2069`;

test.each([
  [
    'an upload from a nested folder',
    {
      direction: 'up',
      protocol: 'sftp',
      connectionId: 'a',
      localFile: 'D:\\Work\\Projects\\site.zip',
      remoteTarget: '/www/site.zip',
    },
    `${isolated('Projects')} → ${isolated('Production')}`,
    `${isolated('D:\\Work\\Projects\\site.zip')} → ${isolated('Production: /www/site.zip')}`,
  ],
  [
    'an upload',
    {
      direction: 'up',
      protocol: 'sftp',
      connectionId: 'a',
      localFile: 'D:\\site.zip',
      remoteTarget: '/www/site.zip',
    },
    `${isolated('D:\\')} → ${isolated('Production')}`,
    `${isolated('D:\\site.zip')} → ${isolated('Production: /www/site.zip')}`,
  ],
  [
    'a download',
    {
      direction: 'down',
      protocol: 'sftp',
      connectionId: 'a',
      remoteFile: '/www/site.zip',
      localTarget: 'D:\\site.zip',
    },
    `${isolated('Production')} → ${isolated('D:\\')}`,
    `${isolated('Production: /www/site.zip')} → ${isolated('D:\\site.zip')}`,
  ],
  [
    'a drag to Explorer',
    {
      direction: 'down',
      dragOut: true,
      protocol: 'sftp',
      connectionId: 'a',
      remoteFile: '/www/site.zip',
    },
    // Explorer picks a folder on this computer without saying which.
    `${isolated('Production')} → ${isolated('Computer')}`,
    'Production: /www/site.zip',
  ],
  [
    'a drag to Finder with a known destination',
    {
      direction: 'down',
      dragOut: true,
      protocol: 'sftp',
      connectionId: 'a',
      remoteFile: '/www/site.zip',
      localTarget: '/Users/me/Desktop/site.zip',
    },
    `${isolated('Production')} → ${isolated('Desktop')}`,
    `${isolated('Production: /www/site.zip')} → ${isolated('/Users/me/Desktop/site.zip')}`,
  ],
  [
    'a copy between servers',
    {
      direction: 'copy',
      protocol: 'sftp',
      sourceConnectionId: 'a',
      targetConnectionId: 'b',
      sourcePath: '/www/site.zip',
      remoteTarget: '/old/site.zip',
    },
    `${isolated('Production')} → ${isolated('Backup')}`,
    `${isolated('Production: /www/site.zip')} → ${isolated('Backup: /old/site.zip')}`,
  ],
  [
    'a copy on one server',
    {
      direction: 'copy',
      protocol: 'sftp',
      sourceConnectionId: 'a',
      targetConnectionId: 'a',
      sourcePath: '/www/site.zip',
      remoteTarget: '/old/site.zip',
    },
    `${isolated('Production: www')} → ${isolated('Production: old')}`,
    `${isolated('Production: /www/site.zip')} → ${isolated('Production: /old/site.zip')}`,
  ],
  [
    'a folder copied on this computer',
    {
      direction: 'recursive',
      intent: {
        id: 'row',
        source: { kind: 'local', path: 'D:\\Site' },
        target: { kind: 'local', path: 'E:\\Site' },
        moving: false,
        overwrite: false,
      },
    },
    `${isolated('D:\\')} → ${isolated('E:\\')}`,
    `${isolated('D:\\Site')} → ${isolated('E:\\Site')}`,
  ],
  [
    'a folder sent from one server to another',
    {
      direction: 'recursive',
      targetProtocol: 'sftp',
      intent: {
        id: 'row',
        source: { kind: 'remote', path: '/www', connectionId: 'b' },
        target: { kind: 'remote', path: '/www', connectionId: 'a' },
        moving: false,
        overwrite: false,
      },
    },
    `${isolated('Backup')} → ${isolated('Production')}`,
    `${isolated('Backup: /www')} → ${isolated('Production: /www')}`,
  ],
] as const)('the Route column names where %s goes', (_, route, label, tooltip) => {
  const { container } = renderRow(
    {
      id: 'row',
      name: 'site.zip',
      status: 'progress',
      bytes: 0,
      startedAt: 1,
      ...route,
    } as TransferRow,
    ['route'],
  );
  const cell = container.querySelector('.t-route');
  expect(cell?.getAttribute('aria-label')).toBe(label);
  expect(container.querySelectorAll('.t-route-name')).toHaveLength(2);
  expect(cell?.getAttribute('data-tooltip')).toBe(tooltip);
});

test('long endpoint names retain their full text and keep the route arrow separate', () => {
  const folder = 'A very long folder name '.repeat(12).trim();
  const { container } = renderRow(
    {
      id: 'long-route',
      name: 'file.txt',
      status: 'done',
      bytes: 0,
      startedAt: 1,
      direction: 'up',
      protocol: 'sftp',
      connectionId: 'a',
      localFile: `C:\\Work\\${folder}\\file.txt`,
      remoteTarget: '/file.txt',
    },
    ['route'],
  );
  const names = container.querySelectorAll('.t-route-name');
  expect(names[0]?.textContent).toBe(folder);
  expect(names[1]?.textContent).toBe('Production');
  expect(container.querySelector('.t-route-arrow')?.textContent).toBe('→');
  expect(container.querySelector('.t-route')?.getAttribute('data-tooltip')).toContain(
    `C:\\Work\\${folder}\\file.txt`,
  );
});

test('a folder at work names the file it is on, and how far through the folder it is', () => {
  const folder: TransferRow = {
    id: 'folder',
    name: '/remote/Folder',
    direction: 'recursive',
    status: 'progress',
    bytes: 0,
    startedAt: 1,
    currentFile: { number: 12, count: 300, path: 'sub/file.bin' },
    intent: {
      id: 'folder',
      source: { kind: 'remote', path: '/remote/Folder', connectionId: 'a' },
      target: { kind: 'local', path: 'D:\target' },
      moving: false,
      overwrite: false,
    },
  };
  const { container, rerender } = renderRow(folder);
  expect(container.querySelector('.t-sub')?.textContent).toBe('12/300 sub/file.bin');
  rerender(
    <TransferItemRow
      item={{ ...folder, status: 'done' }}
      connectionLabel={() => '?'}
      columnOrder={['file', 'status']}
      gridTemplateColumns="1fr"
      speedSamples={{}}
      onRetry={vi.fn()}
      onPause={vi.fn()}
      onStop={vi.fn()}
    />,
  );
  expect(container.querySelector('.t-sub')).toBeNull();
});

test('drag-out action buttons reflect whether the local destination is known', () => {
  const onPause = vi.fn();
  const onRetry = vi.fn();
  const onStop = vi.fn();
  const renderWithHandlers = (item: TransferRow) =>
    render(
      <TransferItemRow
        item={item}
        connectionLabel={(connectionId) => LABELS[connectionId] ?? '?'}
        columnOrder={['file', 'status']}
        gridTemplateColumns="1fr"
        speedSamples={{}}
        onRetry={onRetry}
        onPause={onPause}
        onStop={onStop}
      />,
    );

  const macFileBase: TransferRow = {
    id: 'mac-file',
    name: 'photo.jpg',
    direction: 'down',
    dragOut: true,
    protocol: 'sftp',
    connectionId: 'a',
    remoteFile: '/photo.jpg',
    localTarget: '/Users/me/Desktop/photo.jpg',
    status: 'progress',
    bytes: 100,
    total: 500,
    startedAt: 1,
  };

  // Single-file macOS drag-out can pause while running, resume/stop when paused, and retry when stopped.
  const running = renderWithHandlers(macFileBase);
  const pauseBtn = running.container.querySelector('.pause-btn');
  expect(pauseBtn).not.toBeNull();
  expect(pauseBtn).toHaveProperty('disabled', false);
  fireEvent.click(pauseBtn!);
  expect(onPause).toHaveBeenCalledWith('mac-file');
  running.unmount();

  const paused = renderWithHandlers({ ...macFileBase, status: 'paused' });
  const resumeBtn = paused.container.querySelector('.retry-btn');
  expect(resumeBtn).not.toBeNull();
  expect(paused.container.querySelector('.stop-btn')).not.toBeNull();
  fireEvent.click(resumeBtn!);
  expect(onRetry).toHaveBeenCalledWith('mac-file');
  paused.unmount();

  const stopped = renderWithHandlers({ ...macFileBase, status: 'stopped' });
  expect(stopped.container.querySelector('.retry-btn')).not.toBeNull();
  stopped.unmount();

  // Folder macOS drag-out hides Pause while running, but shows Retry once stopped.
  const macFolderBase: TransferRow = {
    ...macFileBase,
    id: 'mac-folder',
    name: 'Album',
    remoteFile: '/Album',
    localTarget: '/Users/me/Desktop/Album',
    isDirectory: true,
  };
  const runningFolder = renderWithHandlers(macFolderBase);
  expect(runningFolder.container.querySelector('.pause-btn')).toBeNull();
  runningFolder.unmount();

  const stoppedFolder = renderWithHandlers({ ...macFolderBase, status: 'stopped' });
  const retryFolderBtn = stoppedFolder.container.querySelector('.retry-btn');
  expect(retryFolderBtn).not.toBeNull();
  fireEvent.click(retryFolderBtn!);
  expect(onRetry).toHaveBeenCalledWith('mac-folder');
  stoppedFolder.unmount();

  // Windows/Linux drag-out without localTarget shows neither Pause nor Retry.
  const winFile: TransferRow = {
    id: 'win-file',
    name: 'photo.jpg',
    direction: 'down',
    dragOut: true,
    protocol: 'sftp',
    connectionId: 'a',
    remoteFile: '/photo.jpg',
    status: 'progress',
    bytes: 100,
    total: 500,
    startedAt: 1,
  };
  const winRunning = renderWithHandlers(winFile);
  expect(winRunning.container.querySelector('.pause-btn')).toBeNull();
  winRunning.unmount();

  const winStopped = renderWithHandlers({ ...winFile, status: 'stopped' });
  expect(winStopped.container.querySelector('.retry-btn')).toBeNull();
  winStopped.unmount();
});

test('settled rows offer Remove from list while active and paused rows do not', () => {
  const base: TransferRow = {
    id: 'row-1',
    name: 'video.mp4',
    direction: 'up',
    protocol: 'sftp',
    connectionId: 'c1',
    localFile: 'C:\\video.mp4',
    remoteTarget: '/upload/video.mp4',
    status: 'stopped',
    bytes: 50,
    total: 100,
    startedAt: 1,
  };

  for (const status of ['done', 'error', 'stopped'] as const) {
    const onRemove = vi.fn();
    const { container, unmount } = render(
      <TransferItemRow
        item={{ ...base, status }}
        connectionLabel={() => 'SFTP'}
        columnOrder={['file', 'status']}
        gridTemplateColumns="1fr 100px"
        onRetry={() => {}}
        onPause={() => {}}
        onStop={() => {}}
        onRemove={onRemove}
      />,
    );
    const removeBtn = container.querySelector<HTMLButtonElement>('[data-action="transfer-remove"]');
    expect(removeBtn).not.toBeNull();
    fireEvent.click(removeBtn!);
    expect(onRemove).toHaveBeenCalledExactlyOnceWith('row-1');
    unmount();
  }

  for (const status of ['progress', 'queued', 'paused', 'cancelling'] as const) {
    const { container, unmount } = render(
      <TransferItemRow
        item={{ ...base, status }}
        connectionLabel={() => 'SFTP'}
        columnOrder={['file', 'status']}
        gridTemplateColumns="1fr 100px"
        onRetry={() => {}}
        onPause={() => {}}
        onStop={() => {}}
        onRemove={() => {}}
      />,
    );
    expect(container.querySelector('[data-action="transfer-remove"]')).toBeNull();
    unmount();
  }
});

test('a dispatched remote transfer waiting for the first byte shows Waiting status without 0 B/s', () => {
  const waitingRow: TransferRow = {
    id: 'wait-1',
    name: 'archive.tar',
    direction: 'up',
    protocol: 'ftp',
    connectionId: 'a',
    localFile: 'C:\\archive.tar',
    remoteTarget: '/IN/archive.tar',
    status: 'progress',
    waiting: true,
    bytes: 0,
    total: 4096,
    startedAt: 1,
  };
  const { container, rerender } = render(
    <TransferItemRow
      item={waitingRow}
      connectionLabel={() => 'FTP'}
      columnOrder={['file', 'progress', 'speed', 'status']}
      gridTemplateColumns="1fr 120px 80px 80px"
      measuredSpeed={null}
      onRetry={vi.fn()}
      onPause={vi.fn()}
      onStop={vi.fn()}
    />,
  );
  expect(container.querySelector('.status-tag.waiting')?.textContent).toBe('Waiting…');
  expect(container.querySelector('.t-sub')?.textContent).toBe('Waiting for server response');
  expect(container.querySelector('.t-speed')?.textContent).toBe('—');
  expect(container.querySelector('.p-fill.status-queued')).not.toBeNull();

  rerender(
    <TransferItemRow
      item={{ ...waitingRow, waiting: undefined, bytes: 1024 }}
      connectionLabel={() => 'FTP'}
      columnOrder={['file', 'progress', 'speed', 'status']}
      gridTemplateColumns="1fr 120px 80px 80px"
      measuredSpeed={2048}
      onRetry={vi.fn()}
      onPause={vi.fn()}
      onStop={vi.fn()}
    />,
  );
  expect(container.querySelector('.status-tag.progress')?.textContent).toBe('Upload');
  expect(container.querySelector('.t-sub')).toBeNull();
  expect(container.querySelector('.p-fill.status-progress')).not.toBeNull();
});

test('finished, failed, and stopped transfer rows show their completion time in tooltips', () => {
  setDateFormatPreference('dd.MM.yyyy HH:mm');
  const at = new Date(2026, 11, 20, 1, 13, 10).getTime();
  try {
    const failed = renderRow(
      {
        ...cancelledRow,
        status: 'error',
        errorMessage: 'The server stopped responding.',
        finishedAt: at,
      },
      ['file', 'status'],
    );
    expect(failed.container.querySelector('.t-status')?.getAttribute('data-tooltip')).toBe(
      '\u206801:13:10\u2069 — \u2068The server stopped responding.\u2069',
    );
    expect(failed.container.querySelector('.t-sub')?.getAttribute('data-tooltip')).toBe(
      '\u206801:13:10\u2069 — \u2068The server stopped responding.\u2069',
    );
    failed.unmount();

    const stopped = renderRow({ ...cancelledRow, finishedAt: at }, ['file', 'status']);
    expect(stopped.container.querySelector('.t-status')?.getAttribute('data-tooltip')).toBe(
      '\u206801:13:10\u2069 — \u2068Cancelled by user\u2069',
    );
    expect(stopped.container.querySelector('.t-sub')?.getAttribute('data-tooltip')).toBe(
      '\u206801:13:10\u2069 — \u2068Cancelled by user\u2069',
    );
    stopped.unmount();

    const done = renderRow({ ...cancelledRow, status: 'done', finishedAt: at }, ['file', 'status']);
    expect(done.container.querySelector('.t-status')?.getAttribute('data-tooltip')).toBe(
      '\u206801:13:10\u2069',
    );
    done.unmount();

    const active = renderRow({ ...cancelledRow, status: 'progress', finishedAt: at }, [
      'file',
      'status',
    ]);
    expect(active.container.querySelector('.t-status')?.getAttribute('data-tooltip')).toBeNull();
    active.unmount();
  } finally {
    setDateFormatPreference('locale');
  }
});

test('compact rows omit .t-sub and preserve error, cancel, waiting and current-file details in tooltips and aria-label', () => {
  setDateFormatPreference('dd.MM.yyyy HH:mm');
  const at = new Date(2026, 11, 20, 6, 9, 14).getTime();
  try {
    const failed = renderRow(
      {
        ...cancelledRow,
        status: 'error',
        errorMessage: "You don't have permission for this operation.",
        finishedAt: at,
      },
      ['file', 'status'],
      vi.fn(),
      true,
    );
    expect(failed.container.querySelector('.t-sub')).toBeNull();
    expect(failed.container.querySelector('.t-status')?.getAttribute('data-tooltip')).toBe(
      "\u206806:09:14\u2069 — \u2068You don't have permission for this operation.\u2069",
    );
    expect(failed.container.querySelector('.t-name')?.getAttribute('data-tooltip')).toBe(
      "\u2068/partial.bin\u2069 — \u2068You don't have permission for this operation.\u2069",
    );
    expect(failed.container.querySelector('.transfer-item')?.getAttribute('aria-label')).toContain(
      "You don't have permission for this operation.",
    );
    failed.unmount();

    const stopped = renderRow(
      { ...cancelledRow, finishedAt: at },
      ['file', 'status'],
      vi.fn(),
      true,
    );
    expect(stopped.container.querySelector('.t-sub')).toBeNull();
    expect(stopped.container.querySelector('.t-status')?.getAttribute('data-tooltip')).toBe(
      '\u206806:09:14\u2069 — \u2068Cancelled by user\u2069',
    );
    expect(stopped.container.querySelector('.t-name')?.getAttribute('data-tooltip')).toBe(
      '\u2068/partial.bin\u2069 — \u2068Cancelled by user\u2069',
    );
    stopped.unmount();

    const waiting = renderRow(
      { ...cancelledRow, status: 'progress', waiting: true, bytes: 0 },
      ['file', 'status'],
      vi.fn(),
      true,
    );
    expect(waiting.container.querySelector('.t-sub')).toBeNull();
    expect(waiting.container.querySelector('.t-status')?.getAttribute('data-tooltip')).toBe(
      '\u2068Waiting for server response\u2069',
    );
    expect(waiting.container.querySelector('.t-name')?.getAttribute('data-tooltip')).toBe(
      '\u2068/partial.bin\u2069 — \u2068Waiting for server response\u2069',
    );
    waiting.unmount();

    const folder = renderRow(
      {
        ...cancelledRow,
        direction: 'recursive',
        status: 'progress',
        currentFile: { number: 2, count: 10, path: 'nested/a.txt' },
        intent: {
          id: 'walk',
          source: { kind: 'remote', connectionId: 'session', path: '/folder' },
          target: { kind: 'local', path: 'D:\\folder' },
          moving: false,
          overwrite: false,
        },
      },
      ['file', 'status'],
      vi.fn(),
      true,
    );
    expect(folder.container.querySelector('.t-sub')).toBeNull();
    expect(folder.container.querySelector('.t-status')?.getAttribute('data-tooltip')).toBe(
      '\u20682/10 nested/a.txt\u2069',
    );
    expect(folder.container.querySelector('.t-name')?.getAttribute('data-tooltip')).toBe(
      '\u2068/folder\u2069 — \u20682/10 nested/a.txt\u2069',
    );
    folder.unmount();

    const done = renderRow(
      { ...cancelledRow, status: 'done', finishedAt: at },
      ['file', 'status'],
      vi.fn(),
      true,
    );
    expect(done.container.querySelector('.t-sub')).toBeNull();
    expect(done.container.querySelector('.t-status')?.getAttribute('data-tooltip')).toBe(
      '\u206806:09:14\u2069',
    );
    expect(done.container.querySelector('.t-name')?.getAttribute('data-tooltip')).toBe(
      '/partial.bin',
    );
    done.unmount();
  } finally {
    setDateFormatPreference('locale');
  }
});
