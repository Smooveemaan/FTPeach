import { act, cleanup, fireEvent, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { useColumnResize } from '../../../src/hooks/useColumnResize.ts';
import { useColumnDragReorder } from '../../../src/hooks/useColumnDragReorder.ts';
import { useDragMove } from '../../../src/features/file-browser/components/useDragMove.ts';
import useFileDragDrop from '../../../src/features/file-browser/components/useFileDragDrop.ts';
import { tauriApi } from '../../../src/platform/tauriApi.ts';
import type { OsDragDropPayload } from '../../../src/platform/api/filesystem.ts';
import { useSectionResize } from '../../../src/app/layout/useSectionResize.ts';
import { useTransferLogSplit } from '../../../src/app/layout/useTransferLogSplit.ts';
import { persistSetting } from '../../../src/platform/persistSetting.ts';

vi.mock('../../../src/platform/persistSetting.ts', () => ({ persistSetting: vi.fn() }));

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  document.documentElement.dir = '';
  document.body.className = '';
  document.body.style.cssText = '';
  vi.useRealTimers();
  vi.clearAllMocks();
});

function element(direction: string, left = 100, width = 400) {
  const el = document.createElement('div');
  el.style.direction = direction;
  document.body.append(el);
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    left,
    right: left + width,
    width,
    top: 0,
    bottom: 400,
    height: 400,
    x: left,
    y: 0,
    toJSON: () => ({}),
  });
  return el;
}

function down(target: HTMLElement, clientX = 100): ReactMouseEvent<HTMLElement> {
  return {
    currentTarget: target,
    target,
    clientX,
    clientY: 100,
    button: 0,
    preventDefault() {},
    stopPropagation() {},
  } as unknown as ReactMouseEvent<HTMLElement>;
}

function columnHeaders(direction: string) {
  const container = element(direction, direction === 'rtl' ? 100 : 0, 200);
  container.style.display = 'grid';
  container.style.gridTemplateColumns = '100px 100px';
  const name = element(direction, direction === 'rtl' ? 200 : 0, 100);
  const size = element(direction, 100, 100);
  container.append(name, size);
  return { container, name, size };
}

test.each(['ltr', 'rtl'])(
  'column resize uses the handle direction and releases listeners in %s',
  (direction) => {
    const el = element(direction);
    const resize = vi.fn();
    const end = vi.fn();
    const { result } = renderHook(() => useColumnResize());
    act(() =>
      result.current.startColumnResize({
        startWidth: 100,
        minWidth: 80,
        onResize: resize,
        onResizeEnd: end,
      })(down(el)),
    );
    fireEvent.mouseMove(document, { clientX: 130, buttons: 1 });
    expect(resize).toHaveBeenLastCalledWith(direction === 'rtl' ? 80 : 130);
    fireEvent.blur(window);
    expect(end).toHaveBeenCalledTimes(1);
    fireEvent.mouseMove(document, { clientX: 160, buttons: 1 });
    expect(resize).toHaveBeenCalledTimes(1);
    expect(document.body.classList.contains('column-resize-active')).toBe(false);
  },
);

test.each(['ltr', 'rtl'])(
  'transfer/log split mirrors ratios, clamps and persists on release in %s',
  (direction) => {
    const el = element(direction);
    const { result } = renderHook(() => useTransferLogSplit());
    result.current.transferLogRef.current = el;
    act(() => result.current.startTransferLogResize(down(el)));
    fireEvent.mouseMove(document, { clientX: 200, buttons: 1 });
    expect(result.current.transferLogSplitRatio).toBe(direction === 'rtl' ? 0.75 : 0.25);
    fireEvent.mouseMove(document, { clientX: 600, buttons: 1 });
    expect(result.current.transferLogSplitRatio).toBe(direction === 'rtl' ? 0.2 : 0.8);
    fireEvent.mouseUp(document);
    expect(persistSetting).toHaveBeenLastCalledWith({
      transferLogSplitRatio: direction === 'rtl' ? 0.2 : 0.8,
    });
    expect(result.current.resizingTransferLog).toBe(false);
  },
);

