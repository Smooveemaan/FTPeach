import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const setWindowTheme = vi.fn();

vi.mock('../../../src/platform/api/index.ts', () => ({
  api: {
    app: {
      setWindowTheme,
    },
  },
}));

describe('windowFrame startup seeding and holdDialogScrim', () => {
  beforeEach(() => {
    vi.resetModules();
    setWindowTheme.mockReset();
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    });
    document.documentElement.dataset.theme = 'light';
    document.documentElement.dataset.colorScheme = 'ocean';
    document.documentElement.style.setProperty('--bg-base', 'rgb(237, 243, 248)');
    document.documentElement.style.setProperty('--bg-panel', 'rgb(248, 251, 255)');
    document.documentElement.style.setProperty('--window-border', 'rgb(173, 189, 206)');
    document.documentElement.style.setProperty('--window-border-dimmed', 'rgb(100, 110, 120)');
  });

  afterEach(() => {
    delete window.__FTPEACH_INITIAL_APPEARANCE__;
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.colorScheme;
    document.documentElement.style.removeProperty('--bg-base');
    document.documentElement.style.removeProperty('--bg-panel');
    document.documentElement.style.removeProperty('--window-border');
    document.documentElement.style.removeProperty('--window-border-dimmed');
  });

  test('holdDialogScrim preserves startup theme preference and dims/restores the border before applyWindowTheme', async () => {
    const scheduled: Array<FrameRequestCallback> = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      scheduled.push(cb);
      return scheduled.length;
    });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    try {
      window.__FTPEACH_INITIAL_APPEARANCE__ = {
        theme: 'light',
        colorScheme: 'ocean',
        resolvedTheme: 'light',
        frameColors: {
          background: [237, 243, 248],
          border: [173, 189, 206],
          panel: [248, 251, 255],
        },
      };

      const { holdDialogScrim } = await import('../../../src/platform/windowFrame.ts');
      const release = holdDialogScrim();

      expect(setWindowTheme).toHaveBeenCalledTimes(1);
      expect(setWindowTheme).toHaveBeenLastCalledWith(
        'light',
        expect.objectContaining({
          border: [100, 110, 120],
          confirmation: expect.objectContaining({ light: true, colorScheme: 'ocean' }),
        }),
        undefined,
      );

      release();
      // Restoring waits one animation frame so a back-to-back modal does not flash the border.
      expect(setWindowTheme).toHaveBeenCalledTimes(1);
      expect(scheduled.length).toBe(1);
      scheduled.shift()!(16);

      expect(setWindowTheme).toHaveBeenCalledTimes(2);
      expect(setWindowTheme).toHaveBeenLastCalledWith(
        'light',
        expect.objectContaining({
          border: [173, 189, 206],
        }),
        undefined,
      );
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  test('holdDialogScrim keeps the border dimmed without flashing across back-to-back modals in one frame', async () => {
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      callbacks.delete(id);
    });
    try {
      const { holdDialogScrim } = await import('../../../src/platform/windowFrame.ts');
      const releaseFirst = holdDialogScrim();
      expect(setWindowTheme).toHaveBeenCalledTimes(1);

      // Modal 1 unmounts and Modal 2 mounts before the next frame paints.
      releaseFirst();
      const releaseSecond = holdDialogScrim();
      expect(callbacks.size).toBe(0);
      expect(setWindowTheme).toHaveBeenCalledTimes(1);

      releaseSecond();
      expect(callbacks.size).toBe(1);
      for (const cb of [...callbacks.values()]) cb(16);
      expect(setWindowTheme).toHaveBeenCalledTimes(2);
      expect(setWindowTheme).toHaveBeenLastCalledWith(
        'system',
        expect.objectContaining({ border: [173, 189, 206] }),
        undefined,
      );
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  test('applyWindowTheme skips redundant startup IPC when matching pre-paint colors, then pushes runtime changes', async () => {
    window.__FTPEACH_INITIAL_APPEARANCE__ = {
      theme: 'light',
      colorScheme: 'ocean',
      resolvedTheme: 'light',
      frameColors: {
        background: [237, 243, 248],
        border: [173, 189, 206],
        panel: [248, 251, 255],
      },
    };

    const { applyWindowTheme } = await import('../../../src/platform/windowFrame.ts');
    applyWindowTheme('light');
    expect(setWindowTheme).not.toHaveBeenCalled();

    document.documentElement.dataset.theme = 'dark';
    document.documentElement.dataset.colorScheme = 'nord';
    document.documentElement.style.setProperty('--bg-base', 'rgb(36, 41, 51)');
    document.documentElement.style.setProperty('--bg-panel', 'rgb(46, 52, 64)');
    document.documentElement.style.setProperty('--window-border', 'rgb(67, 76, 94)');
    applyWindowTheme('dark');

    expect(setWindowTheme).toHaveBeenCalledTimes(1);
    expect(setWindowTheme).toHaveBeenLastCalledWith(
      'dark',
      {
        background: [36, 41, 51],
        border: [67, 76, 94],
        confirmation: {
          light: false,
          colorScheme: 'nord',
          background: [46, 52, 64],
        },
      },
      undefined,
    );
  });
});
