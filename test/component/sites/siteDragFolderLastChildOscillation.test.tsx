import type { PointerEvent as ReactPointerEvent } from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, test } from 'vitest';

import { useSiteDragController } from '../../../src/features/sites/useSiteDragController.ts';
import { ROOT } from '../../../src/features/sites/siteDragModel.ts';
import type { ManagedSite } from '../../../src/shared/siteContracts.ts';
import type { SiteContainers } from '../../../src/features/sites/siteDragModel.ts';

type SiteDragController = ReturnType<typeof useSiteDragController>;
type ControllerResult = { current: SiteDragController };

const ROW_H = 38;
const GAP = 2;

function rect(top: number, bottom: number): DOMRect {
  return new DOMRect(0, top, 200, bottom - top);
}

function computeLayout(
  folderIds: readonly string[],
  expandedFolderIds: ReadonlySet<string>,
  containers: SiteContainers,
) {
  const headerRects = new Map<string, DOMRect>();
  const groupRects = new Map<string, DOMRect>();
  const siteRects = new Map<string, DOMRect>();
  let cursor = 0;
  for (const folderId of folderIds) {
    const header = rect(cursor, cursor + ROW_H);
    headerRects.set(folderId, header);
    cursor = header.bottom;
    if (expandedFolderIds.has(folderId)) {
      for (const id of containers[folderId] || []) {
        cursor += GAP;
        const childRect = rect(cursor, cursor + ROW_H);
        siteRects.set(id, childRect);
        cursor = childRect.bottom;
      }
    }
    groupRects.set(folderId, rect(header.top, cursor));
    cursor += GAP;
  }
  const rootTop = cursor;
  for (const id of containers[ROOT]) {
    const r = rect(cursor, cursor + ROW_H);
    siteRects.set(id, r);
    cursor = r.bottom + GAP;
  }
  return {
    headerRects,
    groupRects,
    siteRects,
    rootZone: rect(rootTop, Math.max(cursor, rootTop + 24)),
  };
}

function registerLiveScene(
  result: ControllerResult,
  entries: readonly ManagedSite[],
  folderIds: readonly string[],
  expandedFolderIds: ReadonlySet<string>,
) {
  const getLayout = () => computeLayout(folderIds, expandedFolderIds, result.current.containers);
  for (const folderId of folderIds) {
    act(() => {
      result.current.registerRowNode(folderId)({
        getBoundingClientRect: () => getLayout().groupRects.get(folderId) ?? rect(0, 0),
        closest: () => null,
        firstElementChild: {
          getBoundingClientRect: () => getLayout().headerRects.get(folderId) ?? rect(0, 0),
        },
      } as unknown as HTMLElement);
    });
  }
  for (const entry of entries) {
    if (entry.kind === 'folder') continue;
    act(() => {
      result.current.registerRowNode(entry.id)({
        getBoundingClientRect: () => {
          const base = getLayout().siteRects.get(entry.id);
          if (!base) return rect(0, 0);
          const shift = result.current.rowShifts.get(entry.id) ?? 0;
          return rect(base.top + shift, base.bottom + shift);
        },
        closest: () => null,
      } as unknown as HTMLElement);
    });
  }
  act(() => {
    result.current.registerRootZoneNode({
      getBoundingClientRect: () => getLayout().rootZone,
    } as unknown as HTMLElement);
  });
}

function pointerDownRow(
  result: ControllerResult,
  id: string,
  kind: 'folder' | 'site',
  clientY: number,
) {
  act(() => {
    result.current.handleRowPointerDown(
      {
        button: 0,
        pointerId: 1,
        clientX: 50,
        clientY,
        target: document.createElement('div'),
      } as unknown as ReactPointerEvent<HTMLElement>,
      id,
      kind,
    );
  });
}

function pointerMoveTo(clientY: number) {
  act(() => {
    window.dispatchEvent(
      new window.PointerEvent('pointermove', { pointerId: 1, clientX: 50, clientY }),
    );
  });
}

describe("useSiteDragController: holding the pointer still near an open folder's last child", () => {
  test('does not oscillate the folder membership frame to frame', () => {
    const entries: ManagedSite[] = [
      { id: 'open-a', kind: 'folder', parentId: null, name: 'open-a' },
      { id: 'c1', kind: 'site', parentId: 'open-a', name: 'c1' },
      { id: 'c2', kind: 'site', parentId: 'open-a', name: 'c2' },
      { id: 'drag-site', kind: 'site', parentId: null, name: 'drag-site' },
    ];
    const folderIds = ['open-a'];
    const expandedFolderIds = new Set(folderIds);
    const onApplyLayout = () => Promise.resolve({ ok: true });
    const { result } = renderHook(() =>
      useSiteDragController({ entries, expandedFolderIds, onApplyLayout }),
    );
    registerLiveScene(result, entries, folderIds, expandedFolderIds);

    const startRect = computeLayout(
      folderIds,
      expandedFolderIds,
      result.current.containers,
    ).siteRects.get('drag-site')!;
    pointerDownRow(result, 'drag-site', 'site', startRect.top + 19);

    let y = startRect.top + 19;
    while (y >= 0 && (result.current.containers['open-a'] ?? []).at(-1) !== 'drag-site') {
      y -= 1;
      pointerMoveTo(y);
    }
    expect(result.current.containers['open-a']).toEqual(['c1', 'c2', 'drag-site']);

    const snapshots: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      pointerMoveTo(y);
      snapshots.push(JSON.stringify(result.current.containers['open-a']));
    }

    expect(new Set(snapshots).size).toBe(1);
    expect(JSON.parse(snapshots[0] ?? '')).toEqual(['c1', 'c2', 'drag-site']);
  });

  test('does not flap in/out of the folder while crossing its bottom boundary', () => {
    const entries: ManagedSite[] = [
      { id: 'open-a', kind: 'folder', parentId: null, name: 'open-a' },
      { id: 'c1', kind: 'site', parentId: 'open-a', name: 'c1' },
      { id: 'c2', kind: 'site', parentId: 'open-a', name: 'c2' },
      { id: 'r-below', kind: 'site', parentId: null, name: 'r-below' },
      { id: 'drag-site', kind: 'site', parentId: null, name: 'drag-site' },
    ];
    const folderIds = ['open-a'];
    const expandedFolderIds = new Set(folderIds);
    const onApplyLayout = () => Promise.resolve({ ok: true });
    const { result } = renderHook(() =>
      useSiteDragController({ entries, expandedFolderIds, onApplyLayout }),
    );
    registerLiveScene(result, entries, folderIds, expandedFolderIds);

    const startRect = computeLayout(
      folderIds,
      expandedFolderIds,
      result.current.containers,
    ).siteRects.get('drag-site')!;
    const startY = startRect.top + 19;
    pointerDownRow(result, 'drag-site', 'site', startY);

    const membership: boolean[] = [];
    for (let y = startY; y >= 40; y -= 1) {
      pointerMoveTo(y);
      membership.push((result.current.containers['open-a'] ?? []).includes('drag-site'));
    }

    let transitions = 0;
    for (let i = 1; i < membership.length; i += 1) {
      if (membership[i] !== membership[i - 1]) transitions += 1;
    }

    expect(membership[0]).toBe(false);
    expect(membership.at(-1)).toBe(true);
    expect(transitions).toBe(1);
  });
});
