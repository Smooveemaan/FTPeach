import type { PointerEvent as ReactPointerEvent } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { useSiteDragController } from '../../../src/features/sites/useSiteDragController.ts';
import { FOLDERS, ROOT } from '../../../src/features/sites/siteDragModel.ts';
import type { SiteContainers } from '../../../src/features/sites/siteDragModel.ts';
import type { ManagedSite } from '../../../src/shared/siteContracts.ts';

type SiteDragController = ReturnType<typeof useSiteDragController>;
type ControllerResult = { current: SiteDragController };

const ROW_H = 38;
const GAP = 2;

function rect(top: number, bottom: number, left = 0, width = 200): DOMRect {
  return new DOMRect(left, top, width, bottom - top);
}

function computeLayout(
  expandedFolderIds: ReadonlySet<string>,
  containers: SiteContainers,
  collapsedRowId: string | null = null,
  rowHeight = ROW_H,
  gap = GAP,
) {
  const headerRects = new Map<string, DOMRect>();
  const groupRects = new Map<string, DOMRect>();
  const siteRects = new Map<string, DOMRect>();
  let cursor = 0;

  const walkFolder = (folderId: string) => {
    const header = rect(cursor, cursor + rowHeight);
    headerRects.set(folderId, header);
    cursor = header.bottom;
    if (expandedFolderIds.has(folderId)) {
      const children = containers[folderId] || [];
      for (const id of children) {
        if (id === collapsedRowId) continue;
        if (Object.prototype.hasOwnProperty.call(containers, id)) {
          cursor += gap;
          walkFolder(id);
        } else {
          cursor += gap;
          const r = rect(cursor, cursor + rowHeight);
          siteRects.set(id, r);
          cursor = r.bottom;
        }
      }
    }
    groupRects.set(folderId, rect(header.top, cursor));
    cursor += gap;
  };

  for (const folderId of containers[FOLDERS]) walkFolder(folderId);
  const rootTop = cursor;
  for (const id of containers[ROOT]) {
    if (id === collapsedRowId) continue;
    const r = rect(cursor, cursor + rowHeight);
    siteRects.set(id, r);
    cursor = r.bottom + gap;
  }
  const rootZone = rect(rootTop, Math.max(cursor, rootTop + 24));
  return { headerRects, groupRects, siteRects, rootZone, bottom: rootZone.bottom };
}

function collapsedRowIdFor(result: ControllerResult): string | null {
  return result.current.dropTargetFolderId && result.current.canCollapseSource
    ? result.current.activeId
    : null;
}

