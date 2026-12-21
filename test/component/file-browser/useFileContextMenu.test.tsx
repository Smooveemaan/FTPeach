import type { MouseEvent as ReactMouseEvent } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import useFileContextMenu from '../../../src/features/file-browser/components/useFileContextMenu.ts';
import {
  clearOpenWithCandidatesForTest,
  getOpenWithCandidates,
} from '../../../src/features/open-with/openWithApplications.ts';
import type { ApplicationCandidate } from '../../../src/platform/ipcContracts.ts';
import type { FileEntry } from '../../../src/shared/paneContracts.ts';

function mouseEvent(x: number, y: number, shiftKey = false) {
  return {
    clientX: x,
    clientY: y,
    shiftKey,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as ReactMouseEvent<HTMLElement>;
}

const file = (name: string): FileEntry => ({ name, isDirectory: false });
const app = (name: string, path: string): ApplicationCandidate => ({
  name,
  path,
  isDefault: false,
});

const previousApi = window.api;
beforeEach(() => {
  clearOpenWithCandidatesForTest();
});
afterEach(() => {
  clearOpenWithCandidatesForTest();
  window.api = previousApi;
});

test('a late Open With preload cannot overwrite a newer context menu or reopen a closed one', async () => {
  const resolvers = new Map<string, (_candidates: ApplicationCandidate[]) => void>();
  window.api = {
    openWith: {
      applications: vi.fn(
        (name: string) =>
          new Promise<ApplicationCandidate[]>((resolve) => {
            resolvers.set(name, resolve);
          }),
      ),
    },
  } as unknown as Window['api'];

  const getContextMenuItems = vi.fn((entry: FileEntry | null) => {
    const apps = entry ? getOpenWithCandidates(entry.name) : [];
    return [
      { label: entry?.name ?? 'empty', onClick: () => {} },
      ...apps.map((candidate) => ({ label: `open:${candidate.name}`, onClick: () => {} })),
    ];
  });

  const { result } = renderHook(() =>
    useFileContextMenu({
      getContextMenuItems,
      folderOrder: [],
      rename: { start: vi.fn() },
      availableColumns: ['size'],
      visibleColumns: ['size'],
      columnLabels: {
        size: 'Size',
        modifiedAt: 'Modified',
        addedAt: 'Date added',
        createdAt: 'Created',
        type: 'Type',
        permissions: 'Permissions',
        owner: 'Owner',
        group: 'Group',
      },
      toggleColumn: vi.fn(),
      resetColumnWidths: vi.fn(),
      t: (key) => key,
    }),
  );

  // Open menu for file A, then immediately open menu for file B before A's preload resolves.
  act(() => result.current.openFiles(mouseEvent(10, 20), file('notes.txt')));
  act(() => result.current.openFiles(mouseEvent(30, 40), file('photo.png')));
  expect(result.current.menu?.items.map((item) => item.label)).toEqual(['photo.png']);

  // Late reply for A must not overwrite B's menu.
  await act(async () => {
    resolvers.get('notes.txt')?.([app('Notepad', 'C:\\notepad.exe')]);
    await Promise.resolve();
  });
  expect(result.current.menu?.items.map((item) => item.label)).toEqual(['photo.png']);

  // In-order reply for B refreshes B's menu with its applications.
  await act(async () => {
    resolvers.get('photo.png')?.([app('Viewer', 'C:\\viewer.exe')]);
    await Promise.resolve();
  });
  expect(result.current.menu?.items.map((item) => item.label)).toEqual([
    'photo.png',
    'open:Viewer',
  ]);

  // Closing the menu before a new file's preload finishes ignores the late reply.
  act(() => result.current.openFiles(mouseEvent(50, 60), file('report.pdf')));
  act(() => result.current.close());
  expect(result.current.menu).toBeNull();
  await act(async () => {
    resolvers.get('report.pdf')?.([app('PDF Reader', 'C:\\pdf.exe')]);
    await Promise.resolve();
  });
  expect(result.current.menu).toBeNull();

  // Switching to the column menu ignores a pending file preload.
  act(() => result.current.openFiles(mouseEvent(70, 80), file('archive.zip')));
  act(() => result.current.openColumns(mouseEvent(90, 100)));
  await act(async () => {
    resolvers.get('archive.zip')?.([app('Archiver', 'C:\\zip.exe')]);
    await Promise.resolve();
  });
  expect(result.current.menu?.items.map((item) => item.label)).toContain('Size');
  expect(result.current.menu?.items.map((item) => item.label)).not.toContain('archive.zip');
});
