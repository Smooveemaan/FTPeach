import { afterEach, describe, expect, test, vi } from 'vitest';
import { measureTransferDataWidth } from '../../../src/features/transfers/transferAutoWidth.ts';
import type { TransferRow } from '../../../src/features/transfers/transferStore.ts';
import { withTextMetrics } from '../helpers/canvas.ts';

function makeRow(overrides: Partial<Extract<TransferRow, { direction: 'up' }>> = {}): TransferRow {
  return {
    id: 't1',
    name: 'archive.tar.gz',
    direction: 'up',
    protocol: 'sftp',
    bytes: 512,
    total: 2048,
    status: 'progress',
    startedAt: 1_000,
    connectionId: 'conn-1',
    remoteTarget: '/srv/archive.tar.gz',
    localFile: '/work/archive.tar.gz',
    errorMessage: '',
    ...overrides,
  };
}

function makeListDom(): HTMLElement {
  const list = document.createElement('div');
  list.style.font = '13px sans-serif';
  const name = document.createElement('span');
  name.className = 't-name';
  name.style.font = '13px sans-serif';
  const sub = document.createElement('span');
  sub.className = 't-sub';
  sub.style.font = '11px monospace';
  list.append(name, sub);
  document.body.appendChild(list);
  return list;
}

const t = (key: string) =>
  ({
    'transferQueue.cancelledByUser': 'Cancelled by user',
    'tabStrip.localComputer': 'Local',
  })[key] ?? key;