test.each(['ltr', 'rtl'])(
  'pane split mirrors pointer position and cleans up the drag session in %s',
  (direction) => {
    const el = element(direction, 100, 1000);
    const { result, unmount } = renderHook(() =>
      useSectionResize({
        showTransferQueue: false,
        logEnabled: false,
        paneOrientation: 'horizontal',
        windowNarrow: false,
      }),
    );
    result.current.panesRef.current = el;
    document.body.style.cursor = 'crosshair';
    act(() => result.current.startResize(down(el)));
    fireEvent.mouseMove(document, { clientX: 500, buttons: 1 });
    expect(result.current.splitRatio).toBe(direction === 'rtl' ? 0.6 : 0.4);
    unmount();
    expect(document.body.style.cursor).toBe('crosshair');
    fireEvent.mouseUp(document);
    expect(persistSetting).not.toHaveBeenCalled();
  },
);

function box(className: string, top: number, height: number) {
  const el = document.createElement('div');
  el.className = className;
  document.body.append(el);
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 1000, height));
  return el;
}

test.each([
  {
    logEnabled: false,
    section: 'transfers' as const,
    panesTop: 136.8,
    shellBottom: 900,
    statusHeight: 26,
    resizerHeight: 1,
  },
  {
    logEnabled: true,
    section: 'transfers' as const,
    panesTop: 136.8,
    shellBottom: 900,
    statusHeight: 26,
    resizerHeight: 1,
  },
  // 125% Windows DPI: 0.8px snapped borders + fractional shell height must still
  // keep .panes <= 66px so .row-header (starting at 66.4px) stays clipped.
  {
    logEnabled: true,
    section: 'log' as const,
    panesTop: 136,
    shellBottom: 896.4,
    statusHeight: 25.8,
    resizerHeight: 0.8,
  },
  {
    logEnabled: true,
    section: 'transfers' as const,
    panesTop: 136,
    shellBottom: 896.4,
    statusHeight: 25.8,
    resizerHeight: 0.8,
  },
])(
  '$section dragged to the top clips .row-header (log: $logEnabled, resizer: $resizerHeight)',
  ({ logEnabled, section, panesTop, shellBottom, statusHeight, resizerHeight }) => {
    box('app-shell', 0, shellBottom);
    box('status-bar', shellBottom - statusHeight, statusHeight);
    box('section-resizer', 0, resizerHeight);
    const panes = box('panes', panesTop, 600);
    const { result } = renderHook(() =>
      useSectionResize({
        showTransferQueue: true,
        logEnabled,
        paneOrientation: 'horizontal',
        windowNarrow: false,
      }),
    );
    result.current.panesRef.current = panes;
    act(() => result.current.startSectionResize(section)(down(panes)));
    fireEvent.mouseMove(document, { clientY: 0, buttons: 1 });
    fireEvent.mouseUp(document);
    const { transferQueueHeight, logPanelHeight } = result.current;
    expect(Number.isInteger(transferQueueHeight)).toBe(true);
    expect(Number.isInteger(logPanelHeight)).toBe(true);
    const resizers = logEnabled ? 2 : 1;
    const sections =
      transferQueueHeight + (logEnabled ? logPanelHeight : 0) + resizers * resizerHeight;
    const remaining = shellBottom - statusHeight - sections - panesTop;
    // Remaining space sits in (65, 66] so CSS min-height: 66px holds .panes at
    // exactly 66px, safely under .pane-titlebar + .pane-path across all DPIs.
    expect(remaining).toBeGreaterThan(65);
    expect(remaining).toBeLessThanOrEqual(66);
  },
);

test.each([0, 200])(
  'unmapped/collapsed app-shell height (%ipx) does not collapse saved section heights',
  (shellHeight) => {
    box('app-shell', 0, shellHeight);
    box('status-bar', Math.max(0, shellHeight - 26), 26);
    const panes = box('panes', 136, Math.max(0, shellHeight - 162));
    const { result, rerender } = renderHook(
      ({ windowNarrow }) =>
        useSectionResize({
          showTransferQueue: true,
          logEnabled: true,
          paneOrientation: 'horizontal',
          windowNarrow,
        }),
      { initialProps: { windowNarrow: false } },
    );
    result.current.panesRef.current = panes;
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    rerender({ windowNarrow: false });
    expect(result.current.transferQueueHeight).toBe(118);
    expect(result.current.logPanelHeight).toBe(118);
  },
);

