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

  test('reuses cached scrollable bounds during pointermove and invalidates on window resize', () => {
    const dispose = installScrollActivity();
    const { container, child } = makeScrollable('ltr');
    const rectSpy = vi.mocked(container.getBoundingClientRect);
    try {
      child.dispatchEvent(pointerEvent('pointerover', 180, 100));
      const callsAfterEnter = rectSpy.mock.calls.length;
      expect(callsAfterEnter).toBeGreaterThan(0);

      for (let x = 185; x <= 220; x += 5) {
        child.dispatchEvent(pointerEvent('pointermove', x, 100));
      }
      expect(rectSpy.mock.calls.length).toBe(callsAfterEnter);

      window.dispatchEvent(new Event('resize'));
      child.dispatchEvent(pointerEvent('pointermove', 225, 100));
      expect(rectSpy.mock.calls.length).toBeGreaterThan(callsAfterEnter);
    } finally {
      dispose();
    }
  });

  test('ignores scroll events from containers clipped away by a collapsed overflow-hidden ancestor', () => {
    const dispose = installScrollActivity();
    const visible = makeScrollable();

    // Models a collapsed log panel: the body retains padding-bottom (6px) and
    // scrollHeight > clientHeight, but sits strictly below its clipped parent.
    const collapsedPanel = document.createElement('div');
    collapsedPanel.style.overflow = 'hidden';
    vi.spyOn(collapsedPanel, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 600,
      top: 846,
      bottom: 874,
      width: 600,
      height: 28,
      x: 0,
      y: 846,
      toJSON: () => ({}),
    });
    const clippedBody = document.createElement('div');
    clippedBody.style.overflowY = 'auto';
    Object.defineProperty(clippedBody, 'scrollHeight', { value: 500, configurable: true });
    Object.defineProperty(clippedBody, 'clientHeight', { value: 6, configurable: true });
    Object.defineProperty(clippedBody, 'clientTop', { value: 1, configurable: true });
    Object.defineProperty(clippedBody, 'scrollWidth', { value: 600, configurable: true });
    Object.defineProperty(clippedBody, 'clientWidth', { value: 600, configurable: true });
    vi.spyOn(clippedBody, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 600,
      top: 874,
      bottom: 881,
      width: 600,
      height: 7,
      x: 0,
      y: 874,
      toJSON: () => ({}),
    });
    collapsedPanel.appendChild(clippedBody);
    document.body.appendChild(collapsedPanel);

    try {
      clippedBody.dispatchEvent(new Event('scroll'));
      expect(document.querySelector('.app-scrollbar.is-visible')).toBeNull();

      // A background scroll inside the collapsed panel must not steal or hide
      // an active scrollbar on another visible pane.
      visible.container.dispatchEvent(new Event('scroll'));
      const vertical = document.querySelector<HTMLElement>('.app-scrollbar.is-vertical')!;
      expect(vertical.classList.contains('is-visible')).toBe(true);
      expect(vertical.style.top).toBe('54px');

      clippedBody.dispatchEvent(new Event('scroll'));
      expect(vertical.classList.contains('is-visible')).toBe(true);
      expect(vertical.style.top).toBe('54px');
    } finally {
      dispose();
    }
  });

  test('clamps thumb size to the available track on short containers without overflowing', () => {
    const dispose = installScrollActivity();
    const { container } = makeScrollable();
    Object.defineProperty(container, 'clientHeight', { value: 16, configurable: true });
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      right: 300,
      top: 50,
      bottom: 66,
      width: 200,
      height: 16,
      x: 100,
      y: 50,
      toJSON: () => ({}),
    });
    try {
      container.dispatchEvent(new Event('scroll'));
      const vertical = document.querySelector<HTMLElement>('.app-scrollbar.is-vertical')!;
      const thumb = vertical.querySelector<HTMLElement>('.app-scrollbar-thumb')!;
      expect(vertical.classList.contains('is-visible')).toBe(true);
      expect(vertical.style.height).toBe('8px');
      expect(thumb.style.height).toBe('8px');
    } finally {
      dispose();
    }
  });

  test('does not clip position-fixed scrollables against overflow-hidden ancestors', () => {
    const dispose = installScrollActivity();
    const host = document.createElement('div');
    host.style.overflow = 'hidden';
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 200,
      top: 0,
      bottom: 28,
      width: 200,
      height: 28,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const popup = document.createElement('div');
    popup.style.position = 'fixed';
    popup.style.overflowY = 'auto';
    Object.defineProperty(popup, 'scrollHeight', { value: 300, configurable: true });
    Object.defineProperty(popup, 'clientHeight', { value: 100, configurable: true });
    Object.defineProperty(popup, 'scrollWidth', { value: 180, configurable: true });
    Object.defineProperty(popup, 'clientWidth', { value: 180, configurable: true });
    vi.spyOn(popup, 'getBoundingClientRect').mockReturnValue({
      left: 10,
      right: 190,
      top: 40,
      bottom: 140,
      width: 180,
      height: 100,
      x: 10,
      y: 40,
      toJSON: () => ({}),
    });
    host.appendChild(popup);
    document.body.appendChild(host);
    try {
      popup.dispatchEvent(new Event('scroll'));
      const vertical = document.querySelector<HTMLElement>('.app-scrollbar.is-vertical')!;
      expect(vertical.classList.contains('is-visible')).toBe(true);
      expect(vertical.style.top).toBe('44px');
      expect(vertical.style.height).toBe('92px');
    } finally {
      dispose();
    }
  });

  test('does not hover-reveal overlay scrollbars while dragging files, while scroll events still show them', () => {
    vi.useFakeTimers();
    const dispose = installScrollActivity();
    const { container, child } = makeScrollable('ltr');
    try {
      child.dispatchEvent(pointerEvent('pointerover', 180, 100));
      // Even if edge hover was active right before a drag, moving during the drag clears it.
      container.dispatchEvent(pointerEvent('pointermove', 295, 100));
      const vertical = document.querySelector<HTMLElement>('.app-scrollbar.is-vertical')!;
      expect(vertical.classList.contains('is-visible')).toBe(true);

      document.body.classList.add('drag-move-active');
      container.dispatchEvent(pointerEvent('pointermove', 295, 100));
      expect(vertical.classList.contains('is-visible')).toBe(false);

      // Actual scrolling (e.g. drag auto-scroll) still displays the scrollbar indicator.
      container.dispatchEvent(new Event('scroll'));
      expect(vertical.classList.contains('is-visible')).toBe(true);
      vi.advanceTimersByTime(700);
      expect(vertical.classList.contains('is-visible')).toBe(false);

      // Once the drag ends, edge hover reveals the scrollbar again.
      document.body.classList.remove('drag-move-active');
      container.dispatchEvent(pointerEvent('pointermove', 295, 100));
      expect(vertical.classList.contains('is-visible')).toBe(true);
    } finally {
      document.body.classList.remove('drag-move-active');
      dispose();
    }
  });
});
