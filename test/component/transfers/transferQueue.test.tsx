import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import TransferQueue from '../../../src/features/transfers/TransferQueue.tsx';
import { useTransferSummary } from '../../../src/features/transfers/useTransferSummary.ts';
import {
  markConnectionDead,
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
    expect(onColumnWidthsChange).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLElement>('.transfer-col-header')?.style.gridTemplateColumns,
    ).toContain('130px');
    fireEvent.mouseMove(document, { clientX: 640, buttons: 1 });
    expect(onColumnWidthsChange).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLElement>('.transfer-col-header')?.style.gridTemplateColumns,
    ).toContain('200px');
    fireEvent.mouseUp(document);
    expect(onColumnWidthsChange).toHaveBeenCalledTimes(1);
    expect(onColumnWidthsChange).toHaveBeenLastCalledWith({ file: 420, route: 200 });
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
  protocol: 'sftp' | 'webdav' = 'sftp',
): TransferRow {
  return {
    id,
    name: id,
    startedAt,
    status,
    direction: 'up',
    protocol,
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

test('header overall progress supports customizable metrics, header context menu, monotonic batches, and collapsed visibility', () => {
  resetTransfersStoreForTests();
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  const onShowChange = vi.fn();
  const onDetailsChange = vi.fn();
  const { container, rerender, unmount } = render(
    <TransferQueue
      {...queueProps}
      height={240}
      onShowOverallProgressChange={onShowChange}
      onOverallProgressDetailsChange={onDetailsChange}
    />,
  );
  try {
    expect(container.querySelector('.transfer-overall')).toBeNull();
    expect(container.querySelector('.transfer-queue-header .toolbar-divider')).toBeNull();

    // Old completed rows keep the header quiet.
    act(() => {
      setTransfersStore({ old: { ...queueRow('old', 1, 'done'), bytes: 500, total: 500 } });
    });
    expect(container.querySelector('.transfer-overall')).toBeNull();
    expect(container.querySelector('.transfer-queue-header .toolbar-divider')).toBeNull();

    // Default (no extra details) shows divider, bar and percentage only, keeping full summary in tooltip.
    act(() => {
      setTransfersStore({
        old: { ...queueRow('old', 1, 'done'), bytes: 500, total: 500 },
        a: { ...queueRow('a', 2, 'progress'), bytes: 50, total: 100 },
        b: { ...queueRow('b', 3, 'queued'), bytes: 0, total: 100 },
      });
    });
    const bar = () => container.querySelector<HTMLElement>('.transfer-overall-track');
    expect(container.querySelector('.transfer-queue-header .toolbar-divider')).not.toBeNull();
    expect(bar()?.getAttribute('aria-valuenow')).toBe('25');
    expect(container.querySelector('.transfer-overall-pct')?.textContent).toBe('25%');
    expect(container.querySelector('.transfer-overall-stat.is-count')).toBeNull();
    expect(container.querySelector('.transfer-overall-stat.is-bytes')).toBeNull();
    expect(container.querySelector('.transfer-overall-stat.is-speed')).toBeNull();
    expect(container.querySelector('.transfer-overall-stat.is-remain')).toBeNull();
    expect(container.querySelector('.transfer-overall')?.getAttribute('data-tooltip')).toBe(
      '25% · 0/2 · 50 / 200 B',
    );

    // Right-clicking the Transfers header opens the metric menu without closing on each toggle.
    fireEvent.contextMenu(container.querySelector('.transfer-queue-header')!, {
      clientX: 40,
      clientY: 40,
    });
    const menuItem = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('.context-menu button')].find(
        (el) => el.querySelector('.menu-item-label')?.textContent === label,
      )!;
    fireEvent.click(menuItem('Files'));
    expect(onDetailsChange).toHaveBeenLastCalledWith(['count']);
    expect(container.querySelector('.transfer-overall-stat.is-count')?.textContent).toContain(
      '0/2',
    );
    fireEvent.click(menuItem('Overall progress'));
    expect(onShowChange).toHaveBeenLastCalledWith(false);
    expect(container.querySelector('.transfer-overall')).toBeNull();
    expect(container.querySelector('.transfer-queue-header .toolbar-divider')).toBeNull();
    expect(menuItem('Files').disabled).toBe(true);
    fireEvent.click(menuItem('Overall progress'));
    expect(onShowChange).toHaveBeenLastCalledWith(true);

    // Controlled all-metrics mode shows count, compact bytes, speed, and remaining time.
    rerender(
      <TransferQueue
        {...queueProps}
        height={240}
        showOverallProgress
        overallProgressDetails={['count', 'bytes', 'speed', 'remaining']}
      />,
    );
    clock.mockReturnValue(1250);
    act(() => {
      updateTransferRow('a', (row) => ({ ...row, bytes: 60 }));
    });
    clock.mockReturnValue(1500);
    act(() => {
      updateTransferRow('a', (row) => ({ ...row, bytes: 75 }));
    });
    expect(bar()?.getAttribute('aria-valuenow')).toBe('37');
    expect(container.querySelector('.transfer-overall-pct')?.textContent).toBe('37%');
    expect(container.querySelector('.transfer-overall-stat.is-count')?.textContent).toContain(
      '0/2',
    );
    expect(container.querySelector('.transfer-overall-stat.is-bytes')?.textContent).toContain(
      '75 / 200 B',
    );
    expect(container.querySelector('.transfer-overall-stat.is-speed')?.textContent).toContain('/s');
    expect(container.querySelector('.transfer-overall-stat.is-remain')?.textContent).toMatch(
      /\d{2}:\d{2}/,
    );

    // Finishing the first file keeps overall progress monotonic instead of dropping back to 0%.
    act(() => {
      updateTransferRow('a', (row) => ({ ...row, status: 'done', bytes: 100 }));
      updateTransferRow('b', (row) => ({ ...row, status: 'progress', bytes: 20 }));
    });
    expect(bar()?.getAttribute('aria-valuenow')).toBe('60');
    expect(container.querySelector('.transfer-overall-pct')?.textContent).toBe('60%');
    expect(container.querySelector('.transfer-overall-stat.is-count')?.textContent).toContain(
      '1/2',
    );

    // Pausing preserves the overall bar in warning state, even when the panel is collapsed.
    act(() => {
      updateTransferRow('b', (row) => ({ ...row, status: 'paused' }));
    });
    rerender(
      <TransferQueue
        {...queueProps}
        height={24}
        showOverallProgress
        overallProgressDetails={['count', 'bytes', 'speed', 'remaining']}
      />,
    );
    expect(container.querySelector('.transfer-overall')?.getAttribute('data-state')).toBe('paused');
    expect(container.querySelector('.transfer-overall-track .p-fill.status-paused')).not.toBeNull();
    expect(bar()?.getAttribute('aria-valuenow')).toBe('60');

    // Adding an unknown-size queued row switches the bar to indeterminate.
    act(() => {
      setTransfersStore((prev) => ({
        ...prev,
        c: { ...queueRow('c', 4, 'queued'), bytes: 0, total: undefined },
      }));
    });
    expect(bar()?.getAttribute('aria-valuenow')).toBeNull();
    expect(
      container.querySelector('.transfer-overall-track .p-fill.is-indeterminate'),
    ).not.toBeNull();
    expect(container.querySelector('.transfer-overall-pct')).toBeNull();

    // Settling the remaining transfers hides the header bar again.
    act(() => {
      updateTransferRow('b', (row) => ({ ...row, status: 'done', bytes: 100 }));
      updateTransferRow('c', (row) => ({ ...row, status: 'done', bytes: 50, total: 50 }));
    });
    expect(container.querySelector('.transfer-overall')).toBeNull();
    expect(container.querySelector('.transfer-queue-header .toolbar-divider')).toBeNull();
  } finally {
    unmount();
    clock.mockRestore();
    vi.useRealTimers();
    resetTransfersStoreForTests();
  }
});

test('header overall progress starts calmly at 0% before bytes arrive and remounts fill on indeterminate-to-determinate transitions', () => {
  resetTransfersStoreForTests();
  const { container, unmount } = render(<TransferQueue {...queueProps} height={240} />);
  try {
    // Starting a folder scan or OS drop with unknown total and 0 bytes shows 0%, not an indeterminate sweep.
    act(() => {
      setTransfersStore({
        scan: { ...queueRow('scan', 1, 'progress'), bytes: 0, total: undefined },
      });
    });
    const track = () => container.querySelector<HTMLElement>('.transfer-overall-track');
    const fill = () => container.querySelector<HTMLElement>('.transfer-overall-track .p-fill');
    expect(track()?.getAttribute('aria-valuenow')).toBe('0');
    expect(container.querySelector('.transfer-overall-pct')?.textContent).toBe('0%');
    expect(fill()?.classList.contains('is-indeterminate')).toBe(false);
    expect(fill()?.style.transform).toBe('scaleX(0)');
    const initialFill = fill();

    // Once the scan reports total size, progress stays at 0% on the same determinate bar.
    act(() => {
      updateTransferRow('scan', (row) => ({ ...row, total: 1000 }));
    });
    expect(track()?.getAttribute('aria-valuenow')).toBe('0');
    expect(fill()).toBe(initialFill);
    expect(fill()?.style.transform).toBe('scaleX(0)');

    // Streaming bytes with unknown size switches to indeterminate; learning total afterwards remounts the fill cleanly.
    act(() => {
      updateTransferRow('scan', (row) => ({ ...row, bytes: 200, total: undefined }));
    });
    const indeterminateFill = fill();
    expect(indeterminateFill).not.toBe(initialFill);
    expect(indeterminateFill?.classList.contains('is-indeterminate')).toBe(true);
    expect(container.querySelector('.transfer-overall-pct')).toBeNull();

    act(() => {
      updateTransferRow('scan', (row) => ({ ...row, bytes: 200, total: 1000 }));
    });
    const determinateFill = fill();
    expect(determinateFill).not.toBe(indeterminateFill);
    expect(determinateFill?.classList.contains('is-indeterminate')).toBe(false);
    expect(determinateFill?.style.transform).toBe('scaleX(0.2)');
    expect(container.querySelector('.transfer-overall-pct')?.textContent).toBe('20%');
  } finally {
    unmount();
    resetTransfersStoreForTests();
  }
});

test('header Retry all button shows retryable count during and after an active queue and triggers bulk retry', () => {
  resetTransfersStoreForTests();
  const onRetryAll = vi.fn();
  const { container, unmount } = render(
    <TransferQueue {...queueProps} onRetryAll={onRetryAll} height={240} />,
  );
  const retryButton = () => container.querySelector<HTMLButtonElement>('[data-action="retry-all"]');
  try {
    expect(retryButton()).toBeNull();

    // Non-retryable statuses alone (done, progress, paused) keep the button hidden.
    act(() => {
      setTransfersStore({
        running: queueRow('running', 1, 'progress'),
        done: queueRow('done', 2, 'done'),
        paused: queueRow('paused', 3, 'paused'),
      });
    });
    expect(retryButton()).toBeNull();

    // Error + stopped rows surface the button even while another transfer is still running.
    act(() => {
      setTransfersStore({
        running: queueRow('running', 1, 'progress'),
        err1: queueRow('err1', 2, 'error'),
        stop1: queueRow('stop1', 3, 'stopped'),
        deadErr: {
          id: 'deadErr',
          name: 'dead.txt',
          direction: 'up',
          protocol: 'ftp',
          connectionId: 'dead-conn',
          localFile: 'C:/dead.txt',
          remoteTarget: '/dead.txt',
          status: 'error',
          bytes: 0,
          startedAt: 4,
        },
      });
      markConnectionDead('dead-conn');
    });
    expect(retryButton()).not.toBeNull();
    expect(retryButton()?.querySelector('.transfer-retry-all-label')?.textContent).toBe(
      'Retry all (2)',
    );
    expect(retryButton()?.className).toContain('transfer-retry-all-btn');
    expect(retryButton()?.getAttribute('aria-label')).toBe('Retry all (2)');
    expect(retryButton()?.getAttribute('data-tooltip')).toBe(
      'Retry all failed and stopped transfers',
    );

    fireEvent.click(retryButton()!);
    expect(onRetryAll).toHaveBeenCalledTimes(1);

    // After the active transfer finishes, the button remains visible for remaining failures.
    act(() => {
      updateTransferRow('running', (row) => ({ ...row, status: 'done', bytes: 100 }));
    });
    expect(retryButton()?.querySelector('.transfer-retry-all-label')?.textContent).toBe(
      'Retry all (2)',
    );
    expect(retryButton()?.getAttribute('aria-label')).toBe('Retry all (2)');

    fireEvent.click(retryButton()!);
    expect(onRetryAll).toHaveBeenCalledTimes(2);

    // Once retryable rows are requeued, the button disappears.
    act(() => {
      updateTransferRow('err1', (row) => ({ ...row, status: 'queued' }));
      updateTransferRow('stop1', (row) => ({ ...row, status: 'queued' }));
    });
    expect(retryButton()).toBeNull();
  } finally {
    unmount();
    resetTransfersStoreForTests();
  }
});

test('revealFailedToken focuses and reveals the first failed transfer row and notifies onFailedRevealed', () => {
  resetTransfersStoreForTests();
  const scrollIntoView = vi
    .spyOn(HTMLElement.prototype, 'scrollIntoView')
    .mockImplementation(() => {});
  const onFailedRevealed = vi.fn();
  setTransfersStore({
    active: queueRow('active', 1, 'progress'),
    failed: queueRow('failed', 2, 'error'),
    done: queueRow('done', 3, 'done'),
  });
  const { rerender, unmount } = render(
    <TransferQueue
      {...queueProps}
      height={240}
      revealFailedToken={0}
      onFailedRevealed={onFailedRevealed}
    />,
  );
  try {
    expect(onFailedRevealed).not.toHaveBeenCalled();
    rerender(
      <TransferQueue
        {...queueProps}
        height={240}
        revealFailedToken={1}
        onFailedRevealed={onFailedRevealed}
      />,
    );
    expect(document.activeElement?.getAttribute('data-transfer-index')).toBe('1');
    expect(document.activeElement?.classList.contains('is-reveal-highlight')).toBe(true);
    fireEvent.animationEnd(document.activeElement!);
    expect(document.activeElement?.classList.contains('is-reveal-highlight')).toBe(false);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    expect(onFailedRevealed).toHaveBeenCalledTimes(1);
  } finally {
    unmount();
    scrollIntoView.mockRestore();
    resetTransfersStoreForTests();
  }
});

test('header queue controls place Retry all before Clear and Pause/Resume + Stop, and clear menu offers Clear Failed only when failed rows exist', () => {
  resetTransfersStoreForTests();
  const onPauseAll = vi.fn();
  const onResumeAll = vi.fn();
  const onStopAll = vi.fn();
  const onRetryAll = vi.fn();
  const onClearCompleted = vi.fn();
  const onClearFailed = vi.fn();
  const onClearAll = vi.fn();
  const { container, rerender, unmount } = render(
    <TransferQueue
      {...queueProps}
      onClearCompleted={onClearCompleted}
      onClearFailed={onClearFailed}
      onClearAll={onClearAll}
      onPauseAll={onPauseAll}
      onResumeAll={onResumeAll}
      onStopAll={onStopAll}
      onRetryAll={onRetryAll}
      height={240}
    />,
  );
  const pauseBtn = () =>
    container.querySelector<HTMLButtonElement>('[data-action="transfer-pause-all"]');
  const resumeBtn = () =>
    container.querySelector<HTMLButtonElement>('[data-action="transfer-resume-all"]');
  const stopBtn = () =>
    container.querySelector<HTMLButtonElement>('[data-action="transfer-stop-all"]');
  const clearBtn = () =>
    container.querySelector<HTMLButtonElement>('[data-action="transfer-clear-completed"]');
  try {
    // Idle queue: Clear and Pause/Stop sit in separate .strip-group cells and are disabled.
    expect(pauseBtn()?.disabled).toBe(true);
    expect(stopBtn()?.disabled).toBe(true);
    expect(resumeBtn()).toBeNull();
    const right = container.querySelector('.transfer-queue-header-right')!;
    const clearGroup = clearBtn()!.closest('.strip-group')!;
    const playbackGroup = pauseBtn()!.closest('.strip-group')!;
    expect(clearGroup.nextElementSibling).toBe(playbackGroup);
    expect(right.lastElementChild).toBe(playbackGroup);
    expect(pauseBtn()!.nextElementSibling).toBe(stopBtn());

    // Failed rows prepend Retry all in its own .strip-group before Clear without shifting
    // Clear or Pause/Stop; clicking the broom opens a menu with disabled Clear Completed
    // and enabled Clear Failed.
    act(() => {
      setTransfersStore({ err1: queueRow('err1', 1, 'error') });
    });
    const retryAllBtn = container.querySelector<HTMLButtonElement>('[data-action="retry-all"]');
    expect(retryAllBtn).not.toBeNull();
    const retryGroup = retryAllBtn!.closest('.strip-group')!;
    expect(retryGroup.parentElement).toBe(right);
    expect(retryGroup.nextElementSibling).toBe(clearGroup);
    expect(retryAllBtn?.className).toContain('strip-btn');
    expect(retryAllBtn?.querySelector('.transfer-retry-all-label')?.textContent).toBe(
      'Retry all (1)',
    );
    expect(retryAllBtn?.getAttribute('aria-label')).toBe('Retry all (1)');
    expect(retryAllBtn?.getAttribute('data-tooltip')).toBe(
      'Retry all failed and stopped transfers',
    );
    expect(clearBtn()?.disabled).toBe(false);
    expect(clearBtn()?.getAttribute('data-tooltip')).toBe('Clear transfers');
    expect(clearBtn()?.getAttribute('aria-label')).toBe('Clear transfers');
    expect(playbackGroup.children).toHaveLength(2);
    expect(pauseBtn()?.disabled).toBe(true);
    expect(resumeBtn()).toBeNull();
    expect(stopBtn()?.disabled).toBe(true);
    fireEvent.click(retryAllBtn!);
    expect(onRetryAll).toHaveBeenCalledTimes(1);

    // Broom opens the clear menu when failed rows exist rather than silently clearing.
    fireEvent.click(clearBtn()!);
    expect(onClearCompleted).not.toHaveBeenCalled();
    const clearCompletedItem = screen.getByRole('menuitem', {
      name: 'Clear Completed',
    }) as HTMLButtonElement;
    const clearFailedItem = screen.getByRole('menuitem', {
      name: 'Clear Failed',
    }) as HTMLButtonElement;
    const clearAllFailedOnlyItem = screen.getByRole('menuitem', {
      name: 'Clear All',
    }) as HTMLButtonElement;
    expect(clearCompletedItem.disabled).toBe(true);
    expect(clearFailedItem.disabled).toBe(false);
    expect(clearAllFailedOnlyItem.disabled).toBe(false);
    fireEvent.click(clearFailedItem);
    expect(onClearFailed).toHaveBeenCalledTimes(1);

    // When both failed and completed rows exist, Clear Completed, Clear Failed, and Clear All are enabled.
    act(() => {
      setTransfersStore({
        err1: queueRow('err1', 1, 'error'),
        done1: queueRow('done1', 2, 'done'),
      });
    });
    expect(
      container.querySelector('[data-action="retry-all"] .transfer-retry-all-label')?.textContent,
    ).toBe('Retry all (1)');
    expect(clearBtn()?.getAttribute('data-tooltip')).toBe('Clear transfers');
    expect(clearBtn()?.getAttribute('aria-label')).toBe('Clear transfers');
    fireEvent.click(clearBtn()!);
    const clearCompletedEnabled = screen.getByRole('menuitem', {
      name: 'Clear Completed',
    }) as HTMLButtonElement;
    const clearAllItem = screen.getByRole('menuitem', {
      name: 'Clear All',
    }) as HTMLButtonElement;
    expect(clearCompletedEnabled.disabled).toBe(false);
    expect(clearAllItem.disabled).toBe(false);
    fireEvent.click(clearAllItem);
    expect(onClearAll).toHaveBeenCalledTimes(1);
    expect(onClearCompleted).not.toHaveBeenCalled();

    fireEvent.click(clearBtn()!);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Clear Completed' }));
    expect(onClearCompleted).toHaveBeenCalledTimes(1);

    // If failed rows disappear externally while the clear menu is open, the menu resets
    // and never pops back open spontaneously on a later failure.
    fireEvent.click(clearBtn()!);
    expect(screen.getByRole('menuitem', { name: 'Clear Failed' })).not.toBeNull();
    act(() => {
      setTransfersStore({ done1: queueRow('done1', 2, 'done') });
    });
    expect(screen.queryByRole('menuitem', { name: 'Clear Failed' })).toBeNull();
    act(() => {
      setTransfersStore({ err2: queueRow('err2', 3, 'error') });
    });
    expect(screen.queryByRole('menuitem', { name: 'Clear Failed' })).toBeNull();

    // When only completed/stopped rows exist (no errors), broom clears directly in 1 click.
    act(() => {
      setTransfersStore({ done1: queueRow('done1', 2, 'done') });
    });
    expect(clearBtn()?.getAttribute('aria-haspopup')).toBeNull();
    expect(clearBtn()?.getAttribute('data-tooltip')).toBe('Clear Completed');
    expect(clearBtn()?.getAttribute('aria-label')).toBe('Clear Completed');
    fireEvent.click(clearBtn()!);
    expect(onClearCompleted).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('menuitem', { name: 'Clear Failed' })).toBeNull();

    // Active pausable transfer arms and enables both Pause and Stop.
    act(() => {
      setTransfersStore({ active: queueRow('active', 1, 'progress') });
    });
    expect(pauseBtn()?.disabled).toBe(false);
    expect(pauseBtn()?.className).toContain('armed');
    expect(stopBtn()?.disabled).toBe(false);
    expect(stopBtn()?.className).toContain('armed');
    fireEvent.click(pauseBtn()!);
    fireEvent.click(stopBtn()!);
    expect(onPauseAll).toHaveBeenCalledTimes(1);
    expect(onStopAll).toHaveBeenCalledTimes(1);

    // Non-pausable active WebDAV upload disables Pause with the WebDAV tooltip while Stop stays armed.
    act(() => {
      setTransfersStore({
        dav: queueRow('dav', 1, 'progress', 'webdav'),
      });
    });
    expect(pauseBtn()?.disabled).toBe(true);
    expect(pauseBtn()?.getAttribute('data-tooltip')).toBe('Pause is not supported by WebDAV');
    expect(pauseBtn()?.getAttribute('aria-label')).toBe('Pause is not supported by WebDAV');
    expect(stopBtn()?.disabled).toBe(false);

    // Non-WebDAV non-pausable transfer (local copy) uses the general pause-unsupported tooltip.
    act(() => {
      setTransfersStore({
        local: {
          id: 'local',
          direction: 'local',
          name: 'local.bin',
          localFile: 'C:\\a\\local.bin',
          localTarget: 'D:\\b\\local.bin',
          status: 'progress',
          bytes: 50,
          total: 100,
          startedAt: 1,
        },
      });
    });
    expect(pauseBtn()?.disabled).toBe(true);
    expect(pauseBtn()?.getAttribute('data-tooltip')).toBe('Current transfers do not support pause');
    expect(pauseBtn()?.getAttribute('aria-label')).toBe('Current transfers do not support pause');
    expect(stopBtn()?.disabled).toBe(false);

    // Paused transfer switches slot 1 to Resume while Stop stays armed, even when collapsed and narrow.
    act(() => {
      setTransfersStore({ paused: queueRow('paused', 1, 'paused') });
    });
    rerender(
      <TransferQueue
        {...queueProps}
        onClearCompleted={onClearCompleted}
        onClearFailed={onClearFailed}
        onPauseAll={onPauseAll}
        onResumeAll={onResumeAll}
        onStopAll={onStopAll}
        onRetryAll={onRetryAll}
        height={24}
        narrow
      />,
    );
    expect(pauseBtn()).toBeNull();
    expect(resumeBtn()?.disabled).toBe(false);
    expect(resumeBtn()?.className).toContain('armed');
    expect(stopBtn()?.disabled).toBe(false);
    fireEvent.click(resumeBtn()!);
    expect(onResumeAll).toHaveBeenCalledTimes(1);
  } finally {
    unmount();
    resetTransfersStoreForTests();
  }
});