test('resetSectionHeight fits 3 compact rows (122px) when compactTransferRows is on and 2 normal rows (118px) when off', () => {
  const { result, rerender } = renderHook(
    ({ compactTransferRows }) =>
      useSectionResize({
        showTransferQueue: true,
        logEnabled: false,
        paneOrientation: 'horizontal',
        windowNarrow: false,
        compactTransferRows,
      }),
    { initialProps: { compactTransferRows: true } },
  );
  act(() => {
    result.current.resetSectionHeight('transfers')();
  });
  expect(result.current.transferQueueHeight).toBe(122);

  rerender({ compactTransferRows: false });
  act(() => {
    result.current.resetSectionHeight('transfers')();
  });
  expect(result.current.transferQueueHeight).toBe(118);
});

test.each(['ltr', 'rtl'])(
  'column reorder crosses the logical midpoint and Escape restores order in %s',
  (direction) => {
    vi.useFakeTimers();
    document.documentElement.dir = direction;
    const { name, size: header } = columnHeaders(direction);
    header.dataset.columnKey = 'size';
    const reorder = vi.fn();
    const { result } = renderHook(() =>
      useColumnDragReorder({ order: ['name', 'size'], onReorder: reorder }),
    );
    result.current.registerHeaderRef('size')(header);
    result.current.registerHeaderRef('name')(name);
    act(() =>
      result.current
        .getDragHandleProps('name')
        .onMouseDown(down(header, direction === 'rtl' ? 250 : 50)),
    );
    fireEvent.mouseMove(header, { clientX: 150, buttons: 1 });
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(reorder).not.toHaveBeenCalled();
    fireEvent.mouseMove(header, { clientX: direction === 'rtl' ? 130 : 170, buttons: 1 });
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(reorder).toHaveBeenLastCalledWith(['size', 'name']);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(reorder).toHaveBeenLastCalledWith(['name', 'size']);
    expect(result.current.draggedColumn).toBeNull();
  },
);

test.each([
  ['ltr', 100, -50, 70],
  ['rtl', -100, 350, 230],
] as const)(
  'column reorder follows a header scrolled sideways in %s',
  (direction, scrollLeft, from, to) => {
    vi.useFakeTimers();
    const { container, name, size: header } = columnHeaders(direction);
    Object.defineProperty(container, 'scrollLeft', { value: scrollLeft });
    header.dataset.columnKey = 'size';
    const reorder = vi.fn();
    const { result } = renderHook(() =>
      useColumnDragReorder({ order: ['name', 'size'], onReorder: reorder }),
    );
    result.current.registerHeaderRef('size')(header);
    result.current.registerHeaderRef('name')(name);
    act(() => result.current.getDragHandleProps('name').onMouseDown(down(header, from)));
    fireEvent.mouseMove(header, { clientX: to, buttons: 1 });
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(reorder).toHaveBeenLastCalledWith(['size', 'name']);
  },
);

test.each([
  ['ltr', -100],
  ['ltr', 600],
  ['rtl', -100],
  ['rtl', 600],
] as const)('column reorder works outside the headers in %s at y=%s', (direction, clientY) => {
  vi.useFakeTimers();
  document.documentElement.dir = direction;
  const { name, size: header } = columnHeaders(direction);
  header.dataset.columnKey = 'size';
  const otherPane = element(direction, 100, 100);
  otherPane.dataset.columnKey = 'name';
  const reorder = vi.fn();
  const { result } = renderHook(() =>
    useColumnDragReorder({ order: ['name', 'size'], onReorder: reorder }),
  );
  result.current.registerHeaderRef('size')(header);
  result.current.registerHeaderRef('name')(name);
  act(() =>
    result.current
      .getDragHandleProps('name')
      .onMouseDown(down(header, direction === 'rtl' ? 250 : 50)),
  );
  fireEvent.mouseMove(otherPane, {
    clientX: direction === 'rtl' ? 130 : 170,
    clientY,
    buttons: 1,
  });
  act(() => {
    vi.advanceTimersByTime(20);
  });
  expect(reorder).toHaveBeenLastCalledWith(['size', 'name']);
  fireEvent.mouseUp(document);
  expect(result.current.draggedColumn).toBeNull();
  reorder.mockClear();
  fireEvent.mouseMove(document, { clientX: 170, clientY, buttons: 0 });
  act(() => {
    vi.advanceTimersByTime(20);
  });
  expect(reorder).not.toHaveBeenCalled();
});

