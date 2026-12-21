import { useState, type MouseEvent as ReactMouseEvent } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { withTextMetrics } from '../helpers/canvas.ts';
import { makeTab } from '../../../src/features/file-browser/panes/paneModel.ts';
import { useClearPaneSelection } from '../../../src/features/file-browser/panes/usePaneRuntimeEffects.ts';

let scale = 1;
vi.mock('../../../src/platform/interfaceScale.ts', () => ({ getInterfaceScale: () => scale }));
vi.mock('../../../src/features/settings/index.ts', () => ({
  useDateFormatter: () => () => '2026-01-01',
}));

import useFileColumns from '../../../src/features/file-browser/components/useFileColumns.ts';
import type { ColumnKey } from '../../../src/features/file-browser/components/fileListModel.ts';

const COLUMN_LABELS: Record<ColumnKey, string> = {
  size: 'Size',
  modifiedAt: 'Modified',
  addedAt: 'Date added',
  group: 'Group',
  createdAt: 'Created',
  type: 'Type',
  permissions: 'Permissions',
  owner: 'Owner',
};

const t = (key: string) => (key === 'filePane.columnName' ? 'Filename' : key);

function makeHeaderEvent(target: HTMLElement): ReactMouseEvent<HTMLElement> {
  return {
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    currentTarget: target,
    button: 0,
    clientX: 200,
  } as unknown as ReactMouseEvent<HTMLElement>;
}

