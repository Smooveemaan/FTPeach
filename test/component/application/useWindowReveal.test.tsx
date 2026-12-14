import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useWindowReveal } from '../../../src/app/useWindowReveal.ts';
import { makePane } from '../../../src/features/file-browser/panes/paneModel.ts';
import type { PaneId, PaneState } from '../../../src/features/file-browser/panes/paneModel.ts';

function panesPair(
  aPatch: Partial<PaneState> = {},
  bPatch: Partial<PaneState> = {},
): Record<PaneId, PaneState> {
  return {
    a: { ...makePane('a', 'local'), ...aPatch },
    b: { ...makePane('b', 'remote'), ...bPatch },
  };
}

describe('useWindowReveal', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('reveals once after session hydrates and visible local pane settles', () => {
    const onReady = vi.fn();
    const { rerender } = renderHook(
      ({
        sessionHydrated,
        panes,
      }: {
        sessionHydrated: boolean;
        panes: Record<PaneId, PaneState>;
      }) =>
        useWindowReveal({
          sessionHydrated,
          panes,
          showPaneA: true,
          showPaneB: true,
          maxWaitMs: 150,
          onReady,
        }),
      {
        initialProps: {
          sessionHydrated: false,
          panes: panesPair({ loading: true }),
        },
      },
    );

    expect(onReady).not.toHaveBeenCalled();

    rerender({
      sessionHydrated: true,
      panes: panesPair({ loading: true }),
    });
    expect(onReady).not.toHaveBeenCalled();

    rerender({
      sessionHydrated: true,
      panes: panesPair({ loading: false, refreshedAt: 12345 }),
    });
    expect(onReady).toHaveBeenCalledTimes(1);

    // Timer cap must not fire a second reveal.
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  test('reveals immediately on hydration when no local pane is visible', () => {
    const onReady = vi.fn();
    const { rerender } = renderHook(
      ({ sessionHydrated }: { sessionHydrated: boolean }) =>
        useWindowReveal({
          sessionHydrated,
          panes: panesPair({ loading: true }),
          showPaneA: false,
          showPaneB: true,
          maxWaitMs: 150,
          onReady,
        }),
      { initialProps: { sessionHydrated: false } },
    );

    expect(onReady).not.toHaveBeenCalled();
    rerender({ sessionHydrated: true });
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  test('reveals after cap when local pane stays loading (e.g. slow network drive)', () => {
    const onReady = vi.fn();
    renderHook(() =>
      useWindowReveal({
        sessionHydrated: true,
        panes: panesPair({ loading: true }),
        showPaneA: true,
        showPaneB: true,
        maxWaitMs: 150,
        onReady,
      }),
    );

    act(() => {
      vi.advanceTimersByTime(149);
    });
    expect(onReady).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  test('treats a listing error as settled so reveal does not wait for the cap', () => {
    const onReady = vi.fn();
    renderHook(() =>
      useWindowReveal({
        sessionHydrated: true,
        panes: panesPair({ loading: false, errorMessage: 'Permission denied' }),
        showPaneA: true,
        showPaneB: true,
        maxWaitMs: 150,
        onReady,
      }),
    );

    expect(onReady).toHaveBeenCalledTimes(1);
  });
});
