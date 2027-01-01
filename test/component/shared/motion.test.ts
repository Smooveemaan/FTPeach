import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  animateDockReveal,
  animateDockSlide,
  animateFlipOffset,
  animateHeightReveal,
  animateIconSpin,
  animateRowCollapse,
  animateRowHighlight,
  cancelElementAnimation,
} from '../../../src/shared/motion.ts';

function stubReducedMotion(reduced: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: reduced && query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

function attachMockAnimate(el: HTMLElement) {
  const created: Array<{
    keyframes: Keyframe[] | PropertyIndexedKeyframes | null;
    options?: number | KeyframeAnimationOptions;
    cancelled: boolean;
    finish: () => void;
    cancel: () => void;
  }> = [];

  el.animate = vi.fn((keyframes, options) => {
    const listeners = new Map<string, Array<() => void>>();
    const emit = (type: string) => {
      for (const fn of listeners.get(type) ?? []) fn();
    };
    const record = {
      keyframes,
      options,
      cancelled: false,
      finish: () => emit('finish'),
      cancel: () => {
        record.cancelled = true;
        emit('cancel');
      },
    };
    created.push(record);
    return {
      addEventListener: (type: string, fn: () => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      cancel: record.cancel,
    } as unknown as Animation;
  });

  return created;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('motion WAAPI helpers', () => {
  test('animateFlipOffset animates significant deltas and cancels previous animations', () => {
    stubReducedMotion(false);
    const el = document.createElement('div');
    const anims = attachMockAnimate(el);

    animateFlipOffset(el, 'x', 0.4, 140);
    expect(anims).toHaveLength(0);

    animateFlipOffset(el, 'x', 80, 140);
    expect(anims).toHaveLength(1);
    expect(anims[0]!.keyframes).toEqual([
      { transform: 'translateX(80px)' },
      { transform: 'translateX(0)' },
    ]);
    expect(anims[0]!.options).toEqual({
      duration: 140,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    });

    animateFlipOffset(el, 'y', -28, 150);
    expect(anims[0]!.cancelled).toBe(true);
    expect(anims).toHaveLength(2);
    expect(anims[1]!.keyframes).toEqual([
      { transform: 'translateY(-28px)' },
      { transform: 'translateY(0)' },
    ]);
  });

  test('animateHeightReveal clips overflow only during the animation and restores it on finish or cancel', () => {
    stubReducedMotion(false);
    const el = document.createElement('div');
    el.style.overflow = 'visible';
    Object.defineProperty(el, 'scrollHeight', { value: 96, configurable: true });
    const anims = attachMockAnimate(el);

    animateHeightReveal(el, 150);
    expect(anims).toHaveLength(1);
    expect(el.style.overflow).toBe('clip');

    anims[0]!.finish();
    expect(el.style.overflow).toBe('visible');

    animateHeightReveal(el, 150);
    expect(el.style.overflow).toBe('clip');
    cancelElementAnimation(el);
    expect(anims[1]!.cancelled).toBe(true);
    expect(el.style.overflow).toBe('visible');
  });

  test('animateDockReveal skips when prefers-reduced-motion is enabled', () => {
    stubReducedMotion(true);
    const el = document.createElement('div');
    const anims = attachMockAnimate(el);

    animateDockReveal(el, 160);
    animateFlipOffset(el, 'x', 100, 140);
    Object.defineProperty(el, 'scrollHeight', { value: 120, configurable: true });
    animateHeightReveal(el, 150);
    expect(anims).toHaveLength(0);

    stubReducedMotion(false);
    animateDockReveal(el, 160);
    expect(anims).toHaveLength(1);
    expect(anims[0]!.keyframes).toEqual([
      { clipPath: 'inset(100% 0 0 0)' },
      { clipPath: 'inset(0 0 0 0)' },
    ]);
  });

  test('animateDockSlide slides height in/out without opacity dimming and stays interruptible', () => {
    stubReducedMotion(false);
    const el = document.createElement('div');
    let liveHeight = 140;
    el.getBoundingClientRect = () => ({ height: liveHeight }) as DOMRect;
    const anims = attachMockAnimate(el);

    animateDockSlide(el, 'in', { duration: 160 });
    expect(anims).toHaveLength(1);
    expect(anims[0]!.keyframes).toEqual([
      { flexBasis: '0px', height: '0px', minHeight: '0px', flexShrink: 0 },
      { flexBasis: '140px', height: '140px', minHeight: '0px', flexShrink: 0 },
    ]);
    anims[0]!.finish();

    const onFinish = vi.fn();
    animateDockSlide(el, 'out', { duration: 160, onFinish });
    expect(anims).toHaveLength(2);
    expect(el.style.pointerEvents).toBe('none');
    expect(anims[1]!.keyframes).toEqual([
      { flexBasis: '140px', height: '140px', minHeight: '0px', flexShrink: 0 },
      { flexBasis: '0px', height: '0px', minHeight: '0px', flexShrink: 0 },
    ]);

    // Re-opening mid-close cancels close without calling onFinish and slides from live height.
    liveHeight = 52;
    el.getBoundingClientRect = () => {
      const current = liveHeight;
      liveHeight = 140;
      return { height: current } as DOMRect;
    };
    animateDockSlide(el, 'in', { duration: 160 });
    expect(anims[1]!.cancelled).toBe(true);
    expect(onFinish).not.toHaveBeenCalled();
    expect(el.style.pointerEvents).toBe('');
    expect(anims[2]!.keyframes).toEqual([
      { flexBasis: '52px', height: '52px', minHeight: '0px', flexShrink: 0 },
      { flexBasis: '140px', height: '140px', minHeight: '0px', flexShrink: 0 },
    ]);

    // Completing a close calls onFinish and restores pointer events.
    el.getBoundingClientRect = () => ({ height: 140 }) as DOMRect;
    animateDockSlide(el, 'out', { duration: 160, onFinish });
    anims[3]!.finish();
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(el.style.pointerEvents).toBe('');

    // Reduced motion completes close immediately with zero animations.
    stubReducedMotion(true);
    const immediateFinish = vi.fn();
    animateDockSlide(el, 'out', { duration: 160, onFinish: immediateFinish });
    expect(immediateFinish).toHaveBeenCalledTimes(1);
    expect(anims).toHaveLength(4);
  });

  test('Stage 3 helpers (spin, row collapse, row highlight) honor reduced motion', () => {
    stubReducedMotion(false);
    const el = document.createElement('div');
    el.getBoundingClientRect = () => ({ height: 34 }) as DOMRect;
    const anims = attachMockAnimate(el);

    animateIconSpin(el, 300);
    expect(anims[0]!.keyframes).toEqual([
      { transform: 'rotate(0deg)' },
      { transform: 'rotate(360deg)' },
    ]);

    const onRemoved = vi.fn();
    animateRowCollapse(el, 130, onRemoved);
    expect(el.style.pointerEvents).toBe('none');
    expect(anims[1]!.keyframes).toEqual([
      { height: '34px', minHeight: '0px', marginBottom: '0px', opacity: 1 },
      { height: '0px', minHeight: '0px', marginBottom: '0px', opacity: 0 },
    ]);
    anims[1]!.finish();
    expect(onRemoved).toHaveBeenCalledTimes(1);
    expect(el.style.pointerEvents).toBe('');

    const onHeaderCollapsed = vi.fn();
    animateRowCollapse(el, 110, onHeaderCollapsed, { fade: false });
    expect(anims[2]!.keyframes).toEqual([
      { height: '34px', minHeight: '0px', marginBottom: '0px' },
      { height: '0px', minHeight: '0px', marginBottom: '0px' },
    ]);
    anims[2]!.finish();
    expect(onHeaderCollapsed).toHaveBeenCalledTimes(1);

    animateRowHighlight(el, 500);
    expect(anims[3]!.keyframes).toEqual([
      { backgroundColor: 'var(--accent-primary-dim)' },
      { backgroundColor: 'transparent' },
    ]);

    stubReducedMotion(true);
    const reducedRemove = vi.fn();
    animateIconSpin(el, 300);
    animateRowCollapse(el, 130, reducedRemove);
    animateRowHighlight(el, 500);
    expect(reducedRemove).toHaveBeenCalledTimes(1);
    expect(anims).toHaveLength(4);
  });
});
