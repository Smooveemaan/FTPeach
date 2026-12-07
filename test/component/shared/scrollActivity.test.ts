import { afterEach, describe, expect, test, vi } from 'vitest';
import { installScrollActivity } from '../../../src/platform/scrollActivity.ts';

function makeScrollable(direction: 'ltr' | 'rtl' = 'ltr') {
  const container = document.createElement('div');
  container.style.overflowY = 'auto';
  container.style.direction = direction;
  Object.defineProperty(container, 'scrollHeight', { value: 400, configurable: true });
  Object.defineProperty(container, 'clientHeight', { value: 100, configurable: true });
  Object.defineProperty(container, 'scrollWidth', { value: 200, configurable: true });
  Object.defineProperty(container, 'clientWidth', { value: 200, configurable: true });
  vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({
    left: 100,
    right: 300,
    top: 50,
    bottom: 150,
    width: 200,
    height: 100,
    x: 100,
    y: 50,
    toJSON: () => ({}),
  });
  const child = document.createElement('div');
  container.appendChild(child);
  document.body.appendChild(container);
  return { container, child };
}

function pointerEvent(type: string, clientX: number, clientY: number) {
  return new MouseEvent(type, { bubbles: true, clientX, clientY, button: 0 });
}

describe('installScrollActivity', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('shows overlay scrollbar with end insets on scroll and hides after idle timeout', () => {
    vi.useFakeTimers();
    const dispose = installScrollActivity();
    const { container } = makeScrollable();
    try {
      container.dispatchEvent(new Event('scroll'));
      const vertical = document.querySelector<HTMLElement>('.app-scrollbar.is-vertical')!;
      expect(vertical.classList.contains('is-visible')).toBe(true);
      expect(vertical.style.left).toBe('292px');
      expect(vertical.style.top).toBe('54px');
      expect(vertical.style.height).toBe('92px');
      vi.advanceTimersByTime(699);
      expect(vertical.classList.contains('is-visible')).toBe(true);
      vi.advanceTimersByTime(1);
      expect(vertical.classList.contains('is-visible')).toBe(false);
    } finally {
      dispose();
    }
  });

  test('hides immediately when the active scrollable unmounts without polling via rAF', async () => {
    vi.useFakeTimers();
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
    const dispose = installScrollActivity();
    const { container } = makeScrollable();
    try {
      container.dispatchEvent(new Event('scroll'));
      const vertical = document.querySelector<HTMLElement>('.app-scrollbar.is-vertical')!;
      expect(vertical.classList.contains('is-visible')).toBe(true);
      expect(rafSpy).not.toHaveBeenCalled();
      container.remove();
      await Promise.resolve();
      expect(vertical.classList.contains('is-visible')).toBe(false);
      expect(rafSpy).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  test('coalesces DOM content shrink into a single rAF re-sync and hides when no longer scrollable', async () => {
    vi.useFakeTimers();
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const dispose = installScrollActivity();
    const { container, child } = makeScrollable();
    try {
      container.dispatchEvent(new Event('scroll'));
      const vertical = document.querySelector<HTMLElement>('.app-scrollbar.is-vertical')!;
      expect(vertical.classList.contains('is-visible')).toBe(true);
      expect(rafSpy).not.toHaveBeenCalled();

      // Clearing content shrinks scrollHeight and removes children while connected.
      Object.defineProperty(container, 'scrollHeight', { value: 100, configurable: true });
      child.remove();
      await Promise.resolve();
      expect(rafSpy).toHaveBeenCalledTimes(1);

      rafCallbacks.shift()!(16);
      expect(vertical.classList.contains('is-visible')).toBe(false);
      expect(rafSpy).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  test('shows overlay scrollbar only at the scrollbar edge in LTR and RTL', () => {
    const dispose = installScrollActivity();
    const ltr = makeScrollable('ltr');
    const rtl = makeScrollable('rtl');
    try {
      // Hovering panel content keeps the overlay hidden.
      ltr.child.dispatchEvent(pointerEvent('pointerover', 180, 100));
      expect(document.querySelector('.app-scrollbar.is-visible')).toBeNull();

      // Hovering the right edge in LTR shows it; moving back inside hides it.
      ltr.container.dispatchEvent(pointerEvent('pointermove', 295, 100));
      const vertical = document.querySelector<HTMLElement>('.app-scrollbar.is-vertical')!;
      expect(vertical.classList.contains('is-visible')).toBe(true);
      expect(vertical.style.left).toBe('292px');
      ltr.child.dispatchEvent(pointerEvent('pointermove', 180, 100));
      expect(vertical.classList.contains('is-visible')).toBe(false);

      // In RTL the vertical scrollbar sits on the left edge.
      rtl.child.dispatchEvent(pointerEvent('pointerover', 295, 100));
      expect(vertical.classList.contains('is-visible')).toBe(false);
      rtl.container.dispatchEvent(pointerEvent('pointermove', 105, 100));
      expect(vertical.classList.contains('is-visible')).toBe(true);
      expect(vertical.style.left).toBe('100px');
    } finally {
      dispose();
    }
  });
});
