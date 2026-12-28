import type { MutableRefObject } from 'react';
import { act, fireEvent, render } from '@testing-library/react';
import { describe, expect, test } from 'vitest';

import SiteTree from '../../../src/features/sites/SiteTree.tsx';
import { useSiteDragController } from '../../../src/features/sites/useSiteDragController.ts';
import { ROOT } from '../../../src/features/sites/siteDragModel.ts';
import type { SiteDragControllerOptions } from '../../../src/features/sites/useSiteDragController.ts';
import type { ManagedSite } from '../../../src/shared/siteContracts.ts';

type SiteDragController = ReturnType<typeof useSiteDragController>;

interface HarnessProps extends SiteDragControllerOptions {
  apiRef: MutableRefObject<SiteDragController | null>;
}

interface MutationBatch {
  label: string;
  records: MutationRecord[];
}

const ROW_H = 38;
const GAP = 2;

function rect(top: number, bottom: number): DOMRect {
  return new DOMRect(0, top, 200, bottom - top);
}

function Harness({ entries, onApplyLayout, apiRef }: HarnessProps) {
  const controller = useSiteDragController({ entries, onApplyLayout });
  apiRef.current = controller;
  return (
    <SiteTree
      selectedId={null}
      focusedRowId={null}
      onFocusRow={() => {}}
      onSelect={() => {}}
      onRowPointerDown={controller.handleRowPointerDown}
      activeId={controller.activeId}
      activeEntry={controller.activeEntry}
      overlayRect={controller.overlayRect}
      canCollapseSource={controller.canCollapseSource}
      localEntries={controller.localEntries}
      addingFolder={false}
      addingFolderParentId={null}
      newFolderName=""
      onNewFolderNameChange={() => {}}
      onCommitAddFolder={() => {}}
      onCancelAddFolder={() => {}}
      containers={controller.containers}
      dragContentHeight={controller.dragContentHeight}
      entriesById={controller.entriesById}
      expandedFolderIds={new Set(['open-a'])}
      renamingFolderId={null}
      renameFolderName=""
      renamingSiteId={null}
      renameSiteName=""
      dropTargetFolderId={controller.dropTargetFolderId}
      dropTargetRoot={controller.dropTargetRoot}
      rowShifts={controller.rowShifts}
      onRenameFolderNameChange={() => {}}
      onCommitRenameFolder={() => {}}
      onCancelRenameFolder={() => {}}
      onRenameSiteNameChange={() => {}}
      onCommitRenameSite={() => {}}
      onCancelRenameSite={() => {}}
      onStartRenameSite={() => {}}
      onToggleFolder={() => {}}
      onStartRenameFolder={() => {}}
      onRequestDelete={() => {}}
      onConnect={() => {}}
      onDuplicate={() => {}}
      onCreateInFolder={() => {}}
      onCreateSubfolderInFolder={() => {}}
      registerRowNode={controller.registerRowNode}
      registerRootZoneNode={controller.registerRootZoneNode}
      t={(key) => key}
    />
  );
}

