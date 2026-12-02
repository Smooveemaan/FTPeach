import { act, renderHook } from '@testing-library/react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

let scale = 1;
vi.mock('../../../src/platform/interfaceScale.ts', () => ({ getInterfaceScale: () => scale }));
vi.mock('../../../src/features/settings/index.ts', () => ({
  useDateFormatter: () => () => '2026-01-01',
}));

import useFileColumns from '../../../src/features/file-browser/components/useFileColumns.ts';

describe('useFileColumns autoFitColumn', () => {
  afterEach(() => {
    scale = 1;
    vi.restoreAllMocks();
  });

  test('divides measured widths by interface scale and reserves room for the header label and sort chevron', () => {
    // 10px per character so width calculations are deterministic.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      font: '',
      letterSpacing: '0px',
      measureText: (text: string) => ({ width: text.length * 10 }) as TextMetrics,
    } as unknown as CanvasRenderingContext2D);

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
        columnLabels: {
          size: 'Size',
          modifiedAt: 'Modified',
          group: 'Group',
          createdAt: 'Created',
          type: 'Type',
          permissions: 'Permissions',
          owner: 'Owner',
        },
        t: (key: string) => (key === 'filePane.columnName' ? 'Filename' : key),
      }),
    );

    const header = document.createElement('div');
    const resizer = document.createElement('div');
    header.appendChild(resizer);
    document.body.appendChild(header);

    const makeEvent = () =>
      ({
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        currentTarget: resizer,
      }) as unknown as ReactMouseEvent<HTMLElement>;

    // Header "Filename" (8 chars = 80px) is wider than cell "a.txt" (5 chars = 50px):
    // must keep label + 8px padding + 13px sort-chevron reserve = 101px at scale 1.
    scale = 1;
    act(() => result.current.autoFitColumn('name')(makeEvent()));
    expect(onColumnWidthsChange).toHaveBeenLastCalledWith({
      name: 101,
      size: 80,
      modifiedAt: 120,
    });

    // At scale 1.25, canvas returns scaled px (80px -> 80 / 1.25 = 64px),
    // so label min width is ceil(64) + 8 + 13 = 85px rather than inflating to 101px.
    scale = 1.25;
    act(() => result.current.autoFitColumn('name')(makeEvent()));
    expect(onColumnWidthsChange).toHaveBeenLastCalledWith({
      name: 85,
      size: 80,
      modifiedAt: 120,
    });

    header.remove();
  });
});
