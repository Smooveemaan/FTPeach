import { act, render, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { useTruncated } from '../../../src/hooks/useTruncated.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test.each([
  ['fits exactly', 10, 110, 100, false],
  ['fits with layout rounding noise', 10, 110.015625, 100, false],
  ['fits with rounded integer scroll metrics', 10, 110, 101, false],
  ['clips an eighth of a pixel', 10, 110.125, 100, true],
  ['clips a fraction on the right', 10, 110.25, 100, true],
  ['clips a fraction on the left', 9.75, 110, 100, true],
  ['overflows by one integer pixel', 10, 111, 101, true],
] as const)('%s', (_, left, right, scrollWidth, expected) => {
  const element = document.createElement('div');
  element.innerHTML = '<bdi>Desktop</bdi><span aria-hidden="true"></span>';
  Object.defineProperties(element, {
    scrollWidth: { value: scrollWidth },
    clientWidth: { value: 100 },
  });
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 0, 100, 16));
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(left, 0, right - left, 16),
  );
  const { result, rerender } = renderHook(({ tick }) => useTruncated([tick]), {
    initialProps: { tick: 0 },
  });
  result.current[0].current = element;
  rerender({ tick: 1 });
  expect(result.current[1]).toBe(expected);
});

test('resize bursts defer text measurements and unmount cancels pending work', () => {
  vi.useFakeTimers();
  let resize!: () => void;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  const element = document.createElement('div');
  element.textContent = 'Desktop';
  Object.defineProperties(element, {
    scrollWidth: { value: 100 },
    clientWidth: { value: 100 },
  });
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 16));
  const measure = vi.spyOn(Range.prototype, 'getBoundingClientRect');
  measure.mockReturnValue(new DOMRect(0, 0, 80, 16));
  const { result, rerender, unmount } = renderHook(({ tick }) => useTruncated([tick]), {
    initialProps: { tick: 0 },
  });
  result.current[0].current = element;
  rerender({ tick: 1 });
  expect(result.current[1]).toBe(false);
  measure.mockClear();
  measure.mockReturnValue(new DOMRect(0, 0, 100.25, 16));

  for (let index = 0; index < 10; index += 1) {
    act(() => {
      resize();
      vi.advanceTimersByTime(50);
    });
  }
  expect(measure).not.toHaveBeenCalled();
  act(() => {
    vi.advanceTimersByTime(50);
  });
  expect(measure).toHaveBeenCalledTimes(1);
  expect(result.current[1]).toBe(true);

  act(() => resize());
  measure.mockReturnValue(new DOMRect(0, 0, 80, 16));
  rerender({ tick: 2 });
  expect(result.current[1]).toBe(false);
  measure.mockClear();
  act(() => {
    resize();
  });
  unmount();
  act(() => {
    vi.advanceTimersByTime(100);
  });
  expect(measure).not.toHaveBeenCalled();
});

test('multiple hooks share one singleton ResizeObserver and dispatch resize entries per target', () => {
  vi.useFakeTimers();
  let instances = 0;
  let notify!: (_entries: ResizeObserverEntry[]) => void;
  const observe = vi.fn();
  const unobserve = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: (_entries: ResizeObserverEntry[]) => void) {
        instances += 1;
        notify = callback;
      }
      observe = observe;
      unobserve = unobserve;
      disconnect = disconnect;
    },
  );
  const elA = document.createElement('div');
  const elB = document.createElement('div');
  elA.textContent = 'a';
  elB.textContent = 'b';
  const rectA = vi.spyOn(elA, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 16));
  const rectB = vi.spyOn(elB, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 16));
  const hookA = renderHook(({ tick }) => useTruncated([tick]), { initialProps: { tick: 0 } });
  const hookB = renderHook(({ tick }) => useTruncated([tick]), { initialProps: { tick: 0 } });
  hookA.result.current[0].current = elA;
  hookB.result.current[0].current = elB;
  hookA.rerender({ tick: 1 });
  hookB.rerender({ tick: 1 });

  expect(instances).toBe(1);
  expect(observe).toHaveBeenCalledTimes(2);
  expect(unobserve).not.toHaveBeenCalled();

  // Changing deps on the same element must not unobserve/re-observe it.
  hookA.rerender({ tick: 2 });
  hookA.rerender({ tick: 3 });
  expect(observe).toHaveBeenCalledTimes(2);
  expect(unobserve).not.toHaveBeenCalled();

  // ResizeObserver entries dispatch only to the resized target, leaving siblings untouched.
  rectA.mockClear();
  rectB.mockClear();
  act(() => {
    notify([{ target: elA } as unknown as ResizeObserverEntry]);
    vi.advanceTimersByTime(100);
  });
  expect(rectA).toHaveBeenCalledTimes(1);
  expect(rectB).not.toHaveBeenCalled();

  hookA.unmount();
  expect(unobserve).toHaveBeenCalledWith(elA);
  hookB.unmount();
  expect(unobserve).toHaveBeenCalledWith(elB);
});

test('dynamically toggling a ref node without changing deps syncs observation and resets truncation', () => {
  const observe = vi.fn();
  const unobserve = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = observe;
      unobserve = unobserve;
      disconnect() {}
    },
  );
  const measure = vi
    .spyOn(Range.prototype, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(0, 0, 120, 16));

  function ToggleCell({ visible }: { visible: boolean }) {
    const [ref, truncated] = useTruncated<HTMLDivElement>(['constant']);
    return (
      <div data-truncated={String(truncated)}>
        {visible ? <div ref={ref}>overflowing-text</div> : null}
      </div>
    );
  }

  vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 100, 16),
  );
  const view = render(<ToggleCell visible />);
  try {
    const firstEl = observe.mock.calls[0]?.[0] as HTMLDivElement;
    expect(firstEl).toBeInstanceOf(HTMLDivElement);
    expect(view.container.firstElementChild?.getAttribute('data-truncated')).toBe('true');

    // Hiding the element unobserves the detached node and clears stale truncation state.
    view.rerender(<ToggleCell visible={false} />);
    expect(unobserve).toHaveBeenCalledWith(firstEl);
    expect(view.container.firstElementChild?.getAttribute('data-truncated')).toBe('false');

    // Showing it again with unchanged deps observes the new node and re-measures it.
    view.rerender(<ToggleCell visible />);
    const secondEl = observe.mock.calls[1]?.[0] as HTMLDivElement;
    expect(secondEl).toBeInstanceOf(HTMLDivElement);
    expect(secondEl).not.toBe(firstEl);
    expect(view.container.firstElementChild?.getAttribute('data-truncated')).toBe('true');
  } finally {
    view.unmount();
    measure.mockRestore();
  }
});
