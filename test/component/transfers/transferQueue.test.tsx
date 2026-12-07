import { act, fireEvent, render, renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import TransferQueue from '../../../src/features/transfers/TransferQueue.tsx';
import { useTransferSummary } from '../../../src/features/transfers/useTransferSummary.ts';
import {
  rememberConnectionLabels,
  resetTransfersStoreForTests,
  setTransfersStore,
  updateTransferRow,
} from '../../../src/features/transfers/transferStore.ts';
import type { TransferRow } from '../../../src/features/transfers/transferStore.ts';

test('speed ordering follows progress and invalidates when both transfers stall', () => {
  resetTransfersStoreForTests();
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  setTransfersStore({ a: queueRow('a', 1, 'progress'), b: queueRow('b', 2, 'progress') });
  const { container, unmount } = render(<TransferQueue {...queueProps} />);
  try {
    clock.mockReturnValue(1250);
    act(() => {
      updateTransferRow('a', (row) => ({ ...row, bytes: 100 }));
      updateTransferRow('b', (row) => ({ ...row, bytes: 100 }));
    });
    clock.mockReturnValue(1500);
    act(() => {
      updateTransferRow('a', (row) => ({ ...row, bytes: 300 }));
      updateTransferRow('b', (row) => ({ ...row, bytes: 600 }));
    });
    const header = container.querySelector('[data-column-key="speed"]')!;
    fireEvent.click(header);
    expect(names(container)).toEqual(['a', 'b']);
    fireEvent.click(header);
    expect(names(container)).toEqual(['b', 'a']);
    clock.mockReturnValue(4000);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(names(container)).toEqual(['a', 'b']);
  } finally {
    unmount();
    clock.mockRestore();
    vi.useRealTimers();
    resetTransfersStoreForTests();
  }
});

test('10k mixed rows stay virtualized through scrolling, keyboard navigation and progress', () => {
  resetTransfersStoreForTests();
  setTransfersStore(
    Object.fromEntries(
      Array.from({ length: 10_000 }, (_, i) => {
        const id = `row-${i}`;
        return [id, queueRow(id, i, i % 10 ? 'paused' : 'error')];
      }),
    ),
  );
  const { container, unmount } = render(<TransferQueue {...queueProps} height={240} narrow />);
  try {
    const list = container.querySelector<HTMLElement>('.transfer-list')!;
    expect(container.querySelectorAll('.transfer-item').length).toBeLessThan(30);
    fireEvent.scroll(list, { target: { scrollTop: 80_000 } });
    expect(container.querySelectorAll('.transfer-item').length).toBeLessThan(30);
    fireEvent.keyDown(list, { key: 'End' });
    expect(container.querySelector('[data-transfer-index="9999"]')).not.toBeNull();
    expect(document.activeElement?.getAttribute('data-transfer-index')).toBe('9999');
    fireEvent.keyDown(list, { key: 'Home' });
    expect(document.activeElement?.getAttribute('data-transfer-index')).toBe('0');
    act(() => updateTransferRow('row-9999', (row) => ({ ...row, bytes: 42 })));
    expect(container.querySelectorAll('.transfer-item').length).toBeLessThan(30);
  } finally {
    unmount();
    resetTransfersStoreForTests();
  }
});

test('resizing another column preserves the rendered width of the flexible File column', () => {
  resetTransfersStoreForTests();
  setTransfersStore({
    one: {
      id: 'one',
      name: 'file',
      direction: 'up',
      status: 'done',
      protocol: 'sftp',
      connectionId: 'connection',
      localFile: 'C:/file',
      remoteTarget: '/file',
      bytes: 1,
      startedAt: 1,
    },
  });
  const onColumnWidthsChange = vi.fn();
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const { container, unmount } = render(
    <TransferQueue
      onRetry={() => {}}
      onPause={() => {}}
      onStop={() => {}}
      onClearCompleted={() => {}}
      onColumnWidthsChange={onColumnWidthsChange}
    />,
  );
  try {
    const file = container.querySelector<HTMLElement>('[data-column-key="file"]')!;
    vi.spyOn(file, 'getBoundingClientRect').mockReturnValue({ width: 420 } as DOMRect);
    const handle = container.querySelector('[data-column-key="route"] .col-resize-handle')!;
    fireEvent.mouseDown(handle, { clientX: 600, button: 0 });
    fireEvent.mouseMove(document, { clientX: 570, buttons: 1 });
    expect(onColumnWidthsChange).toHaveBeenLastCalledWith({ file: 420, route: 130 });
    fireEvent.mouseMove(document, { clientX: 640, buttons: 1 });
    expect(onColumnWidthsChange).toHaveBeenLastCalledWith({ file: 420, route: 200 });
    fireEvent.mouseUp(document);
    fireEvent.doubleClick(handle);
    expect(onColumnWidthsChange.mock.lastCall?.[0].file).toBe(420);
  } finally {
    fireEvent.mouseUp(document);
    unmount();
    canvas.mockRestore();
    resetTransfersStoreForTests();
  }
});

test('stalled speed timer exists only while a transfer is in progress', () => {
  resetTransfersStoreForTests();
  const start = vi.spyOn(window, 'setInterval');
  const stop = vi.spyOn(window, 'clearInterval');
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const row: TransferRow = {
    id: 'one',
    name: 'file',
    direction: 'up',
    status: 'progress',
    protocol: 'sftp',
    connectionId: 'connection',
    localFile: 'C:\\file',
    remoteTarget: '/file',
    bytes: 0,
    startedAt: 1,
  };
  try {
    const { unmount } = render(
      <TransferQueue
        onRetry={() => {}}
        onPause={() => {}}
        onStop={() => {}}
        onClearCompleted={() => {}}
      />,
    );
    expect(start.mock.calls.filter((call) => call[1] === 1000)).toHaveLength(0);
    act(() => setTransfersStore({ one: row }));
    const index = start.mock.calls.findIndex((call) => call[1] === 1000);
    expect(index).toBeGreaterThanOrEqual(0);
    const timer = start.mock.results[index]!.value;
    act(() => setTransfersStore({ one: { ...row, status: 'done' } }));
    expect(stop).toHaveBeenCalledWith(timer);
    unmount();
  } finally {
    start.mockRestore();
    stop.mockRestore();
    canvas.mockRestore();
    resetTransfersStoreForTests();
  }
});

test('a transfer keeps naming its server after that connection closes', () => {
  resetTransfersStoreForTests();
  const row: TransferRow = {
    id: 'one',
    name: 'file',
    direction: 'up',
    status: 'done',
    protocol: 'sftp',
    connectionId: 'connection',
    localFile: 'C:/file',
    remoteTarget: '/file',
    bytes: 1,
    startedAt: 1,
  };
  setTransfersStore({ one: row });
  const queue = (connectionLabels: ReadonlyMap<string, string>) => (
    <TransferQueue
      onRetry={() => {}}
      onPause={() => {}}
      onStop={() => {}}
      onClearCompleted={() => {}}
      connectionLabels={connectionLabels}
    />
  );
  try {
    const open = new Map([['connection', 'Production']]);
    rememberConnectionLabels(open);
    const { container, rerender } = render(queue(open));
    const cell = () => container.querySelector('.t-route')?.getAttribute('aria-label');
    const route = '⁨C:\\⁩ → ⁨Production⁩';
    expect(cell()).toBe(route);
    rerender(queue(new Map()));
    expect(cell()).toBe(route);
  } finally {
    resetTransfersStoreForTests();
  }
});

function queueRow(
  id: string,
  startedAt: number,
  status: TransferRow['status'] = 'queued',
): TransferRow {
  return {
    id,
    name: id,
    startedAt,
    status,
    direction: 'up',
    protocol: 'sftp',
    connectionId: id,
    localFile: id,
    remoteTarget: '/' + id,
    bytes: startedAt,
    total: 100 + startedAt,
  };
}

const queueProps = {
  onRetry: () => {},
  onPause: () => {},
  onStop: () => {},
  onClearCompleted: () => {},
};
const names = (container: HTMLElement) =>
  [...container.querySelectorAll('.t-name')].map((el) => el.textContent);

test('queue order puts running and paused rows first, newest within each status, and completed rows last', () => {
  resetTransfersStoreForTests();
  const old = queueRow('old', 1, 'progress'),
    newer = queueRow('new', 2),
    done = queueRow('done', 3, 'done');
  setTransfersStore({ old, newer, done });
  const { container, unmount } = render(<TransferQueue {...queueProps} />);
  try {
    expect(names(container)).toEqual(['old', 'new', 'done']);
    act(() => setTransfersStore({ old, newer, done, latest: queueRow('latest', 4) }));
    expect(names(container)).toEqual(['old', 'latest', 'new', 'done']);
    act(() =>
      setTransfersStore({
        old,
        newer: { ...newer, status: 'done' },
        done,
        latest: queueRow('latest', 4),
      }),
    );
    expect(names(container)).toEqual(['old', 'latest', 'done', 'new']);
    act(() =>
      setTransfersStore({
        old: { ...old, status: 'done' },
        latest: queueRow('latest', 4, 'progress'),
        running: queueRow('running', 5, 'progress'),
        queued: queueRow('queued', 20),
        paused: queueRow('paused', 21, 'paused'),
        error: queueRow('error', 22, 'error'),
        stopped: queueRow('stopped', 23, 'stopped'),
        cancelling: queueRow('cancelling', 24, 'cancelling'),
        done,
      }),
    );
    expect(names(container)).toEqual([
      'cancelling',
      'paused',
      'running',
      'latest',
      'queued',
      'error',
      'stopped',
      'done',
      'old',
    ]);
    expect(container.querySelector('.transfer-new-items')).toBeNull();
    // Pausing a running row leaves it where it was.
    act(() =>
      setTransfersStore({
        old: queueRow('old', 1, 'progress'),
        newer: queueRow('new', 2, 'paused'),
      }),
    );
    expect(names(container)).toEqual(['new', 'old']);
  } finally {
    unmount();
    resetTransfersStoreForTests();
  }
});

test('all data headers sort in both directions and the third click restores queue order', () => {
  resetTransfersStoreForTests();
  setTransfersStore({ a: queueRow('file10', 10, 'done'), b: queueRow('file2', 2, 'paused') });
  const { container, unmount } = render(
    <TransferQueue {...queueProps} onColumnWidthsChange={() => {}} />,
  );
  try {
    expect(
      [...container.querySelectorAll('[data-column-key]')]
        .map((el) => el.getAttribute('data-column-key'))
        .slice(0, 2),
    ).toEqual(['file', 'route']);
    for (const key of ['file', 'route', 'size', 'transferred', 'progress', 'speed', 'remaining']) {
      const header = container.querySelector('[data-column-key="' + key + '"]')!;
      fireEvent.click(header);
      expect(header.getAttribute('aria-pressed')).toBe('true');
      if (!['speed', 'remaining'].includes(key))
        expect(names(container)).toEqual(['file2', 'file10']);
      fireEvent.click(header);
      if (!['speed', 'remaining'].includes(key))
        expect(names(container)).toEqual(['file10', 'file2']);
      fireEvent.click(header);
      expect(header.getAttribute('aria-pressed')).toBe('false');
      expect(names(container)).toEqual(['file2', 'file10']);
    }
    const file = container.querySelector('[data-column-key="file"]')!;
    fireEvent.keyDown(file, { key: 'Enter' });
    expect(file.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(file.querySelector('.col-resize-handle')!);
    expect(file.querySelector('.sort-indicator.desc')).toBeNull();
  } finally {
    unmount();
    resetTransfersStoreForTests();
  }
});

test('header context menu hides and restores File in headers and rows', () => {
  resetTransfersStoreForTests();
  setTransfersStore({ one: queueRow('one', 1) });
  const changed = vi.fn();
  const { container, unmount } = render(
    <TransferQueue {...queueProps} onHiddenColumnsChange={changed} />,
  );
  try {
    const open = () =>
      fireEvent.contextMenu(container.querySelector('.transfer-col-header')!, {
        clientX: 20,
        clientY: 20,
      });
    const fileOption = () =>
      [...document.querySelectorAll('.context-menu button')].find(
        (el) => el.querySelector('.menu-item-label')?.textContent === 'File',
      )!;
    open();
    fireEvent.click(fileOption());
    expect(changed).toHaveBeenLastCalledWith(['file']);
    expect(container.querySelector('[data-column-key="file"]')).toBeNull();
    expect(container.querySelector('.t-file')).toBeNull();
    open();
    fireEvent.click(fileOption());
    expect(changed).toHaveBeenLastCalledWith([]);
    expect(container.querySelector('[data-column-key="file"]')).not.toBeNull();
    expect(container.querySelector('.t-file')).not.toBeNull();
  } finally {
    unmount();
    resetTransfersStoreForTests();
  }
});

test('reset widths fit labels and status pills while restoring flexible File', () => {
  resetTransfersStoreForTests();
  setTransfersStore({ one: queueRow('one', 1) });
  const measureText = vi.fn(() => ({ width: 240 }) as TextMetrics);
  const canvas = vi
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({ measureText } as unknown as CanvasRenderingContext2D);
  const changed = vi.fn();
  const view = render(
    <TransferQueue
      {...queueProps}
      columnWidths={{ file: 400, route: 180 }}
      onColumnWidthsChange={changed}
    />,
  );
  try {
    const grid = () =>
      view.container.querySelector<HTMLElement>('.transfer-col-header')!.style.gridTemplateColumns;
    expect(grid()).toContain('400px 180px');
    view.rerender(
      <TransferQueue {...queueProps} columnWidths={{}} onColumnWidthsChange={changed} />,
    );
    expect(grid()).toContain('minmax(253px, 1fr) 253px');
    expect(
      view.container.querySelector<HTMLElement>('.transfer-item')!.style.gridTemplateColumns,
    ).toBe(grid());
    expect(changed).not.toHaveBeenCalled();
    expect(measureText).toHaveBeenCalled();
    const savedWidths = { file: 400, route: 180, transferred: 80 };
    view.rerender(
      <TransferQueue {...queueProps} columnWidths={savedWidths} onColumnWidthsChange={changed} />,
    );
    const click = (key: string) =>
      fireEvent.click(view.container.querySelector('[data-column-key="' + key + '"]')!);
    click('transferred');
    expect(changed).toHaveBeenLastCalledWith({ ...savedWidths, transferred: 253 });
    view.rerender(
      <TransferQueue
        {...queueProps}
        columnWidths={{ ...savedWidths, transferred: 253 }}
        onColumnWidthsChange={changed}
      />,
    );
    click('route');
    expect(changed).toHaveBeenLastCalledWith({ ...savedWidths, route: 253 });
    // Resizing the auto-widened column manually must survive changing the sort.
    view.rerender(
      <TransferQueue
        {...queueProps}
        columnWidths={{ ...savedWidths, route: 300 }}
        onColumnWidthsChange={changed}
      />,
    );
    changed.mockClear();
    click('file');
    expect(changed).not.toHaveBeenCalled();
    click('transferred');
    expect(changed).toHaveBeenLastCalledWith({ ...savedWidths, route: 300, transferred: 253 });
    view.rerender(
      <TransferQueue
        {...queueProps}
        columnWidths={{ ...savedWidths, route: 300, transferred: 253 }}
        onColumnWidthsChange={changed}
      />,
    );
    click('transferred');
    click('transferred');
    expect(changed).toHaveBeenLastCalledWith({ ...savedWidths, route: 300 });
  } finally {
    view.unmount();
    canvas.mockRestore();
    resetTransfersStoreForTests();
  }
});

test('direction arrow is pinned before Route and File, while Status stays sortable', () => {
  resetTransfersStoreForTests();
  setTransfersStore({ one: queueRow('one', 1, 'progress') });
  const view = render(
    <TransferQueue
      {...queueProps}
      onColumnOrderChange={() => {}}
      onColumnWidthsChange={() => {}}
    />,
  );
  try {
    const header = view.container.querySelector('.transfer-col-header')!;
    const first = header.firstElementChild!;
    expect(first.className).toBe('col-direction');
    expect(first.getAttribute('role')).toBeNull();
    expect(first.getAttribute('data-reorderable')).toBeNull();
    expect(first.querySelector('.col-resize-handle')).toBeNull();
    const row = view.container.querySelector('.transfer-item')!;
    expect(row.firstElementChild?.className).toBe('t-direction');
    expect(row.firstElementChild?.querySelector('.dir-icon.dir-up')).not.toBeNull();
    expect(row.querySelector('.t-file .dir-icon')).toBeNull();
    expect(header.querySelector('[data-column-key="status"]')?.getAttribute('role')).toBe('button');
    expect(row.querySelector('.status-tag')?.textContent).toBe('Upload');
  } finally {
    view.unmount();
    resetTransfersStoreForTests();
  }
});

test('resized columns expand the last column to actions with no filler and alternate row striping', () => {
  resetTransfersStoreForTests();
  setTransfersStore({
    a: queueRow('a', 1, 'progress'),
    b: queueRow('b', 2, 'done'),
    c: queueRow('c', 3, 'done'),
  });
  const view = render(<TransferQueue {...queueProps} columnWidths={{ file: 220 }} />);
  try {
    expect(view.container.querySelectorAll('.col-filler')).toHaveLength(0);
    const header = view.container.querySelector<HTMLElement>('.transfer-col-header')!;
    const tracks = header.style.gridTemplateColumns.split(/\s+(?![^()]*\))/);
    expect(tracks[tracks.length - 2]).toMatch(/^minmax\(\d+px, 1fr\)$/);
    const rows = Array.from(view.container.querySelectorAll<HTMLElement>('.transfer-item'));
    expect(rows.map((r) => r.classList.contains('is-alt'))).toEqual([false, true, false]);
  } finally {
    view.unmount();
    resetTransfersStoreForTests();
  }
});

test('byte-only progress ticks skip TransferQueue sorting, useTransferSummary rerenders, and unchanged cell truncation measurements', () => {
  resetTransfersStoreForTests();
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  const largeRow: TransferRow = {
    ...queueRow('active', 1, 'progress'),
    bytes: 10 * 1024 * 1024,
    total: 100 * 1024 * 1024,
  };
  setTransfersStore({ active: largeRow, sibling: queueRow('sibling', 2, 'done') });
  let summaryRenders = 0;
  const summaryHook = renderHook(() => {
    summaryRenders += 1;
    return useTransferSummary();
  });
  const { container, unmount } = render(<TransferQueue {...queueProps} />);
  const sortSpy = vi.spyOn(Array.prototype, 'sort');
  const rangeMeasure = vi.spyOn(Range.prototype, 'getBoundingClientRect');
  try {
    summaryRenders = 0;
    sortSpy.mockClear();
    rangeMeasure.mockClear();

    // Small byte increments keep formatted MB strings identical and must not trigger
    // queue re-sorting, summary rerenders, or truncation range re-measurements.
    clock.mockReturnValue(1050);
    act(() => {
      updateTransferRow('active', (row) => ({ ...row, bytes: row.bytes + 512 }));
      updateTransferRow('active', (row) => ({ ...row, bytes: row.bytes + 512 }));
    });
    expect(summaryRenders).toBe(0);
    expect(sortSpy).not.toHaveBeenCalled();
    expect(rangeMeasure).not.toHaveBeenCalled();

    // Speed updates on a visible row still appear in static queue sort and drop to 0 on stall
    // without re-sorting TransferQueue.
    clock.mockReturnValue(1250);
    act(() => {
      updateTransferRow('active', (row) => ({ ...row, bytes: row.bytes + 200_000 }));
    });
    clock.mockReturnValue(1500);
    act(() => {
      updateTransferRow('active', (row) => ({ ...row, bytes: row.bytes + 500_000 }));
    });
    expect(container.querySelector('.t-speed')?.textContent).not.toBe('—');
    expect(summaryRenders).toBe(0);
    expect(sortSpy).not.toHaveBeenCalled();

    clock.mockReturnValue(4000);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(container.querySelector('.t-speed')?.textContent).toBe('0 B/s');
    expect(sortSpy).not.toHaveBeenCalled();

    // Switching to a dynamic sort subscribes the queue to byte progress ticks again.
    fireEvent.click(container.querySelector('[data-column-key="transferred"]')!);
    sortSpy.mockClear();
    clock.mockReturnValue(4250);
    act(() => {
      updateTransferRow('active', (row) => ({ ...row, bytes: row.bytes + 1_000_000 }));
    });
    expect(sortSpy).toHaveBeenCalled();
  } finally {
    summaryHook.unmount();
    unmount();
    sortSpy.mockRestore();
    rangeMeasure.mockRestore();
    clock.mockRestore();
    vi.useRealTimers();
    resetTransfersStoreForTests();
  }
});

test('keyboard navigation works for small non-virtualized queues and avoids top scroll jumps in virtualized queues', () => {
  resetTransfersStoreForTests();
  const scrollIntoView = vi
    .spyOn(HTMLElement.prototype, 'scrollIntoView')
    .mockImplementation(() => {});
  try {
    setTransfersStore(
      Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => {
          const id = `small-${i}`;
          return [id, queueRow(id, 5 - i, 'queued')];
        }),
      ),
    );
    const small = render(<TransferQueue {...queueProps} height={240} />);
    const smallList = small.container.querySelector<HTMLElement>('.transfer-list')!;
    fireEvent.keyDown(smallList, { key: 'ArrowDown' });
    expect(document.activeElement?.getAttribute('data-transfer-index')).toBe('0');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement?.getAttribute('data-transfer-index')).toBe('1');
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement?.getAttribute('data-transfer-index')).toBe('4');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement?.getAttribute('data-transfer-index')).toBe('3');
    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(document.activeElement?.getAttribute('data-transfer-index')).toBe('0');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });

    // Inner row action buttons must not be hijacked by list arrow keys.
    const innerButton = small.container.querySelector<HTMLElement>('.transfer-item button');
    if (innerButton) {
      innerButton.focus();
      fireEvent.keyDown(innerButton, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(innerButton);
    }

    // Crossing the 200-item virtualization threshold after focus leaves must not steal focus back.
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    act(() => {
      setTransfersStore(
        Object.fromEntries(
          Array.from({ length: 210 }, (_, i) => {
            const id = `grow-${i}`;
            return [id, queueRow(id, 210 - i, 'queued')];
          }),
        ),
      );
    });
    expect(document.activeElement).toBe(outside);
    outside.remove();

    // Collapsed transfer queue disables keyboard list navigation.
    small.rerender(<TransferQueue {...queueProps} height={24} />);
    expect(smallList.tabIndex).toBe(-1);
    small.unmount();

    // Virtualized (> 200 rows): stepping within the visible viewport must not jump scrollTop.
    setTransfersStore(
      Object.fromEntries(
        Array.from({ length: 250 }, (_, i) => {
          const id = `big-${i}`;
          return [id, queueRow(id, 250 - i, 'queued')];
        }),
      ),
    );
    const big = render(<TransferQueue {...queueProps} height={240} />);
    const bigList = big.container.querySelector<HTMLElement>('.transfer-list')!;
    Object.defineProperty(bigList, 'clientHeight', { configurable: true, value: 240 });
    bigList.scrollTop = 0;

    fireEvent.keyDown(bigList, { key: 'ArrowDown' });
    expect(document.activeElement?.getAttribute('data-transfer-index')).toBe('0');
    expect(bigList.scrollTop).toBe(0);

    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement?.getAttribute('data-transfer-index')).toBe('1');
    expect(bigList.scrollTop).toBe(0);

    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement?.getAttribute('data-transfer-index')).toBe('2');
    expect(bigList.scrollTop).toBe(0);

    // Moving past the bottom edge scrolls just enough to reveal the target row.
    fireEvent.keyDown(document.activeElement!, { key: 'PageDown' });
    expect(Number(document.activeElement?.getAttribute('data-transfer-index'))).toBeGreaterThan(2);
    expect(bigList.scrollTop).toBeGreaterThan(0);
    big.unmount();
  } finally {
    scrollIntoView.mockRestore();
    resetTransfersStoreForTests();
  }
});
