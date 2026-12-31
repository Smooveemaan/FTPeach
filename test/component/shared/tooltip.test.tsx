/* eslint no-unused-vars: ["warn", { "argsIgnorePattern": "^_|^this$" }] -- TypeScript receiver annotations are not runtime arguments. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { flashTooltip, useTooltip } from '../../../src/hooks/useTooltip.ts';

function Harness({ text = 'Help', below = false }: { text?: string; below?: boolean }) {
  useTooltip();
  return (
    <div data-tooltip-below={below ? '' : undefined}>
      <button data-tooltip={text}>
        <span>anchor</span>
      </button>
      <button>other</button>
    </div>
  );
}
const bubble = () => document.querySelector<HTMLDivElement>('.floating-tooltip')!;
const visible = () => bubble().classList.contains('visible');

beforeEach(() => {
  vi.useFakeTimers();
  document.documentElement.removeAttribute('data-keyboard-navigation');
  document.body.classList.remove('resize-active');
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains('floating-tooltip')) return new DOMRect(0, 0, 100, 20);
    return new DOMRect(100, 100, 100, 30);
  });
});
afterEach(() => {
  vi.useRealTimers();
  document.documentElement.removeAttribute('data-keyboard-navigation');
  document.body.classList.remove('resize-active');
});

test('hover waits, uses the latest pointer position and leaves without a delayed popup', () => {
  render(<Harness />);
  fireEvent.mouseOver(screen.getByText('anchor'), { clientX: 120 });
  act(() => {
    vi.advanceTimersByTime(499);
  });
  expect(visible()).toBe(false);
  fireEvent.mouseMove(document, { clientX: 170 });
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(visible()).toBe(true);
  expect(bubble().textContent).toBe('Help');
  expect(bubble().style.left).toBe('120px');
  expect(bubble().style.top).toBe('72px');
  fireEvent.mouseOut(screen.getByText('anchor'), { relatedTarget: screen.getByText('other') });
  expect(visible()).toBe(false);
  fireEvent.mouseOver(screen.getByText('anchor'));
  fireEvent.mouseOut(screen.getByText('anchor'));
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(false);
});

test('moving between children of an anchor neither dismisses nor restarts its tooltip', () => {
  render(<Harness />);
  const anchor = screen.getByText('anchor');
  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(400);
  });
  fireEvent.mouseOver(anchor.parentElement!);
  fireEvent.mouseOut(anchor.parentElement!, { relatedTarget: anchor });
  act(() => {
    vi.advanceTimersByTime(100);
  });
  expect(visible()).toBe(true);
});

test('mouse focus does not show a tooltip but keyboard focus does', () => {
  render(<Harness />);
  const anchor = screen.getByRole('button', { name: 'anchor' });
  // jsdom does not determine keyboard focus visibility from native input.
  vi.spyOn(anchor, 'matches').mockImplementation((selector) => selector === ':focus-visible');
  act(() => anchor.focus());
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(false);
  document.documentElement.setAttribute('data-keyboard-navigation', '');
  fireEvent.focusIn(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(true);
  expect(bubble().style.left).toBe('100px');
  fireEvent.focusOut(anchor, { relatedTarget: screen.getByText('other') });
  expect(visible()).toBe(false);
});

test('returning focus from another window does not redisplay the same focused tooltip', () => {
  render(<Harness />);
  document.documentElement.setAttribute('data-keyboard-navigation', '');
  const anchor = screen.getByRole('button', { name: 'anchor' });
  vi.spyOn(anchor, 'matches').mockImplementation((selector) => selector === ':focus-visible');
  act(() => anchor.focus());
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(true);
  fireEvent.blur(window);
  fireEvent.focusOut(anchor);
  fireEvent.focus(window);
  fireEvent.focusIn(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(false);
});

test('removed anchors and unmounted listeners cannot leave floating tooltips behind', async () => {
  const { unmount } = render(<Harness />);
  const anchor = screen.getByRole('button', { name: 'anchor' });
  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(true);
  await act(async () => anchor.remove());
  expect(visible()).toBe(false);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

test('pointer down dismisses active tooltip and allows redisplay on re-hover', () => {
  render(<Harness />);
  const anchor = screen.getByRole('button', { name: 'anchor' });
  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(true);

  fireEvent.pointerDown(anchor);
  expect(visible()).toBe(false);

  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(true);
});

test('drag and resize sessions suppress hover tooltips until finished', () => {
  render(<Harness />);
  const anchor = screen.getByRole('button', { name: 'anchor' });

  fireEvent.mouseOver(anchor, { buttons: 1 });
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(false);

  document.body.classList.add('resize-active');
  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(false);

  document.body.classList.remove('resize-active');
  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(true);
});

test('inert container dismisses active tooltip and prevents re-hover until removed', async () => {
  const { container } = render(<Harness />);
  const anchor = screen.getByRole('button', { name: 'anchor' });
  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(true);

  await act(async () => {
    container.setAttribute('inert', '');
  });
  expect(visible()).toBe(false);

  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(false);

  await act(async () => {
    container.removeAttribute('inert');
  });
  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(true);
});

test('an empty tooltip does not display stale text from a previous anchor', () => {
  render(<Harness text="" />);
  fireEvent.mouseOver(screen.getByText('anchor'));
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(false);
});

test('flash messages replace the previous timeout, expire and dismiss on pointer down', () => {
  render(<Harness />);
  const anchor = screen.getByRole('button', { name: 'anchor' });
  act(() => flashTooltip(anchor, 'Copied', 100));
  expect(visible()).toBe(true);
  expect(bubble().style.top).toBe('138px');
  act(() => {
    vi.advanceTimersByTime(50);
  });
  act(() => flashTooltip(anchor, 'Copied again', 200));
  act(() => {
    vi.advanceTimersByTime(100);
  });
  expect(visible()).toBe(true);
  expect(bubble().textContent).toBe('Copied again');
  act(() => {
    vi.advanceTimersByTime(100);
  });
  expect(visible()).toBe(false);
  act(() => flashTooltip(anchor, 'Copied'));
  fireEvent.mouseDown(document);
  expect(visible()).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

test('hovering after a flash cannot be hidden by the old flash timeout', () => {
  render(<Harness />);
  const anchor = screen.getByRole('button', { name: 'anchor' });
  act(() => flashTooltip(anchor, 'Copied', 800));
  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(bubble().textContent).toBe('Help');
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(true);
});

test('flashTooltip cancels a pending hover timer so hover cannot overwrite the flash', () => {
  render(<Harness />);
  const anchor = screen.getByRole('button', { name: 'anchor' });
  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(300);
  });
  act(() => flashTooltip(anchor, 'Copied', 1000));
  expect(bubble().textContent).toBe('Copied');
  act(() => {
    vi.advanceTimersByTime(400);
  });
  expect(visible()).toBe(true);
  expect(bubble().textContent).toBe('Copied');
});

test('Escape and scroll dismiss an active tooltip', () => {
  render(<Harness />);
  const anchor = screen.getByRole('button', { name: 'anchor' });
  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(true);

  fireEvent.keyDown(document, { key: 'Escape' });
  expect(visible()).toBe(false);

  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(true);

  fireEvent.scroll(document);
  expect(visible()).toBe(false);
});

test('aria-expanded="true" suppresses and dismisses tooltips and live data-tooltip updates in place', async () => {
  render(<Harness />);
  const anchor = screen.getByRole('button', { name: 'anchor' });
  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(bubble().textContent).toBe('Help');

  await act(async () => {
    anchor.setAttribute('data-tooltip', 'Updated help');
  });
  expect(visible()).toBe(true);
  expect(bubble().textContent).toBe('Updated help');

  await act(async () => {
    anchor.setAttribute('aria-expanded', 'true');
  });
  expect(visible()).toBe(false);

  fireEvent.mouseOver(anchor);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(false);
});

test('disabled buttons show tooltips via hit-testing and hide when pointer moves away', () => {
  function DisabledHarness() {
    useTooltip();
    return (
      <div>
        <button disabled data-tooltip="Not supported">
          disabled-action
        </button>
        <button>other</button>
      </div>
    );
  }
  render(<DisabledHarness />);
  const disabledBtn = screen.getByRole('button', { name: 'disabled-action' });
  const otherBtn = screen.getByRole('button', { name: 'other' });
  const original = document.elementFromPoint;
  const hitSpy = vi.fn().mockReturnValue(disabledBtn);
  document.elementFromPoint = hitSpy;
  try {
    fireEvent.mouseMove(document, { clientX: 120, clientY: 110 });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(visible()).toBe(true);
    expect(bubble().textContent).toBe('Not supported');

    hitSpy.mockReturnValue(otherBtn);
    fireEvent.mouseMove(document, { clientX: 250, clientY: 110 });
    expect(visible()).toBe(false);
  } finally {
    document.elementFromPoint = original;
  }
});

test('mousemove over ordinary elements never calls elementFromPoint and still handles disabled controls and their children', () => {
  function MixedHarness() {
    useTooltip();
    return (
      <div>
        <div className="toolbar">
          <button disabled data-tooltip="Not supported">
            <span>disabled-action</span>
          </button>
        </div>
        <div className="file-list">
          <div className="row">
            <span>report.pdf</span>
          </div>
          <button data-tooltip="Help">enabled-action</button>
        </div>
      </div>
    );
  }
  render(<MixedHarness />);
  const disabledLabel = screen.getByText('disabled-action');
  const disabledBtn = screen.getByRole('button', { name: 'disabled-action' });
  const toolbar = disabledBtn.parentElement!;
  const rowText = screen.getByText('report.pdf');
  const fileList = rowText.closest('.file-list')!;
  const enabledBtn = screen.getByRole('button', { name: 'enabled-action' });
  const original = document.elementFromPoint;
  const hitSpy = vi.fn().mockReturnValue(disabledBtn);
  document.elementFromPoint = hitSpy;
  try {
    fireEvent.mouseMove(rowText, { clientX: 50, clientY: 50 });
    fireEvent.mouseMove(fileList, { clientX: 60, clientY: 60 });
    fireEvent.mouseMove(enabledBtn, { clientX: 70, clientY: 70 });
    expect(hitSpy).not.toHaveBeenCalled();

    // Moving directly onto a descendant inside a disabled button resolves via closest() without hit-testing.
    fireEvent.mouseMove(disabledLabel, { clientX: 120, clientY: 110 });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(visible()).toBe(true);
    expect(bubble().textContent).toBe('Not supported');
    expect(hitSpy).not.toHaveBeenCalled();

    // Moving off hides it cleanly, then hovering the disabled button's direct parent resolves via hit-testing.
    fireEvent.mouseMove(rowText, { clientX: 50, clientY: 50 });
    expect(visible()).toBe(false);
    expect(hitSpy).not.toHaveBeenCalled();

    fireEvent.mouseMove(toolbar, { clientX: 120, clientY: 110 });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(visible()).toBe(true);
    expect(hitSpy).toHaveBeenCalledTimes(1);

    // Moving onto ordinary content hides the disabled tooltip without hit-testing.
    hitSpy.mockClear();
    fireEvent.mouseMove(rowText, { clientX: 50, clientY: 50 });
    expect(visible()).toBe(false);
    expect(hitSpy).not.toHaveBeenCalled();
  } finally {
    document.elementFromPoint = original;
  }
});

test.each([false, true])(
  'position flips away from the viewport edge (prefer below: %s)',
  (below) => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('floating-tooltip')) return new DOMRect(0, 0, 100, 20);
      return new DOMRect(0, below ? window.innerHeight - 30 : 0, 20, 20);
    });
    render(<Harness below={below} />);
    fireEvent.mouseOver(screen.getByText('anchor'), { clientX: 0 });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(bubble().style.left).toBe('8px');
    expect(Number.parseFloat(bubble().style.top)).toBe(below ? window.innerHeight - 58 : 28);
  },
);

test.each([600, 1200])(
  'long text chooses a bounded two-line width or clamps overflow (%s px)',
  (naturalWidth) => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (!this.classList.contains('floating-tooltip')) return new DOMRect(100, 100, 100, 30);
      const width =
        this.style.whiteSpace === 'nowrap'
          ? naturalWidth
          : Number.parseFloat(this.style.width) || naturalWidth;
      return new DOMRect(0, 0, width, Math.ceil(naturalWidth / width) * 20);
    });
    render(<Harness />);
    bubble().style.padding = '0px';
    bubble().style.border = '0px solid';
    fireEvent.mouseOver(screen.getByText('anchor'));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(bubble().style.width).toBe(naturalWidth === 600 ? '300px' : '400px');
    expect(visible()).toBe(true);
  },
);

test('MutationObserver stays disconnected while idle and connects only while a tooltip is active', () => {
  const observe = vi.spyOn(MutationObserver.prototype, 'observe');
  const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
  try {
    render(<Harness />);
    expect(observe).not.toHaveBeenCalled();

    const anchor = screen.getByRole('button', { name: 'anchor' });
    fireEvent.mouseOver(anchor);
    expect(observe).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(visible()).toBe(true);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(visible()).toBe(false);
    expect(disconnect).toHaveBeenCalled();
  } finally {
    observe.mockRestore();
    disconnect.mockRestore();
  }
});

test('switching to an adjacent tooltip while open updates immediately without re-fading and cools after leaving or dismissing', () => {
  function AdjacentHarness() {
    useTooltip();
    return (
      <div>
        <button data-tooltip="First">first</button>
        <button data-tooltip="Second">second</button>
        <button data-tooltip="Third">third</button>
        <button data-tooltip="">empty</button>
        <button>plain</button>
      </div>
    );
  }
  render(<AdjacentHarness />);
  const first = screen.getByRole('button', { name: 'first' });
  const second = screen.getByRole('button', { name: 'second' });
  const third = screen.getByRole('button', { name: 'third' });
  const empty = screen.getByRole('button', { name: 'empty' });
  const plain = screen.getByRole('button', { name: 'plain' });

  // Cold first appearance waits SHOW_DELAY and fades in (no `.instant`).
  fireEvent.mouseOver(first, { clientX: 110 });
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(true);
  expect(bubble().textContent).toBe('First');
  expect(bubble().classList.contains('instant')).toBe(false);

  // Moving to an adjacent button switches instantaneously (0ms delay, `.instant` set).
  fireEvent.mouseOut(first, { relatedTarget: second });
  fireEvent.mouseOver(second, { clientX: 150 });
  expect(visible()).toBe(true);
  expect(bubble().textContent).toBe('Second');
  expect(bubble().classList.contains('instant')).toBe(true);

  // Crossing a small gap (< 300ms) to a third button stays instant.
  fireEvent.mouseOut(second, { relatedTarget: plain });
  act(() => {
    vi.advanceTimersByTime(100);
  });
  fireEvent.mouseOver(third, { clientX: 180 });
  expect(visible()).toBe(true);
  expect(bubble().textContent).toBe('Third');
  expect(bubble().classList.contains('instant')).toBe(true);

  // Moving onto an empty tooltip anchor while warm hides instead of keeping stale text.
  fireEvent.mouseOver(empty, { clientX: 200 });
  expect(visible()).toBe(false);

  // After cooling down past the grace window, the next hover waits 500ms and fades in again.
  act(() => {
    vi.advanceTimersByTime(400);
  });
  fireEvent.mouseOver(first, { clientX: 110 });
  expect(visible()).toBe(false);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(true);
  expect(bubble().classList.contains('instant')).toBe(false);

  // Explicit Escape dismiss clears the warm window immediately.
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(visible()).toBe(false);
  fireEvent.mouseOver(second, { clientX: 150 });
  expect(visible()).toBe(false);
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(visible()).toBe(true);
  expect(bubble().classList.contains('instant')).toBe(false);
});
