import { act, renderHook } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';

import { useSectionResize } from '../../../src/app/layout/useSectionResize.ts';
import { usePaneTabs } from '../../../src/features/file-browser/panes/usePaneTabs.ts';
import { useSettings } from '../../../src/features/settings/useSettings.ts';

describe('pane and settings state', () => {
  test('keeps pane state isolated between tabs and sessions', () => {
    let id = 0;
    vi.spyOn(crypto, 'randomUUID').mockImplementation(
      () => `00000000-0000-4000-8000-${String(++id).padStart(12, '0')}`,
    );
    const { result } = renderHook(() => usePaneTabs());
    act(() => result.current.updatePane('a', { path: '/first', selected: new Set(['one']) }));
    act(() => {
      result.current.setTabs((tabs) => {
        const [first] = tabs;
        if (!first) throw new Error('expected the initial tab');
        return [
          ...tabs,
          {
            ...first,
            id: '00000000-0000-4000-8000-000000000002',
            panes: {
              a: { ...first.panes.a, path: '/second', selected: new Set() },
              b: { ...first.panes.b },
            },
          },
        ];
      });
      result.current.setActiveTabId('00000000-0000-4000-8000-000000000002');
    });
    expect(result.current.panes.a.path).toBe('/second');
    act(() => result.current.updatePane('a', { selected: new Set(['two']) }));
    act(() => result.current.setActiveTabId('00000000-0000-4000-8000-000000000001'));
    expect(result.current.panes.a).toMatchObject({ path: '/first', selected: new Set(['one']) });
  });

  test('previews settings locally and persists only on explicit save', async () => {
    const settingsApi = {
      set: vi.fn(async () => ({ proxyPasswordSet: true })),
      get: vi.fn(async () => ({ proxyPasswordSet: false, theme: 'light' })),
    };
    const { result } = renderHook(() => useSettings({ settingsApi }));
    act(() =>
      result.current.applySettingsDialogPatch({ theme: 'dark', logEnabled: true, unknown: 1 }),
    );
    expect(result.current.settings.interface.theme).toBe('dark');
    expect((result.current.settings as unknown as Record<string, unknown>).unknown).toBeUndefined();
    expect(settingsApi.set).not.toHaveBeenCalled();
    await act(() => result.current.persistSettingsDialogPatch({ theme: 'dark' }));
    expect(settingsApi.set).toHaveBeenCalledWith({ theme: 'dark' });
    expect(result.current.settings.connection.proxyPasswordSet).toBe(true);

    // A vault reset removes the saved password without a settings save, so
    // the flag is read again; a preview still unsaved stays as it is.
    await act(() => result.current.refreshProxyPasswordSet());
    expect(result.current.settings.connection.proxyPasswordSet).toBe(false);
    expect(result.current.settings.interface.theme).toBe('dark');
  });

  // The pane lifecycle reads these two from `settings.connection` for every
  // connect, so a connect started while the dialog is open (from the tray
  // menu, say) uses the previewed values, not the saved ones.
  test('a previewed timeout and FTP mode apply to connections before they are saved', () => {
    const settingsApi = { set: vi.fn(async () => ({})), get: vi.fn(async () => ({})) };
    const { result } = renderHook(() => useSettings({ settingsApi }));
    act(() =>
      result.current.applySettingsDialogPatch({ connectTimeout: 5000, ftpActiveMode: true }),
    );
    expect(result.current.settings.connection).toMatchObject({
      connectTimeout: 5000,
      ftpActiveMode: true,
    });
    expect(settingsApi.set).not.toHaveBeenCalled();
  });

  test('holds automatic edited-file uploads out of live preview until Settings is saved', async () => {
    const settingsApi = { set: vi.fn(async () => ({})), get: vi.fn(async () => ({})) };
    const { result } = renderHook(() => useSettings({ settingsApi }));

    act(() => result.current.applySettingsDialogPatch({ openWithUploadAction: 'upload' }));
    expect(result.current.settings.transfers.openWithUploadAction).toBe('ask');

    await act(() => result.current.persistSettingsDialogPatch({ openWithUploadAction: 'upload' }));
    expect(result.current.settings.transfers.openWithUploadAction).toBe('upload');
  });

  test('seeds initial appearance, locale, scale, and layout from the backend startup snapshot', () => {
    window.__FTPEACH_INITIAL_APPEARANCE__ = {
      theme: 'light',
      colorScheme: 'ocean',
      language: 'ru',
      interfaceScale: 125,
      fileListScale: 115,
      showLocalPane: true,
      showRemotePane: false,
      showTransferQueue: false,
      logEnabled: true,
      coloredTabs: false,
      paneOrientation: 'vertical',
      splitRatio: 0.64,
      transferQueueHeight: 220,
      logPanelHeight: 165,
      transferLogSplitRatio: 0.38,
      terminalSplitRatio: 0.42,
      localColumns: { a: ['size', 'type'], b: ['modifiedAt'] },
      localColumnWidths: { a: { name: 280 }, b: { size: 96 } },
      transferColumnWidths: { file: 260 },
      transferHiddenColumns: ['transferred', 'speed'],
      transferColumnOrder: ['file', 'status'],
    };
    try {
      const settingsApi = { set: vi.fn(async () => ({})), get: vi.fn(async () => ({})) };
      const { result } = renderHook(() => useSettings({ settingsApi }));
      expect(result.current.settings.interface).toMatchObject({
        theme: 'light',
        colorScheme: 'ocean',
        language: 'ru',
        interfaceScale: 125,
        fileListScale: 115,
        coloredTabs: false,
      });
      expect(result.current.settings.layout).toMatchObject({
        showLocalPane: true,
        showRemotePane: false,
        showTransferQueue: false,
        paneOrientation: 'vertical',
        localColumns: { a: ['size', 'type'], b: ['modifiedAt'] },
        localColumnWidths: { a: { name: 280 }, b: { size: 96 } },
        transferColumnWidths: { file: 260 },
        transferHiddenColumns: ['transferred', 'speed'],
        transferColumnOrder: ['file', 'status'],
      });
      expect(result.current.settings.logging.logEnabled).toBe(true);

      const { result: layout } = renderHook(() =>
        useSectionResize({
          showTransferQueue: false,
          logEnabled: true,
          paneOrientation: 'vertical',
          windowNarrow: false,
        }),
      );
      expect(layout.current.splitRatio).toBe(0.64);
      expect(layout.current.transferQueueHeight).toBe(220);
      expect(layout.current.logPanelHeight).toBe(165);
      expect(layout.current.transferLogSplitRatio).toBe(0.38);
      expect(layout.current.terminalSplitRatio).toBe(0.42);

      // Runtime updates override the seeded values normally.
      act(() =>
        result.current.applySettingsDialogPatch({
          language: 'de',
          interfaceScale: 100,
          paneOrientation: 'horizontal',
        }),
      );
      expect(result.current.settings.interface.language).toBe('de');
      expect(result.current.settings.interface.interfaceScale).toBe(100);
      expect(result.current.settings.layout.paneOrientation).toBe('horizontal');
    } finally {
      delete window.__FTPEACH_INITIAL_APPEARANCE__;
    }
  });
});
