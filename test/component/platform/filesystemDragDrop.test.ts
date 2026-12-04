import { readyUnsubscribe } from '../../../src/platform/ipcContracts.ts';
import { afterEach, expect, test, vi } from 'vitest';
import type { DragDropEvent } from '@tauri-apps/api/webview';
import { PhysicalPosition } from '@tauri-apps/api/dpi';
import { createFilesystemApi } from '../../../src/platform/api/filesystem.ts';

const { onDragDropEvent } = vi.hoisted(() => ({ onDragDropEvent: vi.fn() }));
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ onDragDropEvent }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  delete document.documentElement.dataset.interfaceScale;
});

test.each([
  ['Macintosh', 2, 100, 480, 240],
  ['Macintosh', 2, 125, 600, 300],
  ['Macintosh', 1, 80, 384, 192],
  ['Windows NT 10.0', 2, 100, 960, 480],
  ['Windows NT 10.0', 2.5, 125, 1200, 600],
  ['Linux', 1.5, 100, 720, 360],
])(
  'maps native drag coordinates to CSS pixels on %s (DPR %s, scale %s)',
  async (os, dpr, scale, x, y) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(`Mozilla/5.0 (${os})`);
    vi.stubGlobal('devicePixelRatio', dpr);
    document.documentElement.dataset.interfaceScale = String(scale);
    const unlisten = vi.fn();
    onDragDropEvent.mockResolvedValue(unlisten);
    const receive = vi.fn();
    const stop = createFilesystemApi(vi.fn(), () => () => readyUnsubscribe(() => {})).onOsDragDrop(
      receive,
    );
    const emit = (payload: DragDropEvent) => onDragDropEvent.mock.calls[0]![0]({ payload });
    const paths = ['/Users/test/Desktop/file.txt'];
    const position = new PhysicalPosition(x, y);
    for (const type of ['enter', 'over', 'drop'] as const) {
      emit(type === 'over' ? { type, position } : { type, position, paths });
      expect(receive).toHaveBeenLastCalledWith({
        type,
        paths: type === 'over' ? null : paths,
        point: { x: 480, y: 240 },
      });
    }
    emit({ type: 'leave' });
    expect(receive).toHaveBeenLastCalledWith({ type: 'leave', paths: null, point: null });
    await Promise.resolve();
    stop();
    expect(unlisten).toHaveBeenCalledOnce();
  },
);

test('rapid selectDir clicks only open one native folder picker at a time', async () => {
  let resolveFirst!: (_value: string | null) => void;
  const invoke = vi.fn();
  invoke.mockImplementationOnce(
    () =>
      new Promise<string | null>((resolve) => {
        resolveFirst = resolve;
      }),
  );
  const fsApi = createFilesystemApi(invoke, () => () => readyUnsubscribe(() => {}));

  const first = fsApi.selectDir();
  const duplicates = Array.from({ length: 14 }, () => fsApi.selectDir());

  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith('dialog_select_local_dir');
  expect(await Promise.all(duplicates)).toEqual(Array(14).fill(null));

  resolveFirst('/chosen');
  expect(await first).toBe('/chosen');

  invoke.mockResolvedValueOnce('/next');
  expect(await fsApi.selectDir()).toBe('/next');
  expect(invoke).toHaveBeenCalledTimes(2);
});