describe('measureTransferDataWidth', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  test('returns 0 for fixed status/progress columns and when 2D canvas is unavailable', async () => {
    const list = makeListDom();
    const rows = [makeRow()];
    const speeds = new Map<string, number | null>([['t1', 512]]);
    expect(
      await measureTransferDataWidth(
        rows,
        'status',
        list,
        () => 'Prod',
        t,
        speeds,
        () => false,
      ),
    ).toBe(0);
    expect(
      await measureTransferDataWidth(
        rows,
        'progress',
        list,
        () => 'Prod',
        t,
        speeds,
        () => false,
      ),
    ).toBe(0);

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    expect(
      await measureTransferDataWidth(
        rows,
        'file',
        list,
        () => 'Prod',
        t,
        speeds,
        () => false,
      ),
    ).toBe(0);
  });

  test('measures every resizable column and uses the .t-sub font for error and stopped subtitles', async () => {
    const seenFonts: Array<{ text: string; font: string }> = [];
    withTextMetrics((text, font) => {
      seenFonts.push({ text, font });
      // Make monospace (.t-sub) wider per char than sans-serif so the font choice changes width.
      const charWidth = font.includes('monospace') ? 12 : 8;
      return text.length * charWidth;
    });

    const list = makeListDom();
    const rows: TransferRow[] = [
      makeRow({
        id: 'ok',
        name: 'a.txt',
        localFile: '/work/a.txt',
        remoteTarget: '/srv/a.txt',
        status: 'progress',
        bytes: 1024,
        total: 4096,
      }),
      makeRow({
        id: 'err',
        name: 'b.txt',
        localFile: '/work/b.txt',
        remoteTarget: '/srv/b.txt',
        status: 'error',
        errorMessage: 'Permission denied on server',
      }),
      makeRow({
        id: 'stop',
        name: 'c.txt',
        localFile: '/work/c.txt',
        remoteTarget: '/srv/c.txt',
        status: 'stopped',
        bytes: 256,
        total: 0,
      }),
    ];
    const speeds = new Map<string, number | null>([
      ['ok', 1024],
      ['err', 512],
    ]);
    const label = (id: string) => (id === 'conn-1' ? 'Production-EU' : id);

    // File column: error subtitle 'Permission denied on server' (27 chars * 12 = 324) + 20 = 344.
    const fileWidth = await measureTransferDataWidth(
      rows,
      'file',
      list,
      label,
      t,
      speeds,
      () => false,
    );
    expect(fileWidth).toBe(27 * 12 + 20);
    expect(seenFonts).toContainEqual({
      text: 'Permission denied on server',
      font: expect.stringContaining('monospace'),
    });
    expect(seenFonts).toContainEqual({
      text: 'Cancelled by user',
      font: expect.stringContaining('monospace'),
    });

    // In compact mode, hidden error/cancelled subtitles are ignored and only displayName is measured.
    const compactFileWidth = await measureTransferDataWidth(
      rows,
      'file',
      list,
      label,
      t,
      speeds,
      () => false,
      true,
    );
    expect(compactFileWidth).toBe('a.txt'.length * 8 + 20);

    // Route column: 'work' (4*8=32) + 'Production-EU' (13*8=104) + '→' (1*8=8) + 16 = 160.
    const routeWidth = await measureTransferDataWidth(
      rows,
      'route',
      list,
      label,
      t,
      speeds,
      () => false,
    );
    expect(routeWidth).toBe((4 + 13 + 1) * 8 + 16);

    // Size, transferred, speed and eta columns each add 8px cell padding.
    const sizeWidth = await measureTransferDataWidth(
      rows,
      'size',
      list,
      label,
      t,
      speeds,
      () => false,
    );
    expect(sizeWidth).toBe('4.0 KB'.length * 8 + 8);

    const transferredWidth = await measureTransferDataWidth(
      rows,
      'transferred',
      list,
      label,
      t,
      speeds,
      () => false,
    );
    expect(transferredWidth).toBe('1.0 KB'.length * 8 + 8);

    const speedWidth = await measureTransferDataWidth(
      rows,
      'speed',
      list,
      label,
      t,
      speeds,
      () => false,
    );
    expect(speedWidth).toBe('1.0 KB/s'.length * 8 + 8);

    // Remaining: (4096 - 1024) / 1024 = 3s -> '00:03' (5 * 8 + 8 = 48).
    const etaWidth = await measureTransferDataWidth(
      rows,
      'remaining',
      list,
      label,
      t,
      speeds,
      () => false,
    );
    expect(etaWidth).toBe('00:03'.length * 8 + 8);
  });

  test('stops immediately and returns 0 when cancelled mid-scan', async () => {
    const { measureText } = withTextMetrics((text) => text.length * 10);
    const list = makeListDom();
    const rows = Array.from({ length: 20 }, (_, i) =>
      makeRow({ id: `r-${i}`, name: `file-${i}`, localFile: `/work/file-${i}` }),
    );
    let checks = 0;
    const width = await measureTransferDataWidth(
      rows,
      'file',
      list,
      () => 'Prod',
      t,
      new Map(),
      () => {
        checks += 1;
        return checks > 3;
      },
    );
    expect(width).toBe(0);
    expect(measureText).toHaveBeenCalledTimes(3);
  });

  test('handles 5000 rows while capping the measurement cache at 1000 entries', async () => {
    const { measureText } = withTextMetrics((text) => text.length * 7);
    const list = makeListDom();
    // 1050 distinct names repeated across 5000 rows:
    // - names 0..999 fill the 1000-entry cache and are measured once each (1000 calls);
    // - names 1000..1049 cannot enter the full cache, so every occurrence is measured again.
    const rows = Array.from({ length: 5000 }, (_, i) => {
      const bucket = i < 1050 ? i : i % 1050;
      const name = bucket === 1049 ? `widest-entry-${'x'.repeat(30)}` : `item-${bucket}`;
      return makeRow({ id: `row-${i}`, name, localFile: `/work/${name}`, status: 'done' });
    });

    const width = await measureTransferDataWidth(
      rows,
      'file',
      list,
      () => 'Prod',
      t,
      new Map(),
      () => false,
    );
    expect(width).toBe(`widest-entry-${'x'.repeat(30)}`.length * 7 + 20);
    // Without caching this would be 5000 calls; without the 1000-entry cap it would be 1050.
    // With a 1000-entry cap: 1000 cached + occurrences of buckets 1000..1049 across 5000 rows.
    const uncachedOccurrences = rows.filter((_, i) => (i < 1050 ? i : i % 1050) >= 1000).length;
    expect(measureText).toHaveBeenCalledTimes(1000 + uncachedOccurrences);
  });
});
