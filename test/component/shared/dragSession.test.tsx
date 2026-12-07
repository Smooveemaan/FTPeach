import { renderHook } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { useDragSession } from '../../../src/hooks/resize/useDragSession.ts';

describe('useDragSession', () => {
  test('ends an active drag session on window blur or Escape without firing onEnd twice or handling late mousemove', () => {
    const onMove = vi.fn();
    const onEnd = vi.fn();

    const { rerender, unmount } = renderHook(
      ({ active }) =>
        useDragSession({
          active,
          cursor: 'col-resize',
          createHandlers: () => ({ onMove, onEnd }),
          dependencies: [],
        }),
      { initialProps: { active: true } },
    );

    expect(document.body.classList.contains('resize-active')).toBe(true);
    window.dispatchEvent(new Event('blur'));
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 250 }));
    document.dispatchEvent(new MouseEvent('mouseup'));
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onMove).not.toHaveBeenCalled();

    rerender({ active: false });
    expect(document.body.classList.contains('resize-active')).toBe(false);

    onEnd.mockClear();
    onMove.mockClear();
    rerender({ active: true });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 300 }));
    window.dispatchEvent(new Event('blur'));
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onMove).not.toHaveBeenCalled();

    unmount();
    expect(document.body.classList.contains('resize-active')).toBe(false);
  });

  test('Escape during an active drag session intercepts in capture phase and stops propagation to bubble listeners', () => {
    const onEnd = vi.fn();
    const bubbleDocListener = vi.fn();
    const input = document.createElement('input');
    const inputBubbleSwallow = vi.fn((event: KeyboardEvent) => event.stopPropagation());
    input.addEventListener('keydown', inputBubbleSwallow);
    document.body.append(input);
    document.addEventListener('keydown', bubbleDocListener);

    const { unmount } = renderHook(() =>
      useDragSession({
        active: true,
        cursor: 'col-resize',
        createHandlers: () => ({ onMove: vi.fn(), onEnd }),
        dependencies: [],
      }),
    );

    try {
      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(event);
      expect(onEnd).toHaveBeenCalledTimes(1);
      expect(event.defaultPrevented).toBe(true);
      expect(inputBubbleSwallow).not.toHaveBeenCalled();
      expect(bubbleDocListener).not.toHaveBeenCalled();
    } finally {
      unmount();
      document.removeEventListener('keydown', bubbleDocListener);
      input.remove();
    }
  });
});
