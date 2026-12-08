import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  APPEARANCE_TRANSITION_DURATION_MS,
  applyAppearance,
} from '../../../src/shared/appearance.ts';

function stubReducedMotion(matches: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' && matches,
    })),
  );
}

interface FakeTransitionController {
  runUpdate: () => void;
  finish: () => void;
  rejectFinished: (_error: Error) => void;
  skipTransition: ReturnType<typeof vi.fn>;
}

function stubStartViewTransition(options?: { autoRunUpdate?: boolean }) {
  const transitions: FakeTransitionController[] = [];
  const startViewTransition = vi.fn((callback: () => void) => {
    let resolveFinished!: () => void;
    let rejectFinished!: (_error: Error) => void;
    const finished = new Promise<void>((resolve, reject) => {
      resolveFinished = resolve;
      rejectFinished = reject;
    });
    const skipTransition = vi.fn(() => {
      resolveFinished();
    });
    const controller: FakeTransitionController = {
      runUpdate: callback,
      finish: resolveFinished,
      rejectFinished,
      skipTransition,
    };
    transitions.push(controller);
    if (options?.autoRunUpdate) callback();
    return {
      ready: Promise.resolve(),
      updateCallbackDone: Promise.resolve(),
      finished,
      skipTransition,
    };
  });
  Object.defineProperty(document, 'startViewTransition', {
    configurable: true,
    value: startViewTransition,
  });
  return { startViewTransition, transitions };
}