function registerLiveScene(
  result: ControllerResult,
  entries: readonly ManagedSite[],
  expandedFolderIds: ReadonlySet<string>,
  rowHeight = ROW_H,
  gap = GAP,
) {
  const getLayout = () =>
    computeLayout(
      expandedFolderIds,
      result.current.containers,
      collapsedRowIdFor(result),
      rowHeight,
      gap,
    );
  for (const entry of entries) {
    if (entry.kind === 'folder') {
      act(() => {
        result.current.registerRowNode(entry.id)({
          getBoundingClientRect: () => getLayout().groupRects.get(entry.id) ?? rect(0, 0),
          closest: () => null,
          firstElementChild: {
            getBoundingClientRect: () => getLayout().headerRects.get(entry.id) ?? rect(0, 0),
          },
        } as unknown as HTMLElement);
      });
    } else {
      act(() => {
        result.current.registerRowNode(entry.id)({
          getBoundingClientRect: () => {
            const base = getLayout().siteRects.get(entry.id);
            if (!base) return rect(0, 0);
            const rawScale = document.documentElement.style
              .getPropertyValue('--interface-scale')
              .trim();
            const scale = rawScale ? parseFloat(rawScale) || 1 : 1;
            const shift = (result.current.rowShifts.get(entry.id) ?? 0) * scale;
            return rect(base.top + shift, base.bottom + shift);
          },
          closest: () => null,
        } as unknown as HTMLElement);
      });
    }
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
  clientX = 50,
  target: Element = document.createElement('div'),
) {
  act(() => {
    result.current.handleRowPointerDown(
      {
        button: 0,
        pointerId: 1,
        clientX,
        clientY,
        target,
      } as unknown as ReactPointerEvent<HTMLElement>,
      id,
      kind,
    );
  });
}

function pointerMove(clientY: number, clientX = 50) {
  act(() => {
    window.dispatchEvent(
      new window.PointerEvent('pointermove', { pointerId: 1, clientX, clientY }),
    );
  });
}

function pointerUp(clientY: number, clientX = 50) {
  act(() => {
    window.dispatchEvent(new window.PointerEvent('pointerup', { pointerId: 1, clientX, clientY }));
  });
}

afterEach(() => {
  document.documentElement.style.removeProperty('--interface-scale');
  document.body.classList.remove('site-drag-active');
});

const entries: ManagedSite[] = [
  { id: 'closed-top', kind: 'folder', parentId: null, name: 'closed-top' },
  { id: 'open-first', kind: 'folder', parentId: null, name: 'open-first' },
  { id: 'a1', kind: 'site', parentId: 'open-first', name: 'a1' },
  { id: 'a2', kind: 'site', parentId: 'open-first', name: 'a2' },
  { id: 'closed-mid', kind: 'folder', parentId: null, name: 'closed-mid' },
  { id: 'open-second', kind: 'folder', parentId: null, name: 'open-second' },
  { id: 'b1', kind: 'site', parentId: 'open-second', name: 'b1' },
  { id: 'open-empty', kind: 'folder', parentId: null, name: 'open-empty' },
  { id: 'drag-site', kind: 'site', parentId: null, name: 'drag-site' },
];
const folderIds = ['closed-top', 'open-first', 'closed-mid', 'open-second', 'open-empty'];
const expandedFolderIds = new Set(['open-first', 'open-second', 'open-empty']);

function setup() {
  const onApplyLayout = vi.fn(async () => ({ ok: true }));
  const { result } = renderHook(() =>
    useSiteDragController({ entries, expandedFolderIds, onApplyLayout }),
  );
  registerLiveScene(result, entries, expandedFolderIds);
  return { result, onApplyLayout };
}

describe('useSiteDragController: pointer activation, Escape/blur rollback, and interface scale', () => {
  test('ignores button/input pointerdown and requires 4px movement before activating', () => {
    const { result } = setup();
    const layout = computeLayout(expandedFolderIds, result.current.containers);
    const startY = layout.siteRects.get('drag-site')!.top + 19;

    const btn = document.createElement('button');
    pointerDownRow(result, 'drag-site', 'site', startY, 50, btn);
    pointerMove(startY - 20);
    expect(result.current.activeId).toBeNull();

    pointerDownRow(result, 'drag-site', 'site', startY);
    pointerMove(startY - 3);
    expect(result.current.activeId).toBeNull();
    pointerMove(startY - 5);
    expect(result.current.activeId).toBe('drag-site');
    expect(document.body.classList.contains('site-drag-active')).toBe(true);

    // Escape cancels and cleans up active drag state.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(result.current.activeId).toBeNull();
    expect(document.body.classList.contains('site-drag-active')).toBe(false);
  });

  test('window blur cancels an active drag and restores pre-drag order without committing', () => {
    const rootEntries: ManagedSite[] = [
      { id: 's1', kind: 'site', parentId: null, name: 'S1' },
      { id: 's2', kind: 'site', parentId: null, name: 'S2' },
    ];
    const onApplyLayout = vi.fn(async () => ({ ok: true }));
    const { result } = renderHook(() =>
      useSiteDragController({ entries: rootEntries, expandedFolderIds: new Set(), onApplyLayout }),
    );
    registerLiveScene(result, rootEntries, new Set());

    pointerDownRow(result, 's1', 'site', 19);
    pointerMove(60);
    expect(result.current.activeId).toBe('s1');
    expect(result.current.rowShifts.get('s2')).toBe(-ROW_H);

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(result.current.activeId).toBeNull();
    expect(result.current.rowShifts.size).toBe(0);
    expect(result.current.containers[ROOT]).toEqual(['s1', 's2']);
    expect(onApplyLayout).not.toHaveBeenCalled();
  });

  test.each([1.25, 1.5])(
    'scales overlayRect and rowShifts cleanly at %dx interface scale',
    (scale) => {
      document.documentElement.style.setProperty('--interface-scale', String(scale));
      const rootEntries: ManagedSite[] = [
        { id: 's1', kind: 'site', parentId: null, name: 'S1' },
        { id: 's2', kind: 'site', parentId: null, name: 'S2' },
        { id: 's3', kind: 'site', parentId: null, name: 'S3' },
      ];
      const onApplyLayout = vi.fn(async () => ({ ok: true }));
      const rowPx = 28 * scale;
      const { result } = renderHook(() =>
        useSiteDragController({
          entries: rootEntries,
          expandedFolderIds: new Set(),
          onApplyLayout,
        }),
      );
      registerLiveScene(result, rootEntries, new Set(), rowPx, 0);

      pointerDownRow(result, 's1', 'site', rowPx * 0.5);
      pointerMove(rowPx * 1.6);

      expect(result.current.overlayRect?.height).toBeCloseTo(28, 3);
      expect(result.current.rowShifts.get('s2')).toBeCloseTo(-28, 3);

      // Moving down past s3's midpoint still uses untransformed rects accurately.
      pointerMove(rowPx * 2.6);
      expect(result.current.rowShifts.get('s3')).toBeCloseTo(-28, 3);

      pointerUp(rowPx * 2.6);
      expect(result.current.containers[ROOT]).toEqual(['s2', 's3', 's1']);
    },
  );
});

describe('useSiteDragController: dragging a bookmark across every folder arrangement', () => {
  test.each([
    ['closed-top', 'closed folder at the top of the list'],
    ['open-first', 'open folder right below a closed one'],
    ['closed-mid', 'closed folder sandwiched between two open folders'],
    ['open-second', 'open folder right below a closed one, with one child'],
    ['open-empty', 'empty open folder at the bottom of the list'],
  ])('hovering %s (%s) highlights it and does not live-project the site', (folderId) => {
    const { result } = setup();
    const layout = computeLayout(expandedFolderIds, result.current.containers);
    const startY = layout.siteRects.get('drag-site')!.top + 19;
    const header = layout.headerRects.get(folderId)!;
    const before = JSON.stringify(result.current.containers);

    pointerDownRow(result, 'drag-site', 'site', startY);
    pointerMove(header.top + 19);

    expect(result.current.dropTargetFolderId).toBe(folderId);
    expect(JSON.stringify(result.current.containers)).toBe(before);

    act(() => result.current.handleDragCancel());
  });

  test.each([['closed-top'], ['open-first'], ['closed-mid'], ['open-second'], ['open-empty']])(
    'dropping while %s is highlighted appends the site to the end of its list',
    (folderId) => {
      const { result } = setup();
      const layout = computeLayout(expandedFolderIds, result.current.containers);
      const startY = layout.siteRects.get('drag-site')!.top + 19;
      const header = layout.headerRects.get(folderId)!;
      const before = result.current.containers[folderId] || [];

      pointerDownRow(result, 'drag-site', 'site', startY);
      pointerMove(header.top + 19);
      pointerUp(header.top + 19);

      expect(result.current.containers[folderId]).toEqual([...before, 'drag-site']);
    },
  );

  test('dragging down into an open folder still allows precise positioning among its children', () => {
    const { result } = setup();
    const layout = computeLayout(expandedFolderIds, result.current.containers);
    const startY = layout.siteRects.get('drag-site')!.top + 19;
    pointerDownRow(result, 'drag-site', 'site', startY);

    for (let y = 19; y <= 130; y += 2) {
      pointerMove(y);
    }
    expect(result.current.containers['open-first']).toContain('drag-site');
    expect(result.current.containers['open-first']).not.toEqual(['a1', 'a2']);
  });

  test.each([
    ['downward', 10, 380, 2],
    ['upward', 380, 10, -2],
  ])('a full %s sweep never loses or duplicates any site', (_direction, from, to, step) => {
    const { result } = setup();
    const layout = computeLayout(expandedFolderIds, result.current.containers);
    const startY = layout.siteRects.get('drag-site')!.top + 19;
    pointerDownRow(result, 'drag-site', 'site', startY);

    for (let y = from; step > 0 ? y <= to : y >= to; y += step) {
      pointerMove(y);
    }

    const allSiteIds = entries.filter((e) => e.kind === 'site').map((e) => e.id);
    const placed = [
      ...result.current.containers[ROOT],
      ...folderIds.flatMap((id) => result.current.containers[id] || []),
    ];
    expect([...placed].sort()).toEqual([...allSiteIds].sort());
  });
});

describe('useSiteDragController: reaching the exact end of an open folder and same-container midpoint shifts', () => {
  test('dragging up from below lands after c2 in its lower half, or above c2 past its midpoint', () => {
    const list: ManagedSite[] = [
      { id: 'open-a', kind: 'folder', parentId: null, name: 'open-a' },
      { id: 'c1', kind: 'site', parentId: 'open-a', name: 'c1' },
      { id: 'c2', kind: 'site', parentId: 'open-a', name: 'c2' },
      { id: 'drag-site', kind: 'site', parentId: null, name: 'drag-site' },
    ];
    const expanded = new Set(['open-a']);
    const onApplyLayout = vi.fn(async () => ({ ok: true }));
    const { result } = renderHook(() =>
      useSiteDragController({ entries: list, expandedFolderIds: expanded, onApplyLayout }),
    );
    registerLiveScene(result, list, expanded);

    const layout = computeLayout(expanded, result.current.containers);
    const startY = layout.siteRects.get('drag-site')!.top + 19;
    const c2Rect = layout.siteRects.get('c2')!;

    // Drop in c2's lower half -> lands after c2 without shifting c2.
    pointerDownRow(result, 'drag-site', 'site', startY);
    pointerMove(c2Rect.bottom - 5);
    expect(result.current.containers['open-a']).toEqual(['c1', 'c2', 'drag-site']);
    expect(result.current.rowShifts.size).toBe(0);
    pointerUp(c2Rect.bottom - 5);
    expect(result.current.containers['open-a']).toEqual(['c1', 'c2', 'drag-site']);

    // Drag up past c2's midpoint -> c2 shifts down and drop lands above c2.
    const layout2 = computeLayout(expanded, result.current.containers);
    const dragY = layout2.siteRects.get('drag-site')!.top + 19;
    pointerDownRow(result, 'drag-site', 'site', dragY);
    pointerMove(c2Rect.top + 5);
    expect(result.current.rowShifts.get('c2')).toBe(ROW_H);
    pointerUp(c2Rect.top + 5);
    expect(result.current.containers['open-a']).toEqual(['c1', 'drag-site', 'c2']);
  });

  test.each([
    ['down', 'site-a', 19, 65, ['site-b', 'site-a', 'site-c']],
    ['up', 'site-c', 99, 50, ['site-a', 'site-c', 'site-b']],
  ])(
    'reordering %s within one list shifts the crossed sibling and commits on drop',
    (_direction, activeId, startY, targetY, expected) => {
      const rootEntries: ManagedSite[] = [
        { id: 'site-a', kind: 'site', parentId: null, name: 'Alpha' },
        { id: 'site-b', kind: 'site', parentId: null, name: 'Beta' },
        { id: 'site-c', kind: 'site', parentId: null, name: 'Gamma' },
      ];
      const onApplyLayout = vi.fn(async () => ({ ok: true }));
      const { result } = renderHook(() =>
        useSiteDragController({
          entries: rootEntries,
          expandedFolderIds: new Set(),
          onApplyLayout,
        }),
      );
      registerLiveScene(result, rootEntries, new Set());

      pointerDownRow(result, activeId, 'site', startY);
      pointerMove(targetY);
      expect(result.current.rowShifts.has('site-b')).toBe(true);
      pointerUp(targetY);

      expect(result.current.containers[ROOT]).toEqual(expected);
    },
  );
});

describe('useSiteDragController: bottom edge of a scrolled list and sort-mode reparenting', () => {
  const rootEntries: ManagedSite[] = ['a', 'b', 'c', 'd', 'e'].map((id) => ({
    id: `site-${id}`,
    kind: 'site',
    parentId: null,
    name: id,
  }));

  function dropInBottomEdge(rootZone: DOMRect, dropY: number, rowStep = 40) {
    const onApplyLayout = vi.fn(async () => ({ ok: true }));
    const { result } = renderHook(() =>
      useSiteDragController({ entries: rootEntries, expandedFolderIds: new Set(), onApplyLayout }),
    );
    const list = {
      getBoundingClientRect: () => rect(0, 200),
      querySelector: () => ({ getBoundingClientRect: () => rootZone }),
      scrollHeight: rootZone.height,
      clientHeight: 200,
      scrollTop: 0,
    };
    rootEntries.forEach((entry, index) => {
      act(() => {
        result.current.registerRowNode(entry.id)({
          getBoundingClientRect: () => {
            const top = index * rowStep;
            const shift = result.current.rowShifts.get(entry.id) ?? 0;
            return rect(top + shift, top + rowStep - 2 + shift);
          },
          closest: () => list,
        } as unknown as HTMLElement);
      });
    });
    act(() => {
      result.current.registerRootZoneNode({
        getBoundingClientRect: () => rootZone,
      } as unknown as HTMLElement);
    });

    pointerDownRow(result, 'site-a', 'site', 15);
    pointerMove(dropY);
    pointerUp(dropY);
    return result.current.containers[ROOT];
  }

  test('mid-scroll, a drop near the viewport bottom lands on the row under the pointer, not past unseen rows', () => {
    // Each row is 70px tall so site-c is at 140..208 (mid=174), site-d/e are below viewport (200px).
    expect(dropInBottomEdge(rect(0, 360), 190, 70)).toEqual([
      'site-b',
      'site-c',
      'site-a',
      'site-d',
      'site-e',
    ]);
  });

  test('when the end of the list is visible, upper half of last row lands before it and tail below it lands at the very end', () => {
    // 5 rows * 32px = 160px, rootZone extends to 196px (bottom visible in 200px viewport).
    // site-e is 128..158 (mid=143). Upper half y=134 lands BEFORE site-e (not overridden by root-end).
    expect(dropInBottomEdge(rect(0, 196), 134, 32)).toEqual([
      'site-b',
      'site-c',
      'site-d',
      'site-a',
      'site-e',
    ]);
    // Tail below site-e (y=175) lands at the very end.
    expect(dropInBottomEdge(rect(0, 196), 175, 32)).toEqual([
      'site-b',
      'site-c',
      'site-d',
      'site-e',
      'site-a',
    ]);
  });

  test('in Name/Protocol sort mode (reorderEnabled=false), multi-drag reparents to folder and back to root preserving manual order', async () => {
    const manualEntries: ManagedSite[] = [
      { id: 'f1', kind: 'folder', parentId: null, name: 'Work' },
      { id: 'z', kind: 'site', parentId: null, name: 'Zeta' },
      { id: 'a', kind: 'site', parentId: null, name: 'Alpha' },
      { id: 'in-f1', kind: 'site', parentId: 'f1', name: 'Inside' },
    ];
    const sortedEntries: ManagedSite[] = [
      manualEntries[0]!,
      manualEntries[3]!,
      manualEntries[2]!,
      manualEntries[1]!,
    ];
    const onApplyLayout = vi.fn(async () => ({ ok: true }));
    const expanded = new Set(['f1']);
    const { result, rerender } = renderHook(
      ({ entries: list, manual, selected }) =>
        useSiteDragController({
          entries: list,
          manualEntries: manual,
          reorderEnabled: false,
          selectedIds: selected,
          expandedFolderIds: expanded,
          onApplyLayout,
        }),
      {
        initialProps: {
          entries: sortedEntries,
          manual: manualEntries,
          selected: new Set(['a', 'z']),
        },
      },
    );
    registerLiveScene(result, sortedEntries, expanded);

    const layout = computeLayout(expanded, result.current.containers);
    const aY = layout.siteRects.get('a')!.top + 19;
    const f1Y = layout.headerRects.get('f1')!.top + 19;
    pointerDownRow(result, 'a', 'site', aY);
    pointerMove(f1Y);
    expect(result.current.dropTargetFolderId).toBe('f1');
    expect(result.current.rowShifts.size).toBe(0);
    pointerUp(f1Y);

    await waitFor(() => expect(onApplyLayout).toHaveBeenCalledTimes(1));
    // Preserves manual order [f1, z, a, in-f1] rather than overwriting with sorted order.
    expect(onApplyLayout).toHaveBeenLastCalledWith([
      { id: 'f1', parentId: null },
      { id: 'z', parentId: 'f1' },
      { id: 'a', parentId: 'f1' },
      { id: 'in-f1', parentId: 'f1' },
    ]);

    // Dragging an item from f1 onto RootDropZone moves it back to root.
    const nextManual = manualEntries.map((e) =>
      e.id === 'a' || e.id === 'z' ? { ...e, parentId: 'f1' } : e,
    );
    const nextSorted = [nextManual[0]!, nextManual[2]!, nextManual[3]!, nextManual[1]!];
    rerender({ entries: nextSorted, manual: nextManual, selected: new Set(['in-f1']) });
    registerLiveScene(result, nextSorted, expanded);
    const layout2 = computeLayout(expanded, result.current.containers);
    pointerDownRow(result, 'in-f1', 'site', layout2.siteRects.get('in-f1')!.top + 19);
    pointerMove(layout2.rootZone.top + 12);
    expect(result.current.dropTargetRoot).toBe(true);
    pointerUp(layout2.rootZone.top + 12);

    await waitFor(() => expect(onApplyLayout).toHaveBeenCalledTimes(2));
    expect(onApplyLayout).toHaveBeenLastCalledWith(
      expect.arrayContaining([{ id: 'in-f1', parentId: null }]),
    );
  });

  test('suppresses the trailing click after an activated drag, allows click after <4px tap, and auto-scrolls near edges', () => {
    const scrollEntries: ManagedSite[] = [
      { id: 's1', kind: 'site', parentId: null, name: 'S1' },
      { id: 's2', kind: 'site', parentId: null, name: 'S2' },
    ];
    let rafCallback: FrameRequestCallback | null = null;
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = vi.fn((cb) => {
      rafCallback = cb;
      return 1;
    });
    window.cancelAnimationFrame = vi.fn();
    try {
      const { result } = renderHook(() =>
        useSiteDragController({
          entries: scrollEntries,
          expandedFolderIds: new Set(),
          onApplyLayout: async () => ({ ok: true }),
        }),
      );
      const list = {
        getBoundingClientRect: () => rect(0, 100),
        querySelector: () => ({ getBoundingClientRect: () => rect(0, 300) }),
        scrollHeight: 300,
        clientHeight: 100,
        scrollTop: 0,
      };
      scrollEntries.forEach((entry, i) => {
        act(() => {
          result.current.registerRowNode(entry.id)({
            getBoundingClientRect: () => rect(i * 28, (i + 1) * 28),
            closest: () => list,
          } as unknown as HTMLElement);
        });
      });

      // 1) <4px tap does NOT suppress click.
      const clickSpy = vi.fn();
      window.addEventListener('click', clickSpy);
      pointerDownRow(result, 's1', 'site', 14);
      pointerMove(16);
      pointerUp(16);
      window.dispatchEvent(new MouseEvent('click', { cancelable: true }));
      expect(clickSpy).toHaveBeenCalledTimes(1);

      // 2) Activated drag auto-scrolls near bottom edge and suppresses the trailing click on drop.
      pointerDownRow(result, 's1', 'site', 14);
      pointerMove(92);
      expect(result.current.activeId).toBe('s1');
      act(() => rafCallback?.(16));
      expect(list.scrollTop).toBeGreaterThan(0);

      pointerUp(92);
      const blockedClick = new MouseEvent('click', { cancelable: true });
      window.dispatchEvent(blockedClick);
      expect(blockedClick.defaultPrevented).toBe(true);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      window.removeEventListener('click', clickSpy);
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
    }
  });
});

describe('useSiteDragController: synchronous scope switch (BMH-25)', () => {
  test('switching managerScope updates localEntries, entriesById, and containers synchronously on the same render', () => {
    const bookmarkEntries: ManagedSite[] = [
      { id: 'b1', kind: 'site', parentId: null, name: 'Server 1' },
    ];
    const localPathEntries: ManagedSite[] = [
      { id: 'l1', kind: 'local', parentId: null, name: 'Workspace', localPath: 'C:\\Work' },
    ];
    const observedSnapshots: Array<{ scope: string; ids: string[] }> = [];
    const { rerender } = renderHook(
      ({ scope, list }) => {
        const controller = useSiteDragController({
          entries: list,
          managerScope: scope,
          onApplyLayout: async () => ({ ok: true }),
        });
        observedSnapshots.push({
          scope,
          ids: [...controller.entriesById.keys()],
        });
        return controller;
      },
      { initialProps: { scope: 'bookmarks' as 'bookmarks' | 'localPaths', list: bookmarkEntries } },
    );

    rerender({ scope: 'localPaths' as const, list: localPathEntries });

    // On the first render for localPaths, entriesById must never contain stale bookmark ids.
    const localRenders = observedSnapshots.filter((s) => s.scope === 'localPaths');
    expect(localRenders.length).toBeGreaterThan(0);
    for (const snap of localRenders) {
      expect(snap.ids).toEqual(['l1']);
    }
  });
});

describe('useSiteDragController: layout saves in flight and failed persistence', () => {
  const rootEntries: ManagedSite[] = ['a', 'b', 'c'].map((id) => ({
    id: `site-${id}`,
    kind: 'site',
    parentId: null,
    name: id,
  }));
  type LayoutResult = { ok: boolean; error?: string };

  function deferredApply() {
    const pending: ((_result: LayoutResult) => void)[] = [];
    const onApplyLayout = vi.fn(
      () => new Promise<LayoutResult>((resolve) => pending.push(resolve)),
    );
    return { onApplyLayout, pending };
  }

  test('rapid moves save one at a time and skip an order a newer one replaces', async () => {
    const { onApplyLayout, pending } = deferredApply();
    const { result } = renderHook(() =>
      useSiteDragController({ entries: rootEntries, onApplyLayout }),
    );

    act(() => void result.current.moveEntryBy('site-a', 'site', 1));
    await waitFor(() => expect(onApplyLayout).toHaveBeenCalledTimes(1));
    act(() => void result.current.moveEntryBy('site-a', 'site', 1));
    act(() => void result.current.moveEntryBy('site-c', 'site', -1));
    act(() => void result.current.moveEntryBy('site-c', 'site', 1));
    expect(result.current.containers[ROOT]).toEqual(['site-b', 'site-c', 'site-a']);

    await act(async () => {
      pending[0]?.({ ok: true });
      await Promise.resolve();
    });
    await waitFor(() => expect(onApplyLayout).toHaveBeenCalledTimes(2));
    expect(onApplyLayout).toHaveBeenLastCalledWith([
      { id: 'site-b', parentId: null },
      { id: 'site-c', parentId: null },
      { id: 'site-a', parentId: null },
    ]);
    await act(async () => {
      pending[1]?.({ ok: true });
      await Promise.resolve();
    });
    expect(onApplyLayout).toHaveBeenCalledTimes(2);
  });

  test('a failed save rolls back to the last saved order and reports the error', async () => {
    const { onApplyLayout, pending } = deferredApply();
    const onCommitError = vi.fn();
    const { result } = renderHook(() =>
      useSiteDragController({ entries: rootEntries, onApplyLayout, onCommitError }),
    );

    act(() => void result.current.moveEntryBy('site-a', 'site', 1));
    await waitFor(() => expect(onApplyLayout).toHaveBeenCalledTimes(1));
    await act(async () => {
      pending[0]?.({ ok: true });
      await Promise.resolve();
    });
    act(() => void result.current.moveEntryBy('site-a', 'site', 1));
    await waitFor(() => expect(onApplyLayout).toHaveBeenCalledTimes(2));
    await act(async () => {
      pending[1]?.({ ok: false, error: 'Layout failed' });
      await Promise.resolve();
    });

    await waitFor(() => expect(onCommitError).toHaveBeenCalledWith('Layout failed'));
    expect(result.current.containers[ROOT]).toEqual(['site-b', 'site-a', 'site-c']);
  });

  test('a list refreshed mid-drag is applied once the drag cancels', () => {
    const onApplyLayout = () => Promise.resolve({ ok: true });
    const { result, rerender } = renderHook(
      ({ entries: list }) =>
        useSiteDragController({ entries: list, expandedFolderIds: new Set(), onApplyLayout }),
      { initialProps: { entries: rootEntries } },
    );
    registerLiveScene(result, rootEntries, new Set());
    const refreshed: ManagedSite[] = [
      ...rootEntries,
      { id: 'site-d', kind: 'site', parentId: null, name: 'd' },
    ];

    pointerDownRow(result, 'site-a', 'site', 19);
    pointerMove(30);
    rerender({ entries: refreshed });
    expect(result.current.containers[ROOT]).toEqual(['site-a', 'site-b', 'site-c']);

    act(() => result.current.handleDragCancel());
    expect(result.current.containers[ROOT]).toEqual(['site-a', 'site-b', 'site-c', 'site-d']);
  });
});

describe('useSiteDragController: empty subfolder stability, auto-expand, folder swaps, and multi-drag', () => {
  test('hovering a collapsed non-empty folder auto-expands after 500ms, cancels on leave, and skips empty folders', () => {
    vi.useFakeTimers();
    try {
      const hoverEntries: ManagedSite[] = [
        { id: 'closed-full', kind: 'folder', parentId: null, name: 'Closed Full' },
        { id: 'c1', kind: 'site', parentId: 'closed-full', name: 'Child 1' },
        { id: 'closed-empty', kind: 'folder', parentId: null, name: 'Closed Empty' },
        { id: 'drag-site', kind: 'site', parentId: null, name: 'Drag Me' },
      ];
      const onExpandFolder = vi.fn();
      const { result } = renderHook(() =>
        useSiteDragController({
          entries: hoverEntries,
          expandedFolderIds: new Set(),
          onExpandFolder,
          onApplyLayout: async () => ({ ok: true }),
        }),
      );
      registerLiveScene(result, hoverEntries, new Set());
      const layout = computeLayout(new Set(), result.current.containers);

      pointerDownRow(result, 'drag-site', 'site', layout.siteRects.get('drag-site')!.top + 19);

      // Empty folder never triggers hover auto-expand.
      pointerMove(layout.headerRects.get('closed-empty')!.top + 19);
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(onExpandFolder).not.toHaveBeenCalled();

      // Leaving non-empty collapsed folder before 500ms cancels expansion.
      pointerMove(layout.headerRects.get('closed-full')!.top + 19);
      act(() => {
        vi.advanceTimersByTime(450);
      });
      expect(onExpandFolder).not.toHaveBeenCalled();
      pointerMove(layout.siteRects.get('drag-site')!.top + 19);
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(onExpandFolder).not.toHaveBeenCalled();

      // Holding over closed-full for 500ms triggers onExpandFolder once.
      pointerMove(layout.headerRects.get('closed-full')!.top + 19);
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(onExpandFolder).toHaveBeenCalledTimes(1);
      expect(onExpandFolder).toHaveBeenCalledWith('closed-full');
    } finally {
      vi.useRealTimers();
    }
  });

  test('multi-drag collapses companions into a live-shifting slot, expands contiguously on drop, and rolls back on cancel/in-place', () => {
    const multiEntries: ManagedSite[] = [
      { id: 'target', kind: 'folder', parentId: null, name: 'Target' },
      { id: 's1', kind: 'site', parentId: null, name: 'S1' },
      { id: 's2', kind: 'site', parentId: null, name: 'S2' },
      { id: 's3', kind: 'site', parentId: null, name: 'S3' },
      { id: 's4', kind: 'site', parentId: null, name: 'S4' },
    ];
    const onExpandFolder = vi.fn();
    const onApplyLayout = vi.fn(async () => ({ ok: true }));
    const { result } = renderHook(() =>
      useSiteDragController({
        entries: multiEntries,
        selectedIds: new Set(['s1', 's3']),
        expandedFolderIds: new Set(),
        onExpandFolder,
        onApplyLayout,
      }),
    );
    registerLiveScene(result, multiEntries, new Set(), 28, 0);

    // 1. Cancel restores non-contiguous order without committing.
    pointerDownRow(result, 's1', 'site', 42);
    pointerMove(60);
    expect(result.current.activeDragIds).toEqual(['s1', 's3']);
    expect(result.current.containers[ROOT]).toEqual(['s1', 's2', 's4']);
    act(() => result.current.handleDragCancel());
    expect(result.current.containers[ROOT]).toEqual(['s1', 's2', 's3', 's4']);
    expect(onApplyLayout).not.toHaveBeenCalled();

    // 2. Multi-drag [s1, s3] past s4 -> shifts s2, s4 up and lands [s2, s4, s1, s3].
    pointerDownRow(result, 's1', 'site', 42);
    pointerMove(100);
    pointerUp(100);
    expect(result.current.containers[ROOT]).toEqual(['s2', 's4', 's1', 's3']);

    // 3. Multi-drag [s1, s3] onto collapsed folder "target" -> appends both and expands target.
    const layout = computeLayout(new Set(), result.current.containers, null, 28, 0);
    pointerDownRow(result, 's1', 'site', layout.siteRects.get('s1')!.top + 14);
    pointerMove(14);
    expect(result.current.dropTargetFolderId).toBe('target');
    pointerUp(14);
    expect(result.current.containers['target']).toEqual(['s1', 's3']);
    expect(result.current.containers[ROOT]).toEqual(['s2', 's4']);
    expect(onExpandFolder).toHaveBeenCalledWith('target');
  });

  test('multi-drag grabbing a non-first selected row keeps overlayRect anchored to the grabbed row top', () => {
    const multiEntries: ManagedSite[] = [
      { id: 's1', kind: 'site', parentId: null, name: 'S1' },
      { id: 's2', kind: 'site', parentId: null, name: 'S2' },
      { id: 's3', kind: 'site', parentId: null, name: 'S3' },
    ];
    const { result } = renderHook(() =>
      useSiteDragController({
        entries: multiEntries,
        selectedIds: new Set(['s1', 's3']),
        expandedFolderIds: new Set(),
        onApplyLayout: async () => ({ ok: true }),
      }),
    );
    registerLiveScene(result, multiEntries, new Set(), 28, 0);
    const overlayEl = document.createElement('div');
    act(() => result.current.registerOverlayNode(overlayEl));

    // s3 starts at top=56 (center=70); s1 sits above it at 0..28 and collapses on activation.
    pointerDownRow(result, 's3', 'site', 70);
    pointerMove(75);
    // Overlay top anchors at 56 and translates by +5px (effective top=61),
    // NOT shifted up by s1's collapsed height (33).
    expect(result.current.overlayRect?.top).toBe(56);
    expect(overlayEl.style.transform).toBe('translate3d(0px, 5px, 0px)');
    act(() => result.current.handleDragCancel());
  });

  test('folder drag uses live expanded rect for nesting, swaps siblings on far-edge crossing, and respects 4-level max depth', () => {
    const folderEntries: ManagedSite[] = [
      { id: 'f-second', kind: 'folder', name: 'Second', parentId: null },
      { id: 's-1', kind: 'site', name: 'WebDAV 1', parentId: 'f-second' },
      { id: 'f-testing', kind: 'folder', name: 'Testing', parentId: null },
      { id: 'f-first', kind: 'folder', name: 'First', parentId: null },
      { id: 'd1', kind: 'folder', name: 'Depth 1', parentId: null },
      { id: 'd2', kind: 'folder', name: 'Depth 2', parentId: 'd1' },
      { id: 'd3', kind: 'folder', name: 'Depth 3', parentId: 'd2' },
      { id: 'd4', kind: 'folder', name: 'Depth 4', parentId: 'd3' },
    ];
    const expanded = new Set(['f-second', 'd1', 'd2', 'd3']);
    const onApplyLayout = vi.fn(async () => ({ ok: true as const }));
    const { result } = renderHook(() =>
      useSiteDragController({ entries: folderEntries, expandedFolderIds: expanded, onApplyLayout }),
    );
    registerLiveScene(result, folderEntries, expanded, 28, 0);

    // f-second group is 0..56 (header 0..28 + s-1 28..56), f-testing is 56..84, f-first is 84..112.
    pointerDownRow(result, 'f-first', 'folder', 98);

    // Hovering f-testing middle (y=70) highlights f-testing for nesting without swapping.
    pointerMove(70);
    expect(result.current.dropTargetFolderId).toBe('f-testing');
    expect(result.current.containers[FOLDERS]).toEqual(['f-second', 'f-testing', 'f-first', 'd1']);

    // Crossing f-testing's top edge (y=58) swaps f-first above f-testing live.
    pointerMove(58);
    expect(result.current.dropTargetFolderId).toBeNull();
    expect(result.current.containers[FOLDERS]).toEqual(['f-second', 'f-first', 'f-testing', 'd1']);

    // Staying at y=58 is now inside f-first's own placeholder -> zero oscillation.
    pointerMove(58);
    expect(result.current.dropTargetFolderId).toBeNull();
    expect(result.current.containers[FOLDERS]).toEqual(['f-second', 'f-first', 'f-testing', 'd1']);

    // Hovering f-second's expanded child area (y=40) highlights f-second for nesting.
    pointerMove(40);
    expect(result.current.dropTargetFolderId).toBe('f-second');

    // Hovering depth-4 folder (d4) must NOT highlight it (nesting would exceed MAX_FOLDER_DEPTH=4).
    const layoutNow = computeLayout(expanded, result.current.containers, null, 28, 0);
    const d4Rect = layoutNow.headerRects.get('d4')!;
    pointerMove(d4Rect.top + 14);
    expect(result.current.dropTargetFolderId).not.toBe('d4');

    // Moving back to f-first's slot (y=70) and dropping commits [f-second, f-first, f-testing, d1].
    pointerMove(70);
    pointerUp(70);
    expect(result.current.containers[FOLDERS]).toEqual(['f-second', 'f-first', 'f-testing', 'd1']);
  });

  test('multi-drag rejects companion folder that collides with a sibling name in destination folder', () => {
    const dupEntries: ManagedSite[] = [
      { id: 'f-parent', kind: 'folder', name: 'Parent', parentId: null },
      { id: 'f-dup-in-parent', kind: 'folder', name: 'Logs', parentId: 'f-parent' },
      { id: 's-1', kind: 'site', name: 'S1', parentId: 'f-parent' },
      { id: 's-2', kind: 'site', name: 'S2', parentId: 'f-parent' },
      { id: 'f-dup-at-root', kind: 'folder', name: 'Logs', parentId: null },
    ];
    const expanded = new Set(['f-parent']);
    const onApplyLayout = vi.fn(async () => ({ ok: true as const }));
    const { result } = renderHook(() =>
      useSiteDragController({
        entries: dupEntries,
        selectedIds: new Set(['s-1', 'f-dup-at-root']),
        expandedFolderIds: expanded,
        onApplyLayout,
      }),
    );
    registerLiveScene(result, dupEntries, expanded, 28, 0);

    // s-1 is at 56..84, s-2 is at 84..112.
    pointerDownRow(result, 's-1', 'site', 70);
    pointerMove(100);
    pointerUp(100);

    expect(onApplyLayout).not.toHaveBeenCalled();
    expect(result.current.containers[FOLDERS]).toEqual(['f-parent', 'f-dup-at-root']);
    expect(result.current.containers['f-parent']).toEqual(['f-dup-in-parent', 's-1', 's-2']);
  });

  test('clamps drag overlay top within the list scroll container bounds for both folders and sites', () => {
    const entries: ManagedSite[] = [
      { id: 'f1', kind: 'folder', name: 'Testing', parentId: null },
      { id: 's1', kind: 'site', name: 'WebDAV', parentId: null },
    ];
    const { result } = renderHook(() =>
      useSiteDragController({
        entries,
        expandedFolderIds: new Set(),
        onApplyLayout: async () => ({ ok: true as const }),
      }),
    );

    const listEl = {
      getBoundingClientRect: () => rect(100, 300, 0, 200),
      querySelector: () => null,
      scrollHeight: 200,
      clientHeight: 200,
      scrollTop: 0,
    } as unknown as HTMLElement;

    const overlayEl = document.createElement('div');
    act(() => {
      result.current.registerOverlayNode(overlayEl);
      result.current.registerRowNode('f1')({
        getBoundingClientRect: () => rect(120, 148, 0, 200),
        closest: () => listEl,
        firstElementChild: { getBoundingClientRect: () => rect(120, 148, 0, 200) },
      } as unknown as HTMLElement);
      result.current.registerRowNode('s1')({
        getBoundingClientRect: () => rect(148, 176, 0, 200),
        closest: () => listEl,
      } as unknown as HTMLElement);
      result.current.registerRootZoneNode({
        getBoundingClientRect: () => rect(148, 300, 0, 200),
      } as unknown as HTMLElement);
    });

    // Folder starts at top=120; dragging far above clamps effective top to 100 (offset -20).
    pointerDownRow(result, 'f1', 'folder', 134);
    pointerMove(10);
    expect(result.current.overlayRect?.top).toBe(120);
    expect(overlayEl.style.transform).toBe('translate3d(0px, -20px, 0px)');
    // Dragging far below clamps effective top to 300 - 28 = 272 (offset +152).
    pointerMove(500);
    expect(overlayEl.style.transform).toBe('translate3d(0px, 152px, 0px)');
    act(() => result.current.handleDragCancel());

    // Site starts at top=148; dragging far above/below clamps effective top to [100, 272].
    pointerDownRow(result, 's1', 'site', 162);
    pointerMove(-50);
    expect(result.current.overlayRect?.top).toBe(148);
    expect(overlayEl.style.transform).toBe('translate3d(0px, -48px, 0px)');
    pointerMove(600);
    expect(overlayEl.style.transform).toBe('translate3d(0px, 124px, 0px)');
    act(() => result.current.handleDragCancel());
  });

  test('nested folder can be placed between root folders and never highlights the root bookmark zone in manual mode', () => {
    const entries: ManagedSite[] = [
      { id: 'f-123', kind: 'folder', name: '123', parentId: null },
      { id: 'f-1234', kind: 'folder', name: '1234', parentId: null },
      { id: 'f-12345', kind: 'folder', name: '12345', parentId: 'f-1234' },
      { id: 's-root', kind: 'site', name: 'WebDAV', parentId: null },
    ];
    const expanded = new Set(['f-1234']);
    const onApplyLayout = vi.fn(async () => ({ ok: true as const }));
    const { result } = renderHook(() =>
      useSiteDragController({ entries, expandedFolderIds: expanded, onApplyLayout }),
    );
    registerLiveScene(result, entries, expanded, 28, 0);

    // f-123: 0..28, f-1234: 28..84 (header 28..56, f-12345 56..84), s-root: 84..112.
    // 1. Drag nested f-12345 up to the top edge of f-1234 (y=30) -> lands between f-123 and f-1234.
    pointerDownRow(result, 'f-12345', 'folder', 70);
    pointerMove(30);
    expect(result.current.containers[FOLDERS]).toEqual(['f-123', 'f-12345', 'f-1234']);
    expect(result.current.containers['f-1234']).toEqual([]);
    expect(result.current.dropTargetFolderId).toBeNull();
    expect(result.current.dropTargetRoot).toBe(false);
    act(() => result.current.handleDragCancel());

    // 2. Drag nested f-12345 down over root bookmarks (y=98) -> moves live to end of FOLDERS
    //    without ever highlighting RootDropZone as if it were a bookmark.
    pointerDownRow(result, 'f-12345', 'folder', 70);
    pointerMove(98);
    expect(result.current.containers[FOLDERS]).toEqual(['f-123', 'f-1234', 'f-12345']);
    expect(result.current.containers['f-1234']).toEqual([]);
    expect(result.current.dropTargetRoot).toBe(false);
    pointerUp(98);
    expect(result.current.containers[FOLDERS]).toEqual(['f-123', 'f-1234', 'f-12345']);
  });

  test('animates displaced folders and sites via FLIP without double-animating children, cancels on drop, and stays instant under reduced motion', () => {
    const entries: ManagedSite[] = [
      { id: 'f1', kind: 'folder', name: 'Folder 1', parentId: null },
      { id: 'c1', kind: 'site', name: 'Child 1', parentId: 'f1' },
      { id: 'f2', kind: 'folder', name: 'Folder 2', parentId: null },
      { id: 's1', kind: 'site', name: 'Site 1', parentId: null },
      { id: 's2', kind: 'site', name: 'Site 2', parentId: null },
      { id: 's3', kind: 'site', name: 'Site 3', parentId: null },
    ];
    const expanded = new Set(['f1']);
    const animateCalls = new Map<
      string,
      Array<{ keyframes: Keyframe[]; cancel: ReturnType<typeof vi.fn> }>
    >();
    const makeAnimate = (id: string) =>
      vi.fn((keyframes: Keyframe[]) => {
        const cancel = vi.fn();
        const entry = { keyframes, cancel };
        const list = animateCalls.get(id) ?? [];
        list.push(entry);
        animateCalls.set(id, list);
        return { cancel, onfinish: null, oncancel: null } as unknown as Animation;
      });

    const originalMatchMedia = window.matchMedia;
    let reducedMotion = false;
    window.matchMedia = vi.fn((query: string) => ({
      matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;

    try {
      const { result } = renderHook(() =>
        useSiteDragController({
          entries,
          expandedFolderIds: expanded,
          onApplyLayout: async () => ({ ok: true as const }),
        }),
      );
      const getLayout = () =>
        computeLayout(expanded, result.current.containers, collapsedRowIdFor(result), 28, 0);

      for (const entry of entries) {
        const animate = makeAnimate(entry.id);
        act(() => {
          if (entry.kind === 'folder') {
            result.current.registerRowNode(entry.id)({
              getBoundingClientRect: () => getLayout().groupRects.get(entry.id) ?? rect(0, 0),
              closest: () => null,
              firstElementChild: {
                getBoundingClientRect: () => getLayout().headerRects.get(entry.id) ?? rect(0, 0),
              },
              animate,
            } as unknown as HTMLElement);
          } else {
            result.current.registerRowNode(entry.id)({
              getBoundingClientRect: () => {
                const base = getLayout().siteRects.get(entry.id);
                if (!base) return rect(0, 0);
                const shift = result.current.rowShifts.get(entry.id) ?? 0;
                return rect(base.top + shift, base.bottom + shift);
              },
              closest: () => null,
              animate,
            } as unknown as HTMLElement);
          }
        });
      }
      act(() => {
        result.current.registerRootZoneNode({
          getBoundingClientRect: () => getLayout().rootZone,
        } as unknown as HTMLElement);
      });

      // 1. Swapping f2 above expanded f1 (0..56) animates f1 by -28px -> 0px and does NOT double-animate child c1.
      pointerDownRow(result, 'f2', 'folder', 70);
      pointerMove(2);
      expect(result.current.containers[FOLDERS]).toEqual(['f2', 'f1']);
      expect(animateCalls.get('f1')?.length).toBe(1);
      expect(animateCalls.get('f1')?.[0]?.keyframes).toEqual([
        { transform: 'translate3d(0, -28px, 0)' },
        { transform: 'translate3d(0, 0px, 0)' },
      ]);
      expect(animateCalls.get('c1')).toBeUndefined();

      // Dropping cancels in-flight FLIP animation so settled layout never jumps.
      const f1Cancel = animateCalls.get('f1')![0]!.cancel;
      pointerUp(2);
      expect(f1Cancel).toHaveBeenCalledTimes(1);

      // 2. Rapid sweep of root site s1 past s2 then s3 animates s2 once and does NOT
      //    cancel/restart s2's in-flight animation when s3 starts moving.
      animateCalls.clear();
      const layout2 = getLayout();
      pointerDownRow(result, 's1', 'site', layout2.siteRects.get('s1')!.top + 14);
      pointerMove(layout2.siteRects.get('s2')!.top + 20);
      expect(animateCalls.get('s2')?.length).toBe(1);
      expect(animateCalls.get('s2')?.[0]?.keyframes).toEqual([
        { transform: 'translate3d(0, 0px, 0)' },
        { transform: 'translate3d(0, -28px, 0)' },
      ]);
      const s2Cancel = animateCalls.get('s2')![0]!.cancel;
      pointerMove(layout2.siteRects.get('s3')!.top + 20);
      expect(s2Cancel).not.toHaveBeenCalled();
      expect(animateCalls.get('s2')?.length).toBe(1);
      expect(animateCalls.get('s3')?.length).toBe(1);
      expect(animateCalls.get('s3')?.[0]?.keyframes).toEqual([
        { transform: 'translate3d(0, 0px, 0)' },
        { transform: 'translate3d(0, -28px, 0)' },
      ]);
      act(() => result.current.handleDragCancel());

      // 3. Under prefers-reduced-motion: reduce, no FLIP animations run at all.
      animateCalls.clear();
      reducedMotion = true;
      const layout3 = getLayout();
      pointerDownRow(result, 's1', 'site', layout3.siteRects.get('s1')!.top + 14);
      pointerMove(layout3.siteRects.get('s2')!.top + 20);
      expect(animateCalls.size).toBe(0);
      act(() => result.current.handleDragCancel());
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  test('dragging a root folder slightly onto an adjacent expanded folder with a flush last subfolder highlights nest instead of silently swallowing it, and multi-drag folder can return to its origin', () => {
    const entries: ManagedSite[] = [
      { id: 'f-a', kind: 'folder', name: 'Folder A', parentId: null },
      { id: 'sub-a', kind: 'folder', name: 'Sub A', parentId: 'f-a' },
      { id: 'f-b', kind: 'folder', name: 'Folder B', parentId: null },
      { id: 's-b', kind: 'site', name: 'Site B', parentId: 'f-a' },
    ];
    // 1. Folder A (0..56) with flush last subfolder Sub A (28..56) above Folder B (56..84).
    const flushEntries = entries.filter((e) => e.id !== 's-b');
    const expanded = new Set(['f-a']);
    const onApplyLayout = vi.fn(async () => ({ ok: true as const }));
    const { result } = renderHook(() =>
      useSiteDragController({ entries: flushEntries, expandedFolderIds: expanded, onApplyLayout }),
    );
    registerLiveScene(result, flushEntries, expanded, 28, 0);

    pointerDownRow(result, 'f-b', 'folder', 70);
    // Moving 2px above f-b's top (y=54) must NOT silently live-move f-b into f-a;
    // moving further into sub-a's interior (y=42) highlights sub-a for nesting.
    pointerMove(54);
    expect(result.current.containers[FOLDERS]).toEqual(['f-a', 'f-b']);
    expect(result.current.containers['f-a']).toEqual(['sub-a']);
    expect(result.current.dropTargetFolderId).toBeNull();
    pointerMove(42);
    expect(result.current.dropTargetFolderId).toBe('sub-a');
    act(() => result.current.handleDragCancel());

    // 2. Multi-drag folder [sub-a, s-b] pulled out of f-a to FOLDERS can return back onto f-a.
    const multiHook = renderHook(() =>
      useSiteDragController({
        entries,
        selectedIds: new Set(['sub-a', 's-b']),
        expandedFolderIds: expanded,
        onApplyLayout,
      }),
    );
    registerLiveScene(multiHook.result, entries, expanded, 28, 0);
    // f-a: 0..84 (header 0..28, sub-a 28..56, s-b 56..84), f-b: 84..112.
    pointerDownRow(multiHook.result, 'sub-a', 'folder', 42);
    // Pull sub-a to f-a's top edge (y=2) -> moves live into FOLDERS before f-a.
    pointerMove(2);
    expect(multiHook.result.current.containers[FOLDERS]).toEqual(['sub-a', 'f-a', 'f-b']);
    // Drag back onto f-a's header (y=42) -> f-a highlights so user can return without Escape.
    pointerMove(42);
    expect(multiHook.result.current.dropTargetFolderId).toBe('f-a');
    pointerUp(42);
    // Returning to the starting folder is a no-op commit and restores original order.
    expect(onApplyLayout).not.toHaveBeenCalled();
    expect(multiHook.result.current.containers['f-a']).toEqual(['sub-a', 's-b']);
  });

  test('FLIP uses live interpolated matrix transform on real DOM elements and smoothly reverses direction mid-flight', () => {
    const entries: ManagedSite[] = [
      { id: 's1', kind: 'site', name: 'S1', parentId: null },
      { id: 's2', kind: 'site', name: 'S2', parentId: null },
      { id: 's3', kind: 'site', name: 'S3', parentId: null },
    ];
    const originalMatchMedia = window.matchMedia;
    const originalGetComputedStyle = window.getComputedStyle;
    window.matchMedia = vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;

    const liveYByNode = new Map<HTMLElement, number>();
    const animsById = new Map<
      string,
      Array<{ keyframes: Keyframe[]; cancel: ReturnType<typeof vi.fn> }>
    >();
    const nodes = new Map<string, HTMLDivElement>();

    try {
      const { result } = renderHook(() =>
        useSiteDragController({
          entries,
          expandedFolderIds: new Set(),
          onApplyLayout: async () => ({ ok: true as const }),
        }),
      );
      const getLayout = () =>
        computeLayout(new Set(), result.current.containers, collapsedRowIdFor(result), 28, 0);

      for (const entry of entries) {
        const el = document.createElement('div');
        el.getBoundingClientRect = () => {
          const base = getLayout().siteRects.get(entry.id) ?? rect(0, 0);
          const liveY = liveYByNode.get(el) ?? result.current.rowShifts.get(entry.id) ?? 0;
          return rect(base.top + liveY, base.bottom + liveY);
        };
        el.animate = vi.fn((keyframes: Keyframe[]) => {
          const cancel = vi.fn(() => {
            liveYByNode.delete(el);
          });
          const list = animsById.get(entry.id) ?? [];
          list.push({ keyframes, cancel });
          animsById.set(entry.id, list);
          return { cancel, onfinish: null, oncancel: null } as unknown as Animation;
        }) as unknown as HTMLElement['animate'];
        nodes.set(entry.id, el);
        act(() => result.current.registerRowNode(entry.id)(el));
      }
      act(() => {
        result.current.registerRootZoneNode({
          getBoundingClientRect: () => getLayout().rootZone,
        } as unknown as HTMLElement);
      });

      window.getComputedStyle = vi.fn((el: Element) => {
        const y = liveYByNode.get(el as HTMLElement);
        return {
          transform: y != null && y !== 0 ? `matrix(1, 0, 0, 1, 0, ${y})` : 'none',
        } as CSSStyleDeclaration;
      });

      // Drag s1 past s2 -> s2 starts animating 0 -> -28px.
      pointerDownRow(result, 's1', 'site', 14);
      pointerMove(46);
      expect(animsById.get('s2')?.length).toBe(1);

      // Simulate s2 mid-flight at -10px while s1 continues past s3 -> s2 stays untouched.
      liveYByNode.set(nodes.get('s2')!, -10);
      pointerMove(74);
      expect(animsById.get('s2')![0]!.cancel).not.toHaveBeenCalled();
      expect(animsById.get('s2')?.length).toBe(1);
      expect(animsById.get('s3')?.length).toBe(1);

      // Reverse direction back above s2 while s2 is still mid-flight at -10px -> cancels s2
      // and smoothly reverses from -10px -> 0px.
      pointerMove(10);
      expect(animsById.get('s2')![0]!.cancel).toHaveBeenCalledTimes(1);
      expect(animsById.get('s2')?.length).toBe(2);
      expect(animsById.get('s2')![1]!.keyframes).toEqual([
        { transform: 'translate3d(0, -10px, 0)' },
        { transform: 'translate3d(0, 0px, 0)' },
      ]);
      act(() => result.current.handleDragCancel());
    } finally {
      window.matchMedia = originalMatchMedia;
      window.getComputedStyle = originalGetComputedStyle;
    }
  });

  test('dragging the first child of an expanded folder onto a folder below keeps siblings shifted up without opening a top gap', () => {
    const entries: ManagedSite[] = [
      { id: 'f-testing', kind: 'folder', name: 'Testing', parentId: null },
      { id: 's-1', kind: 'site', name: 'SFTP', parentId: 'f-testing' },
      { id: 's-2', kind: 'site', name: 'SFTP SSH', parentId: 'f-testing' },
      { id: 's-3', kind: 'site', name: 'FTP', parentId: 'f-testing' },
      { id: 'f-123', kind: 'folder', name: '123', parentId: null },
    ];
    const expanded = new Set(['f-testing']);
    const { result } = renderHook(() =>
      useSiteDragController({
        entries,
        expandedFolderIds: expanded,
        onApplyLayout: async () => ({ ok: true as const }),
      }),
    );
    registerLiveScene(result, entries, expanded, 28, 0);

    // f-testing: 0..112 (header 0..28, s-1 28..56, s-2 56..84, s-3 84..112), f-123: 112..140.
    pointerDownRow(result, 's-1', 'site', 42);
    // Drag past s-2 and s-3 -> both shift up by -28.
    pointerMove(100);
    expect(result.current.rowShifts.get('s-2')).toBe(-28);
    expect(result.current.rowShifts.get('s-3')).toBe(-28);

    // Enter folder 123 below -> 123 highlights AND s-2/s-3 stay shifted up (no top gap under Testing).
    pointerMove(126);
    expect(result.current.dropTargetFolderId).toBe('f-123');
    expect(result.current.rowShifts.get('s-2')).toBe(-28);
    expect(result.current.rowShifts.get('s-3')).toBe(-28);
    act(() => result.current.handleDragCancel());
  });

  test('audit regressions: multi-drag collapse anchor, non-targetable header guard, downward subfolder seam, invalid same-container multi-drag, collapse-source exit, sort-mode optimistic sort, and mid-drag rollback', async () => {
    // 1. Multi-drag grabbing r3 in [r1, r2, r3, r4, r5] does not jump r4/r5 on a 5px move.
    const rootFive: ManagedSite[] = [
      { id: 'r1', kind: 'site', name: 'R1', parentId: null },
      { id: 'r2', kind: 'site', name: 'R2', parentId: null },
      { id: 'r3', kind: 'site', name: 'R3', parentId: null },
      { id: 'r4', kind: 'site', name: 'R4', parentId: null },
      { id: 'r5', kind: 'site', name: 'R5', parentId: null },
    ];
    const multiHook = renderHook(() =>
      useSiteDragController({
        entries: rootFive,
        selectedIds: new Set(['r1', 'r2', 'r3']),
        expandedFolderIds: new Set(),
        onApplyLayout: async () => ({ ok: true as const }),
      }),
    );
    registerLiveScene(multiHook.result, rootFive, new Set(), 28, 0);
    // r3 starts at 56..84 (center 70); r1+r2 collapse 56px above it. Moving 5px to 75 must keep r4/r5 still.
    pointerDownRow(multiHook.result, 'r3', 'site', 70);
    pointerMove(75);
    expect(multiHook.result.current.rowShifts.size).toBe(0);
    act(() => multiHook.result.current.handleDragCancel());
    multiHook.unmount();

    // 2. Dragging a site onto its own parent header does NOT teleport it into the neighboring folder above.
    const twoFolders: ManagedSite[] = [
      { id: 'f-top', kind: 'folder', name: 'Top', parentId: null },
      { id: 's-top', kind: 'site', name: 'Top Site', parentId: 'f-top' },
      { id: 'f-bot', kind: 'folder', name: 'Bottom', parentId: null },
      { id: 's-bot', kind: 'site', name: 'Bot Site', parentId: 'f-bot' },
    ];
    const expTwo = new Set(['f-top', 'f-bot']);
    const headerHook = renderHook(() =>
      useSiteDragController({
        entries: twoFolders,
        expandedFolderIds: expTwo,
        onApplyLayout: async () => ({ ok: true as const }),
      }),
    );
    registerLiveScene(headerHook.result, twoFolders, expTwo, 28, 0);
    // f-top: 0..56 (s-top 28..56), f-bot: 56..112 (header 56..84, s-bot 84..112).
    pointerDownRow(headerHook.result, 's-bot', 'site', 98);
    pointerMove(65); // upper half of own parent header f-bot
    expect(headerHook.result.current.containers['f-top']).toEqual(['s-top']);
    expect(headerHook.result.current.containers['f-bot']).toEqual(['s-bot']);
    expect(headerHook.result.current.dropTargetFolderId).toBeNull();
    act(() => headerHook.result.current.handleDragCancel());
    headerHook.unmount();

    // 3. Pulling Sub1 downward onto FolderB's top edge places it between FolderA and FolderB
    //    and a 1px wiggle on that seam does NOT hijack into nesting inside FolderB.
    const seamEntries: ManagedSite[] = [
      { id: 'f-a', kind: 'folder', name: 'Folder A', parentId: null },
      { id: 'sub-1', kind: 'folder', name: 'Sub 1', parentId: 'f-a' },
      { id: 'f-b', kind: 'folder', name: 'Folder B', parentId: null },
    ];
    const expA = new Set(['f-a']);
    const seamHook = renderHook(() =>
      useSiteDragController({
        entries: seamEntries,
        expandedFolderIds: expA,
        onApplyLayout: async () => ({ ok: true as const }),
      }),
    );
    registerLiveScene(seamHook.result, seamEntries, expA, 28, 0);
    // f-a: 0..56 (sub-1 28..56), f-b: 56..84.
    pointerDownRow(seamHook.result, 'sub-1', 'folder', 42);
    pointerMove(58);
    expect(seamHook.result.current.containers[FOLDERS]).toEqual(['f-a', 'sub-1', 'f-b']);
    expect(seamHook.result.current.dropTargetFolderId).toBeNull();
    pointerMove(59); // still inside top 6px seam of f-b (56..62)
    expect(seamHook.result.current.dropTargetFolderId).toBeNull();
    pointerUp(59);
    expect(seamHook.result.current.containers[FOLDERS]).toEqual(['f-a', 'sub-1', 'f-b']);
    seamHook.unmount();

    // 4. Invalid multi-drag inside same container (duplicate companion folder) shows no live shift.
    const dupMulti: ManagedSite[] = [
      { id: 'f-a', kind: 'folder', name: 'A', parentId: null },
      { id: 'sub-a', kind: 'folder', name: 'Work', parentId: 'f-a' },
      { id: 'f-b', kind: 'folder', name: 'B', parentId: null },
      { id: 'sub-b', kind: 'folder', name: 'Work', parentId: 'f-b' },
      { id: 'sb1', kind: 'site', name: 'SB1', parentId: 'f-b' },
      { id: 'sb2', kind: 'site', name: 'SB2', parentId: 'f-b' },
    ];
    const expAB = new Set(['f-a', 'f-b']);
    const dupHook = renderHook(() =>
      useSiteDragController({
        entries: dupMulti,
        selectedIds: new Set(['sub-a', 'sb1']),
        expandedFolderIds: expAB,
        onApplyLayout: async () => ({ ok: true as const }),
      }),
    );
    registerLiveScene(dupHook.result, dupMulti, expAB, 28, 0);
    const dupLayout = computeLayout(expAB, dupHook.result.current.containers, null, 28, 0);
    pointerDownRow(dupHook.result, 'sb1', 'site', dupLayout.siteRects.get('sb1')!.top + 14);
    pointerMove(dupLayout.siteRects.get('sb2')!.top + 20);
    expect(dupHook.result.current.rowShifts.size).toBe(0);
    act(() => dupHook.result.current.handleDragCancel());
    dupHook.unmount();

    // 5. Leaving a folder header while dragging a .collapse-source root site measures uncollapsed
    //    root slots and does not overshoot onto r2 on the exit frame.
    const collapseEntries: ManagedSite[] = [
      { id: 'f-a', kind: 'folder', name: 'Folder A', parentId: null },
      { id: 'r1', kind: 'site', name: 'R1', parentId: null },
      { id: 'r2', kind: 'site', name: 'R2', parentId: null },
    ];
    const collapseHook = renderHook(() =>
      useSiteDragController({
        entries: collapseEntries,
        expandedFolderIds: new Set(),
        onApplyLayout: async () => ({ ok: true as const }),
      }),
    );
    registerLiveScene(collapseHook.result, collapseEntries, new Set(), 28, 0);
    // f-a: 0..28, r1: 28..56, r2: 56..84 (uncollapsed midpoint = 70).
    pointerDownRow(collapseHook.result, 'r1', 'site', 42);
    pointerMove(14); // hover f-a -> collapses r1 (r2 visually moves to 28..56, midpoint 42).
    expect(collapseHook.result.current.dropTargetFolderId).toBe('f-a');
    // Move down to y=48 (still inside r1's normal slot 28..56, well above r2's normal midpoint 70).
    pointerMove(48);
    expect(collapseHook.result.current.dropTargetFolderId).toBeNull();
    expect(collapseHook.result.current.rowShifts.size).toBe(0);
    act(() => collapseHook.result.current.handleDragCancel());
    collapseHook.unmount();

    // 6. Sort-mode reparentEntries applies sortVisibleEntries optimistically.
    const sortEntries: ManagedSite[] = [
      { id: 'f1', kind: 'folder', name: 'Folder', parentId: null },
      { id: 's-a', kind: 'site', name: 'Alpha', parentId: 'f1' },
      { id: 's-c', kind: 'site', name: 'Charlie', parentId: 'f1' },
      { id: 's-b', kind: 'site', name: 'Bravo', parentId: null },
    ];
    const sortHook = renderHook(() =>
      useSiteDragController({
        entries: sortEntries,
        manualEntries: sortEntries,
        reorderEnabled: false,
        sortVisibleEntries: (list) => [...list].sort((a, b) => a.name.localeCompare(b.name)),
        onApplyLayout: () => new Promise(() => {}),
      }),
    );
    act(() => {
      void sortHook.result.current.reparentEntries(['s-b'], 'f1');
    });
    expect(sortHook.result.current.containers['f1']).toEqual(['s-a', 's-b', 's-c']);
    sortHook.unmount();

    // 7. Failed IPC #1 while Drag #2 is active reverts containers cleanly when Drag #2 cancels.
    let rejectFirst!: (_v: { ok: false; error: string }) => void;
    const onApplyLayout = vi.fn(
      () =>
        new Promise<{ ok: false; error: string }>((resolve) => {
          rejectFirst = resolve;
        }),
    );
    const pairEntries: ManagedSite[] = [
      { id: 'a', kind: 'site', name: 'A', parentId: null },
      { id: 'b', kind: 'site', name: 'B', parentId: null },
    ];
    const rollbackHook = renderHook(() =>
      useSiteDragController({ entries: pairEntries, expandedFolderIds: new Set(), onApplyLayout }),
    );
    registerLiveScene(rollbackHook.result, pairEntries, new Set(), 28, 0);
    // Drag 1: [a, b] -> [b, a], IPC #1 stays in flight.
    pointerDownRow(rollbackHook.result, 'a', 'site', 14);
    pointerMove(50);
    pointerUp(50);
    expect(rollbackHook.result.current.containers[ROOT]).toEqual(['b', 'a']);
    await waitFor(() => expect(onApplyLayout).toHaveBeenCalledTimes(1));
    // Start Drag 2 while IPC #1 is still pending.
    pointerDownRow(rollbackHook.result, 'b', 'site', 14);
    pointerMove(24);
    // IPC #1 fails mid-drag.
    await act(async () => {
      rejectFirst({ ok: false, error: 'write failed' });
      await Promise.resolve();
    });
    // Cancelling Drag 2 must restore persisted [a, b], not failed [b, a].
    act(() => rollbackHook.result.current.handleDragCancel());
    expect(rollbackHook.result.current.containers[ROOT]).toEqual(['a', 'b']);
    rollbackHook.unmount();

    // 8. Dragging a root site past the top ceiling of a list with folders keeps the top folder
    //    highlighted (aligned with the clamped overlay) and never shifts the root list below.
    const topCeilingEntries: ManagedSite[] = [
      { id: 'f-top', kind: 'folder', name: 'Testing', parentId: null },
      { id: 'f-mid', kind: 'folder', name: '123', parentId: null },
      { id: 'r1', kind: 'site', name: 'WebDAV 1', parentId: null },
      { id: 'r2', kind: 'site', name: 'WebDAV 2', parentId: null },
    ];
    const ceilingHook = renderHook(() =>
      useSiteDragController({
        entries: topCeilingEntries,
        expandedFolderIds: new Set(),
        onApplyLayout: async () => ({ ok: true as const }),
      }),
    );
    const listEl = {
      getBoundingClientRect: () => rect(100, 300, 0, 200),
      querySelector: () => null,
      scrollHeight: 200,
      clientHeight: 200,
      scrollTop: 0,
    } as unknown as HTMLElement;
    act(() => {
      ceilingHook.result.current.registerRowNode('f-top')({
        getBoundingClientRect: () => rect(100, 128, 0, 200),
        closest: () => listEl,
        firstElementChild: { getBoundingClientRect: () => rect(100, 128, 0, 200) },
      } as unknown as HTMLElement);
      ceilingHook.result.current.registerRowNode('f-mid')({
        getBoundingClientRect: () => rect(128, 156, 0, 200),
        closest: () => listEl,
        firstElementChild: { getBoundingClientRect: () => rect(128, 156, 0, 200) },
      } as unknown as HTMLElement);
      ceilingHook.result.current.registerRowNode('r1')({
        getBoundingClientRect: () => rect(156, 184, 0, 200),
        closest: () => listEl,
      } as unknown as HTMLElement);
      ceilingHook.result.current.registerRowNode('r2')({
        getBoundingClientRect: () => rect(184, 212, 0, 200),
        closest: () => listEl,
      } as unknown as HTMLElement);
      ceilingHook.result.current.registerRootZoneNode({
        getBoundingClientRect: () => rect(156, 300, 0, 200),
      } as unknown as HTMLElement);
    });
    // Grab r2 (below r1) and drag far above the top of the list (y=20).
    pointerDownRow(ceilingHook.result, 'r2', 'site', 198);
    pointerMove(20);
    expect(ceilingHook.result.current.dropTargetFolderId).toBe('f-top');
    expect(ceilingHook.result.current.rowShifts.size).toBe(0);
    act(() => ceilingHook.result.current.handleDragCancel());
    ceilingHook.unmount();
  });
});