describe("SiteTree: an open folder's own last child during a live cross-container drag", () => {
  test('c2 is never unmounted, remounted, or mutated while drag-site is inserted after it', async () => {
    const entries: ManagedSite[] = [
      { id: 'open-a', kind: 'folder', parentId: null, name: 'open-a' },
      { id: 'c1', kind: 'site', parentId: 'open-a', name: 'c1', protocol: 'ftp' },
      { id: 'c2', kind: 'site', parentId: 'open-a', name: 'c2', protocol: 'ftp' },
      { id: 'r-below', kind: 'site', parentId: null, name: 'r-below', protocol: 'ftp' },
      { id: 'drag-site', kind: 'site', parentId: null, name: 'drag-site', protocol: 'ftp' },
    ];
    const onApplyLayout = () => Promise.resolve({ ok: true });
    const apiRef: MutableRefObject<SiteDragController | null> = { current: null };

    const { container } = render(
      <Harness entries={entries} onApplyLayout={onApplyLayout} apiRef={apiRef} />,
    );

    const c2Before = container.querySelector<HTMLElement>('[data-row-id="c2"]');
    if (!c2Before) throw new Error('Expected c2 row');

    const batchesOnC2: MutationBatch[] = [];
    let currentLabel = 'start';
    const observer = new MutationObserver((records) => {
      const relevant = records.filter(
        (r) =>
          r.target === c2Before ||
          c2Before.contains(r.target) ||
          [...r.addedNodes, ...r.removedNodes].some((node) => node.contains(c2Before)),
      );
      if (relevant.length > 0) batchesOnC2.push({ label: currentLabel, records: relevant });
    });
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
    });

    const computeRects = () => {
      const controller = apiRef.current!;
      const cs = controller.containers;
      let cursor = 0;
      const headerRect = rect(cursor, cursor + ROW_H);
      cursor = headerRect.bottom;
      const siteRects = new Map<string, DOMRect>();
      for (const id of cs['open-a'] ?? []) {
        cursor += GAP;
        siteRects.set(id, rect(cursor, cursor + ROW_H));
        cursor += ROW_H;
      }
      const folderGroupRect = rect(headerRect.top, cursor);
      cursor += GAP;
      const rootTop = cursor;
      for (const id of cs[ROOT]) {
        siteRects.set(id, rect(cursor, cursor + ROW_H));
        cursor += ROW_H + GAP;
      }
      return { headerRect, folderGroupRect, siteRects, rootZone: rect(rootTop, cursor) };
    };

    const syncDomRects = () => {
      const l = computeRects();
      const folderGroup = container.querySelector<HTMLElement>('[data-row-id="open-a"]');
      const folderHeader = folderGroup?.querySelector<HTMLElement>('.site-manage-row.is-folder');
      const rootZone = container.querySelector<HTMLElement>('.site-manage-root-zone');
      if (folderGroup) folderGroup.getBoundingClientRect = () => l.folderGroupRect;
      if (folderHeader) folderHeader.getBoundingClientRect = () => l.headerRect;
      if (rootZone) rootZone.getBoundingClientRect = () => l.rootZone;
      for (const [id, r] of l.siteRects) {
        const el = container.querySelector<HTMLElement>(`[data-row-id="${id}"]`);
        const shift = apiRef.current!.rowShifts.get(id) ?? 0;
        if (el) el.getBoundingClientRect = () => rect(r.top + shift, r.bottom + shift);
      }
      return l;
    };

    const initialLayout = syncDomRects();
    const dragRow = container.querySelector<HTMLElement>('[data-row-id="drag-site"]')!;
    const startY = initialLayout.siteRects.get('drag-site')!.top + ROW_H / 2;

    act(() => {
      fireEvent.pointerDown(dragRow, { button: 0, pointerId: 1, clientX: 50, clientY: startY });
    });

    // Sweep upward pixel by pixel until drag-site enters open-a after c2 (lower half of c2).
    let y = startY;
    while (y >= 0 && !apiRef.current!.containers['open-a']?.includes('drag-site')) {
      y -= 2;
      syncDomRects();
      currentLabel = `y=${y}`;
      act(() => {
        window.dispatchEvent(
          new window.PointerEvent('pointermove', { pointerId: 1, clientX: 50, clientY: y }),
        );
      });
    }
    expect(apiRef.current!.containers['open-a']).toEqual(['c1', 'c2', 'drag-site']);

    // Hold steady for 5 frames in c2's lower half, then drop: c2 must never be mutated.
    for (let i = 0; i < 5; i += 1) {
      syncDomRects();
      act(() => {
        window.dispatchEvent(
          new window.PointerEvent('pointermove', { pointerId: 1, clientX: 50, clientY: y }),
        );
      });
    }
    currentLabel = 'drop';
    act(() => {
      window.dispatchEvent(
        new window.PointerEvent('pointerup', { pointerId: 1, clientX: 50, clientY: y }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    observer.disconnect();

    const c2After = container.querySelector<HTMLElement>('[data-row-id="c2"]');
    expect(c2After).toBe(c2Before);
    expect(batchesOnC2).toEqual([]);
    expect(apiRef.current!.containers['open-a']).toEqual(['c1', 'c2', 'drag-site']);
  });
});