describe('useFileColumns', () => {
  afterEach(() => {
    scale = 1;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  test('autoFitColumn divides measured widths by interface scale and reserves room for the header label and sort chevron', () => {
    withTextMetrics((text) => text.length * 10);

    const onColumnWidthsChange = vi.fn();
    const { result } = renderHook(() =>
      useFileColumns({
        availableColumns: ['size', 'modifiedAt'],
        visibleColumns: ['size', 'modifiedAt'],
        columnWidths: { name: 200, size: 80, modifiedAt: 120 },
        onColumnWidthsChange,
        sortKey: 'name',
        sortDir: 'asc',
        nameAscExplicit: false,
        rows: [{ name: 'a.txt', isDirectory: false, size: 12 }],
        columnLabels: COLUMN_LABELS,
        t,
      }),
    );

    const header = document.createElement('div');
    const resizer = document.createElement('div');
    header.appendChild(resizer);
    document.body.appendChild(header);

    // Header "Filename" (8 chars = 80px) is wider than cell "a.txt" (5 chars = 50px):
    // must keep label + 8px padding + 13px sort-chevron reserve = 101px at scale 1.
    scale = 1;
    act(() => result.current.autoFitColumn('name')(makeHeaderEvent(resizer)));
    expect(onColumnWidthsChange).toHaveBeenLastCalledWith({
      name: 101,
      size: 80,
      modifiedAt: 120,
    });

    // At scale 1.5, canvas returns scaled px (80px -> ceil(80 / 1.5) = 54px),
    // so label min width is 54 + 8 + 13 = 75px rather than inflating to 101px.
    scale = 1.5;
    act(() => result.current.autoFitColumn('name')(makeHeaderEvent(resizer)));
    expect(onColumnWidthsChange).toHaveBeenLastCalledWith({
      name: 75,
      size: 80,
      modifiedAt: 120,
    });
  });

  test('enforces label minimum width during column resize at scale 1 and 1.5', () => {
    withTextMetrics((text) => text.length * 10);

    const onColumnWidthsChange = vi.fn();
    const { result } = renderHook(() =>
      useFileColumns({
        availableColumns: ['size', 'modifiedAt'],
        visibleColumns: ['size', 'modifiedAt'],
        columnWidths: { name: 200, size: 120, modifiedAt: 140 },
        onColumnWidthsChange,
        sortKey: 'name',
        sortDir: 'asc',
        nameAscExplicit: false,
        rows: [],
        columnLabels: COLUMN_LABELS,
        t,
      }),
    );

    const header = document.createElement('div');
    const resizer = document.createElement('div');
    header.appendChild(resizer);
    document.body.appendChild(header);

    // "Modified" = 8 chars * 10 = 80px -> min width at scale 1 is 80 + 8 + 13 = 101px.
    scale = 1;
    act(() => {
      result.current.startColumnResize('modifiedAt')(makeHeaderEvent(resizer));
      document.dispatchEvent(new MouseEvent('mousemove', { clientX: 0, buttons: 1 }));
      document.dispatchEvent(new MouseEvent('mouseup'));
    });
    expect(onColumnWidthsChange).toHaveBeenLastCalledWith({
      name: 200,
      size: 120,
      modifiedAt: 101,
    });

    // At scale 1.5: ceil(80 / 1.5) + 8 + 13 = 75px.
    scale = 1.5;
    act(() => {
      result.current.startColumnResize('modifiedAt')(makeHeaderEvent(resizer));
      document.dispatchEvent(new MouseEvent('mousemove', { clientX: 0, buttons: 1 }));
      document.dispatchEvent(new MouseEvent('mouseup'));
    });
    expect(onColumnWidthsChange).toHaveBeenLastCalledWith({
      name: 200,
      size: 120,
      modifiedAt: 75,
    });
  });

  test('auto-fits non-name columns to rendered content, resets widths, toggles and reorders columns', () => {
    withTextMetrics((text) => text.length * 10);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    const onColumnWidthsChange = vi.fn();
    const onVisibleColumnsChange = vi.fn();
    const { result } = renderHook(() =>
      useFileColumns({
        availableColumns: ['size', 'modifiedAt', 'owner'],
        visibleColumns: ['size', 'modifiedAt'],
        onVisibleColumnsChange,
        columnWidths: { name: 200, size: 80, modifiedAt: 120 },
        onColumnWidthsChange,
        sortKey: 'name',
        sortDir: 'asc',
        nameAscExplicit: false,
        rows: [{ name: 'big.bin', isDirectory: false, size: 12_345_678 }],
        columnLabels: COLUMN_LABELS,
        t,
      }),
    );

    const header = document.createElement('div');
    const resizer = document.createElement('div');
    header.appendChild(resizer);
    document.body.appendChild(header);

    // Formatted date is '2026-01-01' (10 chars = 100px) + 16px cell padding = 116px > 101px header min.
    act(() => result.current.autoFitColumn('modifiedAt')(makeHeaderEvent(resizer)));
    expect(onColumnWidthsChange).toHaveBeenLastCalledWith({
      name: 200,
      size: 80,
      modifiedAt: 116,
    });

    // Reset clears explicit widths back to defaults.
    act(() => result.current.resetColumnWidths());
    expect(onColumnWidthsChange).toHaveBeenLastCalledWith({});

    // Toggling adds a hidden column and removes a visible one.
    act(() => result.current.toggleColumn('owner'));
    expect(onVisibleColumnsChange).toHaveBeenLastCalledWith(['size', 'modifiedAt', 'owner']);
    act(() => result.current.toggleColumn('size'));
    expect(onVisibleColumnsChange).toHaveBeenLastCalledWith(['modifiedAt']);

    // Dragging 'size' header past 'modifiedAt' midpoint reorders visible columns.
    const row = document.createElement('div');
    row.style.gridTemplateColumns = '100px 120px';
    row.getBoundingClientRect = () =>
      ({ left: 0, right: 220, width: 220, top: 0, bottom: 24, height: 24 }) as DOMRect;
    const sizeHeader = document.createElement('div');
    const modHeader = document.createElement('div');
    row.append(sizeHeader, modHeader);
    document.body.appendChild(row);

    act(() => {
      result.current.registerHeaderRef('size')(sizeHeader);
      result.current.registerHeaderRef('modifiedAt')(modHeader);
    });

    const dragProps = result.current.getDragHandleProps('size');
    act(() => {
      dragProps.onMouseDown({
        button: 0,
        clientX: 40,
        target: sizeHeader,
        preventDefault: vi.fn(),
      } as unknown as ReactMouseEvent<HTMLElement>);
      document.dispatchEvent(new MouseEvent('mousemove', { clientX: 180, buttons: 1 }));
      document.dispatchEvent(new MouseEvent('mouseup'));
    });
    expect(onVisibleColumnsChange).toHaveBeenLastCalledWith(['modifiedAt', 'size']);
  });

  test('startColumnResize updates draft width live and persists only on onResizeEnd', () => {
    const onColumnWidthsChange = vi.fn();
    const { result } = renderHook(() =>
      useFileColumns({
        availableColumns: ['size'],
        visibleColumns: ['size'],
        columnWidths: { name: 200, size: 100 },
        onColumnWidthsChange,
        sortKey: 'name',
        sortDir: 'asc',
        nameAscExplicit: false,
        rows: [],
        columnLabels: COLUMN_LABELS,
        t: (key) => key,
      }),
    );

    const header = document.createElement('div');
    const handle = document.createElement('span');
    header.appendChild(handle);
    document.body.appendChild(header);
    try {
      act(() => {
        result.current.startColumnResize('size')({
          clientX: 100,
          currentTarget: handle,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
        } as unknown as ReactMouseEvent<HTMLElement>);
      });
      act(() => {
        document.dispatchEvent(new MouseEvent('mousemove', { clientX: 140, buttons: 1 }));
        document.dispatchEvent(new MouseEvent('mousemove', { clientX: 165, buttons: 1 }));
      });
      expect(result.current.widthOf('size')).toBe(165);
      expect(onColumnWidthsChange).not.toHaveBeenCalled();

      act(() => {
        document.dispatchEvent(new MouseEvent('mouseup'));
      });
      expect(onColumnWidthsChange).toHaveBeenCalledTimes(1);
      expect(onColumnWidthsChange).toHaveBeenCalledWith({ name: 200, size: 165 });
    } finally {
      header.remove();
    }
  });

  test('autoFitColumn bounds canvas measureText calls on a 100k-row list while finding the widest name', () => {
    const measureText = vi.fn((text: string) => ({ width: text.length * 8 }));
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      measureText,
      font: '',
      letterSpacing: '0px',
    } as unknown as CanvasRenderingContext2D);
    const onColumnWidthsChange = vi.fn();
    const rows = Array.from({ length: 100_000 }, (_, i) => ({
      name:
        i === 77_777
          ? 'a-very-long-filename-that-must-win-autofit-measurement.tar.gz'
          : `f-${i}.txt`,
      isDirectory: false,
      size: i,
    }));
    const { result } = renderHook(() =>
      useFileColumns({
        availableColumns: ['size'],
        visibleColumns: ['size'],
        columnWidths: { name: 200 },
        onColumnWidthsChange,
        sortKey: 'name',
        sortDir: 'asc',
        nameAscExplicit: false,
        rows,
        columnLabels: COLUMN_LABELS,
        t: (key) => key,
      }),
    );

    const header = document.createElement('div');
    const handle = document.createElement('span');
    header.appendChild(handle);
    document.body.appendChild(header);
    try {
      measureText.mockClear();
      act(() => {
        result.current.autoFitColumn('name')({
          currentTarget: handle,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
        } as unknown as ReactMouseEvent<HTMLElement>);
      });
      expect(measureText.mock.calls.length).toBeLessThanOrEqual(50);
      expect(onColumnWidthsChange).toHaveBeenCalledWith({
        name: 'a-very-long-filename-that-must-win-autofit-measurement.tar.gz'.length * 8 + 16,
      });
    } finally {
      header.remove();
      getContext.mockRestore();
    }
  });

  test('autoFitColumn samples non-name columns on lists larger than the candidate cap', () => {
    withTextMetrics((text) => text.length * 8);
    const onColumnWidthsChange = vi.fn();
    const rows = Array.from({ length: 120 }, (_, i) => ({
      name: `file-${i}.txt`,
      isDirectory: i === 0,
      size: i * 1024,
      modifiedAt: `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      addedAt: `2026-02-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      permissions: i % 2 === 0 ? 'drwxr-xr-x' : '-rw-r--r--',
      owner: i === 60 ? 'administrator' : 'root',
      group: i === 80 ? 'administrators' : 'staff',
    }));
    const { result } = renderHook(() =>
      useFileColumns({
        availableColumns: [
          'size',
          'modifiedAt',
          'addedAt',
          'permissions',
          'owner',
          'group',
          'type',
        ],
        visibleColumns: ['size', 'modifiedAt', 'addedAt', 'permissions', 'owner', 'group', 'type'],
        columnWidths: { name: 200 },
        onColumnWidthsChange,
        sortKey: 'name',
        sortDir: 'asc',
        nameAscExplicit: false,
        rows,
        columnLabels: COLUMN_LABELS,
        t,
      }),
    );

    const header = document.createElement('div');
    const handle = document.createElement('span');
    header.appendChild(handle);
    document.body.appendChild(header);
    const event = makeHeaderEvent(handle);
    for (const col of [
      'modifiedAt',
      'addedAt',
      'size',
      'permissions',
      'owner',
      'group',
      'type',
    ] as const) {
      act(() => result.current.autoFitColumn(col)(event));
    }
    expect(onColumnWidthsChange).toHaveBeenCalledTimes(7);

    // Imported macOS settings mentioning addedAt are silently omitted where addedAt is unavailable.
    const { result: nonMac } = renderHook(() =>
      useFileColumns({
        availableColumns: ['size', 'modifiedAt', 'createdAt', 'type'],
        visibleColumns: ['size', 'modifiedAt', 'addedAt'],
        columnWidths: { name: 200 },
        sortKey: 'name',
        sortDir: 'asc',
        nameAscExplicit: false,
        rows,
        columnLabels: COLUMN_LABELS,
        t,
      }),
    );
    expect(nonMac.current.activeColumns).toEqual(['size', 'modifiedAt']);
  });

  test('useClearPaneSelection skips cloning tabs when both panes have empty selection', () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      const [tabs, setTabs] = useState(() => [makeTab('tab-1')]);
      useClearPaneSelection('tab-1', setTabs);
      return { tabs, setTabs };
    });
    const initialRenders = renders;
    const initialTabs = result.current.tabs;

    act(() => {
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(result.current.tabs).toBe(initialTabs);
    expect(renders).toBe(initialRenders);

    act(() => {
      result.current.setTabs((prev) => [
        {
          ...prev[0]!,
          panes: {
            ...prev[0]!.panes,
            a: { ...prev[0]!.panes.a, selected: new Set(['file.txt']) },
          },
        },
      ]);
    });
    expect(result.current.tabs[0]!.panes.a.selected.size).toBe(1);

    act(() => {
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(result.current.tabs[0]!.panes.a.selected.size).toBe(0);
  });
});