test('header context menu toggles compact rows, hides .t-sub, and recalculates virtual row height in wide and narrow modes', () => {
  resetTransfersStoreForTests();
  setTransfersStore({
    err: { ...queueRow('err', 1, 'error'), errorMessage: 'Permission denied' },
    stop: queueRow('stop', 2, 'stopped'),
  });
  const onCompactChange = vi.fn();
  const { container, rerender, unmount } = render(
    <TransferQueue {...queueProps} height={240} onCompactRowsChange={onCompactChange} />,
  );
  try {
    expect(container.querySelector('.transfer-queue.compact')).toBeNull();
    expect(container.querySelectorAll('.t-sub')).toHaveLength(2);

    fireEvent.contextMenu(container.querySelector('.transfer-queue-header')!);
    const compactItem = () =>
      [...document.querySelectorAll<HTMLButtonElement>('.context-menu button')].find(
        (el) => el.querySelector('.menu-item-label')?.textContent === 'Compact rows',
      )!;
    expect(compactItem().getAttribute('aria-checked')).toBe('false');

    fireEvent.click(compactItem());
    expect(onCompactChange).toHaveBeenLastCalledWith(true);
    expect(container.querySelector('.transfer-queue.compact')).not.toBeNull();
    expect(container.querySelectorAll('.t-sub')).toHaveLength(0);
    expect(compactItem().getAttribute('aria-checked')).toBe('true');

    fireEvent.click(compactItem());
    expect(onCompactChange).toHaveBeenLastCalledWith(false);
    expect(container.querySelector('.transfer-queue.compact')).toBeNull();
    expect(container.querySelectorAll('.t-sub')).toHaveLength(2);

    // Virtualized queues (>200 rows) switch inline rowHeight from 38px -> 24px (wide)
    // and 32px -> 22px (narrow), and clamp scrollTop when shrinking near the bottom.
    act(() => {
      setTransfersStore(
        Object.fromEntries(
          Array.from({ length: 500 }, (_, i) => [
            `v-${i}`,
            { ...queueRow(`v-${i}`, i, 'error'), errorMessage: 'Disk full' },
          ]),
        ),
      );
    });
    rerender(<TransferQueue {...queueProps} height={240} compactRows={false} />);
    const list = container.querySelector<HTMLElement>('.transfer-list')!;
    expect(container.querySelector<HTMLElement>('.transfer-item')?.style.height).toBe('38px');
    fireEvent.scroll(list, { target: { scrollTop: 500 * 38 - 240 } });

    rerender(<TransferQueue {...queueProps} height={240} compactRows />);
    expect(container.querySelector<HTMLElement>('.transfer-item')?.style.height).toBe('24px');
    expect(container.querySelectorAll('.t-sub')).toHaveLength(0);
    expect(list.scrollTop).toBe(500 * 24 - 240);
    expect(container.querySelector('[data-transfer-index="499"]')).not.toBeNull();
    expect(container.querySelectorAll('.transfer-item').length).toBeGreaterThanOrEqual(10);

    // Also handles browser pre-clamped DOM scrollTop (where list.scrollTop already shrank to
    // maxScroll before useLayoutEffect runs, while React's scrollTop state was still at 500 * 38).
    rerender(<TransferQueue {...queueProps} height={240} compactRows={false} />);
    fireEvent.scroll(list, { target: { scrollTop: 500 * 38 - 240 } });
    list.scrollTop = 500 * 24 - 240;
    rerender(<TransferQueue {...queueProps} height={240} compactRows />);
    expect(container.querySelector('[data-transfer-index="499"]')).not.toBeNull();
    expect(container.querySelectorAll('.transfer-item').length).toBeGreaterThanOrEqual(10);

    rerender(<TransferQueue {...queueProps} height={240} narrow compactRows />);
    expect(container.querySelector<HTMLElement>('.transfer-item')?.style.height).toBe('22px');
  } finally {
    unmount();
    resetTransfersStoreForTests();
  }
});