test.each(['ltr', 'rtl'])(
  'column hit-testing stays stable across rapid reversals and distant pointer positions in %s',
  (direction) => {
    vi.useFakeTimers();
    const { container, name, size } = columnHeaders(direction);
    // Simulate stale/animated child bounds far from their actual grid slots.
    vi.mocked(name.getBoundingClientRect).mockReturnValue(new DOMRect(900, 0, 100, 400));
    vi.mocked(size.getBoundingClientRect).mockReturnValue(new DOMRect(-900, 0, 100, 400));
    const reorder = vi.fn();
    const { result, rerender } = renderHook(
      ({ order }) => useColumnDragReorder({ order, onReorder: reorder }),
      { initialProps: { order: ['name', 'size'] } },
    );
    result.current.registerHeaderRef('name')(name);
    result.current.registerHeaderRef('size')(size);
    act(() => result.current.refreshRects());
    act(() => result.current.getDragHandleProps('name').onMouseDown(down(name, 250)));
    for (let i = 0; i < 12; i++) {
      const forward = i % 2 === 0;
      const right = forward !== (direction === 'rtl');
      const clientX =
        i < 6
          ? right
            ? 2000
            : -2000
          : direction === 'rtl'
            ? right
              ? 270
              : 130
            : right
              ? 170
              : 30;
      fireEvent.mouseMove(document, { clientX, clientY: i % 2 ? -500 : 1000, buttons: 1 });
      act(() => {
        vi.advanceTimersByTime(20);
      });
      const order = forward ? ['size', 'name'] : ['name', 'size'];
      expect(reorder).toHaveBeenCalledTimes(i + 1);
      expect(reorder).toHaveBeenLastCalledWith(order);
      container.append(...(forward ? [size, name] : [name, size]));
      rerender({ order });
    }
    fireEvent.mouseUp(document);
  },
);

test.each(['ltr', 'rtl'])(
  'data cells animate with their headers and stay scoped to their own table in %s',
  (direction) => {
    vi.useFakeTimers();
    const { container, name, size } = columnHeaders(direction);
    const scope = document.createElement('section');
    scope.dataset.columnReorderScope = '';
    document.body.append(scope);
    scope.append(container);
    const cell = document.createElement('span');
    cell.dataset.columnCell = 'size';
    scope.append(cell);
    const otherCell = document.createElement('span');
    otherCell.dataset.columnCell = 'size';
    document.body.append(otherCell);
    const { result, rerender, unmount } = renderHook(
      ({ order }) => useColumnDragReorder({ order }),
      { initialProps: { order: ['name', 'size'] } },
    );
    result.current.registerHeaderRef('name')(name);
    result.current.registerHeaderRef('size')(size);
    act(() => result.current.refreshRects());
    for (let i = 0; i < 4; i++) {
      const forward = i % 2 === 0;
      container.append(...(forward ? [size, name] : [name, size]));
      rerender({ order: forward ? ['size', 'name'] : ['name', 'size'] });
      const dx = (forward ? 100 : -100) * (direction === 'rtl' ? -1 : 1);
      expect(size.style.transform).toBe(`translateX(${dx}px)`);
      expect(cell.style.transform).toBe(size.style.transform);
      expect(otherCell.style.transform).toBe('');
      act(() => {
        vi.advanceTimersByTime(20);
      });
      expect(cell.style.transform).toBe('');
      expect(cell.style.transition).toBe(size.style.transition);
      expect(cell.style.transition).toBe('transform 150ms');
    }
    unmount();
    expect(cell.style.transition).toBe('');
    expect(size.style.transition).toBe('');
  },
);