describe('applyAppearance', () => {
  afterEach(() => {
    vi.useRealTimers();
    const root = document.documentElement;
    delete root.dataset.theme;
    delete root.dataset.colorScheme;
    delete root.dataset.appearanceSwitching;
    delete root.dataset.appearanceTransitioning;
    Reflect.deleteProperty(root, 'offsetWidth');
    Reflect.deleteProperty(document, 'visibilityState');
    Reflect.deleteProperty(document, 'startViewTransition');
    vi.unstubAllGlobals();
  });

  test('pauses transitions during style flush when applying without animation', () => {
    const root = document.documentElement;
    const snapshots: Array<{
      theme: string | undefined;
      colorScheme: string | undefined;
      switching: string | undefined;
    }> = [];
    Object.defineProperty(root, 'offsetWidth', {
      configurable: true,
      get() {
        snapshots.push({
          theme: root.dataset.theme,
          colorScheme: root.dataset.colorScheme,
          switching: root.dataset.appearanceSwitching,
        });
        return 1024;
      },
    });
    const afterApply = vi.fn();

    applyAppearance('light', 'ocean', afterApply);

    expect(snapshots).toEqual([{ theme: 'light', colorScheme: 'ocean', switching: '' }]);
    expect(root.dataset.theme).toBe('light');
    expect(root.dataset.colorScheme).toBe('ocean');
    expect(root.dataset.appearanceSwitching).toBeUndefined();
    expect(root.dataset.appearanceTransitioning).toBeUndefined();
    expect(afterApply).toHaveBeenCalledTimes(1);

    // Calling again with identical normalized tokens skips the style flush but still syncs afterApply.
    applyAppearance('light', 'ocean', afterApply);
    expect(snapshots).toHaveLength(1);
    expect(afterApply).toHaveBeenCalledTimes(2);
  });

  test('uses View Transitions for interactive switches and skips initial load, hydration, and reduced motion', async () => {
    stubReducedMotion(false);
    const { startViewTransition, transitions } = stubStartViewTransition();
    const root = document.documentElement;
    const afterApply = vi.fn();

    // First application commits immediately so startup has no animation delay.
    applyAppearance('dark', 'peach', afterApply);
    expect(root.dataset.theme).toBe('dark');
    expect(root.dataset.colorScheme).toBe('peach');
    expect(root.dataset.appearanceTransitioning).toBeUndefined();
    expect(startViewTransition).not.toHaveBeenCalled();
    expect(afterApply).toHaveBeenCalledTimes(1);

    // Startup settings hydration (animate = false) commits immediately without animating.
    applyAppearance('dark', 'nord', afterApply, false);
    expect(root.dataset.colorScheme).toBe('nord');
    expect(root.dataset.appearanceTransitioning).toBeUndefined();
    expect(startViewTransition).not.toHaveBeenCalled();
    expect(afterApply).toHaveBeenCalledTimes(2);

    // Subsequent interactive switch starts a View Transition and clears the marker once finished.
    applyAppearance('light', 'ocean', afterApply);
    expect(startViewTransition).toHaveBeenCalledTimes(1);
    expect(root.dataset.appearanceTransitioning).toBe('');
    transitions[0]!.runUpdate();
    expect(root.dataset.theme).toBe('light');
    expect(root.dataset.colorScheme).toBe('ocean');
    expect(afterApply).toHaveBeenCalledTimes(3);

    transitions[0]!.finish();
    await Promise.resolve();
    await Promise.resolve();
    expect(root.dataset.appearanceTransitioning).toBeUndefined();

    // Rapid switches skip the previous transition and keep transitioning until the latest finishes.
    applyAppearance('dark', 'nord', afterApply);
    expect(startViewTransition).toHaveBeenCalledTimes(2);
    transitions[1]!.runUpdate();
    applyAppearance('dark', 'emerald', afterApply);
    expect(transitions[1]!.skipTransition).toHaveBeenCalledTimes(1);
    expect(startViewTransition).toHaveBeenCalledTimes(3);
    transitions[2]!.runUpdate();
    await Promise.resolve();
    await Promise.resolve();
    expect(root.dataset.appearanceTransitioning).toBe('');
    expect(root.dataset.colorScheme).toBe('emerald');

    transitions[2]!.finish();
    await Promise.resolve();
    await Promise.resolve();
    expect(root.dataset.appearanceTransitioning).toBeUndefined();

    // Reduced motion interrupts an active transition and commits immediately.
    applyAppearance('light', 'nord', afterApply);
    expect(root.dataset.appearanceTransitioning).toBe('');
    stubReducedMotion(true);
    applyAppearance('light', 'peach', afterApply);
    expect(transitions[3]!.skipTransition).toHaveBeenCalledTimes(1);
    expect(root.dataset.appearanceTransitioning).toBeUndefined();
    expect(root.dataset.colorScheme).toBe('peach');
  });

  test('falls back to a matching timed CSS color transition when View Transitions are unavailable', () => {
    vi.useFakeTimers();
    stubReducedMotion(false);
    const root = document.documentElement;
    const afterApply = vi.fn();

    applyAppearance('dark', 'peach', afterApply);
    expect(root.dataset.appearanceTransitioning).toBeUndefined();

    applyAppearance('light', 'ocean', afterApply);
    expect(root.dataset.theme).toBe('light');
    expect(root.dataset.colorScheme).toBe('ocean');
    expect(root.dataset.appearanceTransitioning).toBe('fallback');
    expect(afterApply).toHaveBeenCalledTimes(2);

    // Rapid switch extends the cleanup window without dropping the marker early.
    vi.advanceTimersByTime(100);
    applyAppearance('dark', 'emerald', afterApply);
    vi.advanceTimersByTime(100);
    expect(root.dataset.appearanceTransitioning).toBe('fallback');
    vi.advanceTimersByTime(APPEARANCE_TRANSITION_DURATION_MS);
    expect(root.dataset.appearanceTransitioning).toBeUndefined();
  });

  test('commits tokens if a View Transition finishes without running its update callback', async () => {
    stubReducedMotion(false);
    const { transitions } = stubStartViewTransition();
    const root = document.documentElement;
    const afterApply = vi.fn();

    applyAppearance('dark', 'peach');
    applyAppearance('light', 'ocean', afterApply);
    expect(root.dataset.theme).toBe('dark');

    transitions[0]!.rejectFinished(new Error('aborted'));
    await Promise.resolve();
    await Promise.resolve();
    expect(root.dataset.theme).toBe('light');
    expect(root.dataset.colorScheme).toBe('ocean');
    expect(root.dataset.appearanceTransitioning).toBeUndefined();
    expect(afterApply).toHaveBeenCalledTimes(1);
  });

  test('clears switching marker even if forced style flush throws', () => {
    const root = document.documentElement;
    Object.defineProperty(root, 'offsetWidth', {
      configurable: true,
      get() {
        throw new Error('flush failed');
      },
    });

    expect(() => applyAppearance('dark', 'nord')).toThrow('flush failed');
    expect(root.dataset.theme).toBe('dark');
    expect(root.dataset.colorScheme).toBe('nord');
    expect(root.dataset.appearanceSwitching).toBeUndefined();
  });
});
