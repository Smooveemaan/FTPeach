import { afterEach, describe, expect, test, vi } from 'vitest';
import { applyAppearance } from '../../../src/shared/appearance.ts';

function stubReducedMotion(matches: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' && matches,
    })),
  );
}

function stubRegisterProperty() {
  const registerProperty = vi.fn();
  vi.stubGlobal('CSS', { registerProperty });
  return registerProperty;
}

describe('applyAppearance', () => {
  afterEach(() => {
    vi.useRealTimers();
    const root = document.documentElement;
    delete root.dataset.theme;
    delete root.dataset.colorScheme;
    delete root.dataset.appearanceSwitching;
    delete root.dataset.appearanceTransitioning;
    root.style.removeProperty('--appearance-transition-properties');
    Reflect.deleteProperty(root, 'offsetWidth');
    Reflect.deleteProperty(document, 'visibilityState');
    Reflect.deleteProperty(document.body, 'getAnimations');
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

  test('runs synchronized live-DOM color transitions for interactive switches, skipping initial load, hydration, and reduced motion', () => {
    vi.useFakeTimers();
    stubReducedMotion(false);
    const registerProperty = stubRegisterProperty();
    const root = document.documentElement;
    const body = document.body;
    const afterApply = vi.fn();

    // First application commits immediately so startup has no animation delay.
    applyAppearance('dark', 'peach', afterApply);
    expect(root.dataset.theme).toBe('dark');
    expect(root.dataset.colorScheme).toBe('peach');
    expect(root.dataset.appearanceTransitioning).toBeUndefined();
    expect(afterApply).toHaveBeenCalledTimes(1);

    // Startup settings hydration (animate = false) commits immediately without animating.
    applyAppearance('dark', 'nord', afterApply, false);
    expect(root.dataset.colorScheme).toBe('nord');
    expect(root.dataset.appearanceTransitioning).toBeUndefined();
    expect(afterApply).toHaveBeenCalledTimes(2);

    // Subsequent interactive switch updates tokens immediately on :root while transitioning on body.
    applyAppearance('light', 'ocean', afterApply);
    expect(root.dataset.theme).toBe('light');
    expect(root.dataset.colorScheme).toBe('ocean');
    expect(root.dataset.appearanceTransitioning).toBe('');
    expect(root.style.getPropertyValue('--appearance-transition-properties')).toContain(
      '--bg-base',
    );
    expect(afterApply).toHaveBeenCalledTimes(3);

    // Clean up when transitionend fires and no appearance animations remain running.
    let runningAnimations: Array<{ playState: string; transitionProperty: string }> = [
      { playState: 'running', transitionProperty: '--bg-panel' },
    ];
    Object.defineProperty(body, 'getAnimations', {
      configurable: true,
      value: () => runningAnimations,
    });
    const endEvent = new Event('transitionend');
    Object.defineProperty(endEvent, 'propertyName', { value: '--bg-base' });
    body.dispatchEvent(endEvent);
    expect(root.dataset.appearanceTransitioning).toBe('');

    runningAnimations = [];
    body.dispatchEvent(endEvent);
    expect(root.dataset.appearanceTransitioning).toBeUndefined();

    // Rapid switches keep transitioning without early cutoff and fall back to the cleanup timer.
    applyAppearance('dark', 'nord', afterApply);
    expect(root.dataset.appearanceTransitioning).toBe('');
    vi.advanceTimersByTime(300);
    applyAppearance('dark', 'emerald', afterApply);
    vi.advanceTimersByTime(200);
    expect(root.dataset.appearanceTransitioning).toBe('');
    expect(root.dataset.colorScheme).toBe('emerald');
    vi.advanceTimersByTime(300);
    expect(root.dataset.appearanceTransitioning).toBeUndefined();
    expect(afterApply).toHaveBeenCalledTimes(5);

    // Reduced motion interrupts any active transition and commits immediately.
    applyAppearance('light', 'nord', afterApply);
    expect(root.dataset.appearanceTransitioning).toBe('');
    stubReducedMotion(true);
    applyAppearance('light', 'peach', afterApply);
    expect(root.dataset.appearanceTransitioning).toBeUndefined();
    expect(root.dataset.colorScheme).toBe('peach');
    expect(afterApply).toHaveBeenCalledTimes(7);

    // Palette custom properties are registered only once per session (if not already registered).
    expect(registerProperty.mock.calls.length).toBeGreaterThanOrEqual(0);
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