test('a column slides one slot after a sideways scroll, and hiding one does not slide', () => {
  vi.useFakeTimers();
  const { container, name, size } = columnHeaders('ltr');
  let scrollLeft = 0;
  Object.defineProperty(container, 'scrollLeft', { get: () => scrollLeft });
  const { result, rerender } = renderHook(({ order }) => useColumnDragReorder({ order }), {
    initialProps: { order: ['name', 'size'] },
  });
  result.current.registerHeaderRef('name')(name);
  result.current.registerHeaderRef('size')(size);
  act(() => result.current.refreshRects());
  scrollLeft = 80;
  container.append(size, name);
  rerender({ order: ['size', 'name'] });
  expect(size.style.transform).toBe('translateX(100px)');
  act(() => {
    vi.advanceTimersByTime(200);
  });
  size.remove();
  result.current.registerHeaderRef('size')(null);
  container.style.gridTemplateColumns = '100px';
  rerender({ order: ['name'] });
  expect(name.style.transform).toBe('');
});

test.each(['ltr', 'rtl'])(
  'file drag hits the logical name cell and offsets the ghost in %s',
  (direction) => {
    document.documentElement.dir = direction;
    const list = element(direction);
    list.className = 'pane-list';
    list.dataset.side = 'b';
    const row = element(direction);
    row.className = 'row is-dir';
    row.dataset.name = 'folder';
    row.style.setProperty('--name-cell-width', '100');
    list.append(row);
    const ghost = element(direction);
    const onDrop = vi.fn();
    const { result } = renderHook(() => useDragMove(onDrop));
    result.current.ghostRef.current = ghost;
    act(() =>
      result.current.startDrag('a', ['file'], { name: 'file', isDirectory: false }, down(row, 50)),
    );
    const clientX = direction === 'rtl' ? 450 : 150;
    fireEvent.mouseMove(row, { clientX, clientY: 100, buttons: 1 });
    expect(ghost.style.transform).toContain(
      `translate(${direction === 'rtl' ? -14 : 14}px, -12px)`,
    );
    fireEvent.mouseUp(row, { clientX, clientY: 100 });
    expect(onDrop).toHaveBeenCalledWith({
      sourceSide: 'a',
      names: ['file'],
      targetSide: 'b',
      targetFolder: 'folder',
      isMove: false,
    });
    expect(result.current.dragInfo).toBeNull();
  },
);

test('useFileDragDrop reads .is-dir without scanning sorted and bounds concurrent isDir calls', async () => {
  const previousApi = window.api;
  let listener: ((_evt: OsDragDropPayload) => void) | undefined;
  let inFlight = 0;
  let maxInFlight = 0;
  const isDir = vi.fn(async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return false;
  });
  window.api = {
    ...tauriApi,
    fsLocal: {
      ...tauriApi.fsLocal,
      isDir,
      setDropAllowed: vi.fn(),
      onOsDragDrop: (cb) => {
        listener = cb;
        return () => {};
      },
    },
  };
  const pane = element('ltr', 0, 400);
  pane.className = 'pane';
  pane.dataset.side = 'a';
  const list = document.createElement('div');
  list.className = 'pane-list';
  const row = document.createElement('div');
  row.className = 'row is-dir';
  row.dataset.name = 'sub';
  list.append(row);
  pane.append(list);
  const origElementFromPoint = document.elementFromPoint;
  document.elementFromPoint = () => row;

  const onDropFiles = vi.fn();
  const { result, unmount } = renderHook(() =>
    useFileDragDrop({
      side: 'a',
      sorted: [],
      selectedNames: new Set(),
      dragMoveStart: vi.fn(),
      onDropFiles,
    }),
  );
  try {
    act(() => {
      listener?.({ type: 'over', paths: [], point: { x: 10, y: 10 } });
    });
    expect(result.current.dragOverRowName).toBe('sub');

    const paths = Array.from({ length: 40 }, (_, i) => `C:\\drop\\file-${i}.txt`);
    await act(async () => {
      listener?.({ type: 'drop', point: { x: 10, y: 10 }, paths });
      await vi.waitFor(() => expect(onDropFiles).toHaveBeenCalledTimes(1));
    });
    expect(maxInFlight).toBeLessThanOrEqual(16);
    expect(onDropFiles.mock.calls[0]?.[1]).toBe('sub');
    expect(onDropFiles.mock.calls[0]?.[0]).toHaveLength(40);
  } finally {
    unmount();
    document.elementFromPoint = origElementFromPoint;
    window.api = previousApi;
  }
});
