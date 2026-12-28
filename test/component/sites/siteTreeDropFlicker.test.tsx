import type { MutableRefObject } from 'react';
import { act, fireEvent, render } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';

import SiteTree from '../../../src/features/sites/SiteTree.tsx';
import { useSiteDragController } from '../../../src/features/sites/useSiteDragController.ts';
import type { SiteDragControllerOptions } from '../../../src/features/sites/useSiteDragController.ts';
import type { ManagedSite } from '../../../src/shared/siteContracts.ts';

type SiteDragController = ReturnType<typeof useSiteDragController>;

interface HarnessProps extends SiteDragControllerOptions {
  apiRef: MutableRefObject<SiteDragController | null>;
}

function Harness({ entries, onApplyLayout, reorderEnabled = true, apiRef }: HarnessProps) {
  const controller = useSiteDragController({ entries, onApplyLayout, reorderEnabled });
  apiRef.current = controller;
  return (
    <SiteTree
      reorderEnabled={reorderEnabled}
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
      expandedFolderIds={new Set(['f1'])}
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

function setRect(el: Element | null, top: number, height = 28) {
  if (!(el instanceof HTMLElement)) throw new Error('Expected HTMLElement');
  el.getBoundingClientRect = () => new DOMRect(0, top, 200, height);
}

describe('SiteTree: dropping a root bookmark onto a folder header', () => {
  test('the moved row reaches the folder in one DOM mutation batch', async () => {
    const entries: ManagedSite[] = [
      { id: 'f1', kind: 'folder', parentId: null, name: 'Folder 1' },
      { id: 'existing', kind: 'site', parentId: 'f1', name: 'existing-child', protocol: 'ftp' },
      { id: 'drag-site', kind: 'site', parentId: null, name: 'drag-site', protocol: 'ftp' },
    ];
    const onApplyLayout = vi.fn(async () => ({ ok: true }));
    const apiRef: MutableRefObject<SiteDragController | null> = { current: null };

    const { container } = render(
      <Harness entries={entries} onApplyLayout={onApplyLayout} apiRef={apiRef} />,
    );
    const findDragRow = () => container.querySelector<HTMLElement>('[data-row-id="drag-site"]');
    const f1Group = container.querySelector<HTMLElement>('[data-row-id="f1"]');
    const f1Header = f1Group?.querySelector<HTMLElement>('.site-manage-row.is-folder') ?? null;
    const existingRow = container.querySelector<HTMLElement>('[data-row-id="existing"]');
    const nodeBefore = findDragRow();
    expect(nodeBefore).toBeTruthy();

    setRect(f1Group, 0, 56);
    setRect(f1Header, 0, 28);
    setRect(existingRow, 28, 28);
    setRect(nodeBefore, 56, 28);

    const batches: MutationRecord[][] = [];
    const observer = new MutationObserver((records) => {
      batches.push(records);
    });

    await act(async () => {
      fireEvent.pointerDown(nodeBefore!, { button: 0, pointerId: 1, clientX: 50, clientY: 70 });
      window.dispatchEvent(
        new window.PointerEvent('pointermove', { pointerId: 1, clientX: 50, clientY: 14 }),
      );
    });
    expect(apiRef.current!.dropTargetFolderId).toBe('f1');

    observer.observe(container, { childList: true, subtree: true, attributes: true });
    try {
      await act(async () => {
        window.dispatchEvent(
          new window.PointerEvent('pointerup', { pointerId: 1, clientX: 50, clientY: 14 }),
        );
      });
    } finally {
      observer.disconnect();
    }

    const nodeAfter = findDragRow();
    expect(nodeAfter).toBeTruthy();
    expect(apiRef.current!.containers['f1']).toEqual(['existing', 'drag-site']);
    expect(nodeAfter?.closest('[role="group"]')?.parentElement?.dataset.rowId).toBe('f1');
    expect(onApplyLayout).toHaveBeenCalledWith([
      { id: 'f1', parentId: null },
      { id: 'existing', parentId: 'f1' },
      { id: 'drag-site', parentId: 'f1' },
    ]);

    const relevantBatches = batches.filter((records) =>
      records.some(
        (r) =>
          r.type === 'attributes' ||
          [...r.addedNodes, ...r.removedNodes].some(
            (node) =>
              node instanceof Element &&
              (node === nodeBefore ||
                node === nodeAfter ||
                (nodeAfter && node.contains(nodeAfter))),
          ),
      ),
    );

    expect(relevantBatches).toHaveLength(1);
  });

  test('dragging a child bookmark over an empty sibling subfolder highlights the subfolder without shifting it', async () => {
    const entries: ManagedSite[] = [
      { id: 'f1', kind: 'folder', parentId: null, name: 'Testing' },
      { id: 'sub', kind: 'folder', parentId: 'f1', name: '123' },
      { id: 's1', kind: 'site', parentId: 'f1', name: 'FTP', protocol: 'ftp' },
      { id: 's2', kind: 'site', parentId: 'f1', name: 'FTPS', protocol: 'ftps' },
    ];
    const onApplyLayout = vi.fn(async () => ({ ok: true }));
    const apiRef: MutableRefObject<SiteDragController | null> = { current: null };

    const { container } = render(
      <Harness entries={entries} onApplyLayout={onApplyLayout} apiRef={apiRef} />,
    );
    const f1Group = container.querySelector<HTMLElement>('[data-row-id="f1"]');
    const f1Header = f1Group?.querySelector<HTMLElement>('.site-manage-row.is-folder') ?? null;
    const subGroup = container.querySelector<HTMLElement>('[data-row-id="sub"]');
    const subRow = subGroup?.querySelector<HTMLElement>('.site-manage-row.is-folder') ?? null;
    const s1Row = container.querySelector<HTMLElement>('[data-row-id="s1"]');
    const s2Row = container.querySelector<HTMLElement>('[data-row-id="s2"]');

    setRect(f1Group, 0, 112);
    setRect(f1Header, 0, 28);
    setRect(subGroup, 28, 28);
    setRect(subRow, 28, 28);
    setRect(s1Row, 56, 28);
    setRect(s2Row, 84, 28);

    await act(async () => {
      fireEvent.pointerDown(s2Row!, { button: 0, pointerId: 1, clientX: 50, clientY: 98 });
      window.dispatchEvent(
        new window.PointerEvent('pointermove', { pointerId: 1, clientX: 50, clientY: 42 }),
      );
    });

    expect(subRow?.classList.contains('drop-target')).toBe(true);
    expect(f1Header?.classList.contains('drop-target')).toBe(false);
    expect(subGroup?.style.transform).toBe('');

    await act(async () => {
      window.dispatchEvent(
        new window.PointerEvent('pointerup', { pointerId: 1, clientX: 50, clientY: 42 }),
      );
    });
    expect(apiRef.current!.containers['sub']).toEqual(['s2']);
    expect(apiRef.current!.containers['f1']).toEqual(['sub', 's1']);
  });

  test('folder swap clears drop-target highlight atomically in the same DOM mutation batch as the reorder', async () => {
    const entries: ManagedSite[] = [
      { id: 'f1', kind: 'folder', parentId: null, name: 'Testing' },
      { id: 'f2', kind: 'folder', parentId: null, name: '12345' },
    ];
    const onApplyLayout = vi.fn(async () => ({ ok: true }));
    const apiRef: MutableRefObject<SiteDragController | null> = { current: null };

    const { container } = render(
      <Harness entries={entries} onApplyLayout={onApplyLayout} apiRef={apiRef} />,
    );
    const f1Group = container.querySelector<HTMLElement>('[data-row-id="f1"]')!;
    const f1Header = f1Group.querySelector<HTMLElement>('.site-manage-row.is-folder')!;
    const f2Group = container.querySelector<HTMLElement>('[data-row-id="f2"]')!;
    const f2Header = f2Group.querySelector<HTMLElement>('.site-manage-row.is-folder')!;

    setRect(f1Group, 0, 28);
    setRect(f1Header, 0, 28);
    setRect(f2Group, 28, 28);
    setRect(f2Header, 28, 28);

    // Drag f2 upward onto f1 middle (y=14): f1 highlights as drop-target.
    await act(async () => {
      fireEvent.pointerDown(f2Header, { button: 0, pointerId: 1, clientX: 50, clientY: 42 });
      window.dispatchEvent(
        new window.PointerEvent('pointermove', { pointerId: 1, clientX: 50, clientY: 14 }),
      );
    });
    expect(f1Header.classList.contains('drop-target')).toBe(true);

    // Cross f1's top swap edge (y=3): reorder and drop-target removal happen in one batch.
    const batches: MutationRecord[][] = [];
    const observer = new MutationObserver((records) => {
      batches.push(records);
    });
    observer.observe(container, { childList: true, subtree: true, attributes: true });
    try {
      await act(async () => {
        window.dispatchEvent(
          new window.PointerEvent('pointermove', { pointerId: 1, clientX: 50, clientY: 3 }),
        );
      });
    } finally {
      observer.disconnect();
    }

    expect(apiRef.current!.containers.__folders__).toEqual(['f2', 'f1']);
    expect(f1Header.classList.contains('drop-target')).toBe(false);
    expect(batches).toHaveLength(1);
  });

  test('SiteTree keeps parked folder sibling shifts applied in DOM while hovering another folder and keeps solo folder children mounted in sort mode', async () => {
    const entries: ManagedSite[] = [
      { id: 'f1', kind: 'folder', parentId: null, name: 'Testing' },
      { id: 's1', kind: 'site', parentId: 'f1', name: 'SFTP', protocol: 'sftp' },
      { id: 's2', kind: 'site', parentId: 'f1', name: 'FTP', protocol: 'ftp' },
      { id: 'f2', kind: 'folder', parentId: null, name: '123' },
    ];
    const onApplyLayout = vi.fn(async () => ({ ok: true }));
    const apiRef: MutableRefObject<SiteDragController | null> = { current: null };

    // 1. Manual mode: dragging s1 onto f2 keeps s2 shifted up in DOM (data-drag-shifted + transform).
    const manual = render(
      <Harness entries={entries} onApplyLayout={onApplyLayout} apiRef={apiRef} />,
    );
    const f1Group = manual.container.querySelector<HTMLElement>('[data-row-id="f1"]')!;
    const f1Header = f1Group.querySelector<HTMLElement>('.site-manage-row.is-folder')!;
    const s1Row = manual.container.querySelector<HTMLElement>('[data-row-id="s1"]')!;
    const s2Row = manual.container.querySelector<HTMLElement>('[data-row-id="s2"]')!;
    const f2Group = manual.container.querySelector<HTMLElement>('[data-row-id="f2"]')!;
    const f2Header = f2Group.querySelector<HTMLElement>('.site-manage-row.is-folder')!;

    setRect(f1Group, 0, 84);
    setRect(f1Header, 0, 28);
    setRect(s1Row, 28, 28);
    setRect(s2Row, 56, 28);
    setRect(f2Group, 84, 28);
    setRect(f2Header, 84, 28);

    await act(async () => {
      fireEvent.pointerDown(s1Row, { button: 0, pointerId: 1, clientX: 50, clientY: 42 });
      window.dispatchEvent(
        new window.PointerEvent('pointermove', { pointerId: 1, clientX: 50, clientY: 98 }),
      );
    });
    expect(f2Header.classList.contains('drop-target')).toBe(true);
    expect(s2Row.getAttribute('data-drag-shifted')).toBe('true');
    expect(s2Row.style.transform).toBe('translate3d(0px, -28px, 0px)');
    act(() => apiRef.current!.handleDragCancel());
    manual.unmount();

    // 2. Sort mode (reorderEnabled=false): dragging expanded folder f1 solo keeps its children mounted.
    const sorted = render(
      <Harness
        entries={entries}
        onApplyLayout={onApplyLayout}
        reorderEnabled={false}
        apiRef={apiRef}
      />,
    );
    const sf1Group = sorted.container.querySelector<HTMLElement>('[data-row-id="f1"]')!;
    const sf1Header = sf1Group.querySelector<HTMLElement>('.site-manage-row.is-folder')!;
    setRect(sf1Group, 0, 84);
    setRect(sf1Header, 0, 28);

    await act(async () => {
      fireEvent.pointerDown(sf1Header, { button: 0, pointerId: 2, clientX: 50, clientY: 14 });
      window.dispatchEvent(
        new window.PointerEvent('pointermove', { pointerId: 2, clientX: 50, clientY: 30 }),
      );
    });
    expect(sf1Group.classList.contains('is-multi-drag-member')).toBe(true);
    expect(sorted.container.querySelector('[data-row-id="s1"]')).not.toBeNull();
    act(() => apiRef.current!.handleDragCancel());
  });
});
