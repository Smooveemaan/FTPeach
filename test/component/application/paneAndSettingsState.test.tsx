import { act, renderHook } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';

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

  test('seeds initial theme and color scheme from the backend startup snapshot', () => {
    window.__FTPEACH_INITIAL_APPEARANCE__ = { theme: 'system', colorScheme: 'ocean' };
    try {
      const settingsApi = { set: vi.fn(async () => ({})), get: vi.fn(async () => ({})) };
      const { result } = renderHook(() => useSettings({ settingsApi }));
      expect(result.current.settings.interface.theme).toBe('system');
      expect(result.current.settings.interface.colorScheme).toBe('ocean');
    } finally {
      delete window.__FTPEACH_INITIAL_APPEARANCE__;
    }
  });
});
