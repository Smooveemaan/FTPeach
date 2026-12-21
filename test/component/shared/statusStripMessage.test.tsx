import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { useState } from 'react';

import StatusStripMessage from '../../../src/components/StatusStripMessage.tsx';
import type { ErrorStackItem } from '../../../src/shared/errorStack.ts';
import { dismissErrorItem, pushErrorItem } from '../../../src/shared/errorStack.ts';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function StackedHarness({ initial }: { initial: readonly string[] }) {
  const [items, setItems] = useState<ErrorStackItem[]>(() =>
    initial.reduce<ErrorStackItem[]>((acc, text) => pushErrorItem(acc, text), []),
  );
  return (
    <div>
      <button type="button" onClick={() => setItems((prev) => pushErrorItem(prev, 'Third error'))}>
        Push third
      </button>
      {items.length > 0 && (
        <StatusStripMessage
          items={items}
          onDismissItem={(id) => setItems((prev) => dismissErrorItem(prev, id))}
        />
      )}
    </div>
  );
}

describe('StatusStripMessage', () => {
  beforeEach(() => document.body.replaceChildren());

  test('renders a single message without pager or resizer', () => {
    const onDismiss = vi.fn();
    const { container } = render(<StatusStripMessage message="Disk full" onDismiss={onDismiss} />);

    expect(screen.getByRole('alert').textContent).toContain('Disk full');
    expect(screen.queryByRole('button', { name: 'common.previous' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'common.next' })).toBeNull();
    expect(container.querySelector('.status-strip-resizer')).toBeNull();
  });

  test('renders item action buttons and invokes their handlers', async () => {
    const user = userEvent.setup({ delay: null });
    const onShow = vi.fn();
    const onRetry = vi.fn();
    const { container } = render(
      <StatusStripMessage
        items={[
          {
            id: 1,
            text: '3 files were not transferred.',
            actions: [
              { id: 'show-failed-transfers', label: 'Show in Transfers', onClick: onShow },
              { id: 'retry-all-failed', label: 'Retry All', icon: 'retry', onClick: onRetry },
            ],
          },
        ]}
        onDismissItem={vi.fn()}
      />,
    );

    const showBtn = container.querySelector<HTMLButtonElement>(
      '[data-action="show-failed-transfers"]',
    );
    const retryBtn = container.querySelector<HTMLButtonElement>('[data-action="retry-all-failed"]');
    expect(showBtn?.textContent).toBe('Show in Transfers');
    expect(retryBtn?.textContent).toBe('Retry All');
    await user.click(showBtn!);
    await user.click(retryBtn!);
    expect(onShow).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  test('stacks overlapping errors with circular pager navigation and dismisses one at a time', async () => {
    const user = userEvent.setup({ delay: null });
    render(<StackedHarness initial={['First error', 'Second error']} />);

    const alert = screen.getByRole('alert');
    const textSpan = alert.querySelector('.status-strip-error-text');
    expect(textSpan).not.toBeNull();
    expect(alert.textContent).toContain('Second error');
    expect(alert.textContent).toContain('1/2');

    const prevBtn = screen.getByRole('button', { name: 'common.previous' }) as HTMLButtonElement;
    const nextBtn = screen.getByRole('button', { name: 'common.next' }) as HTMLButtonElement;
    // Pager wraps circularly in both directions, so neither button is ever disabled.
    expect(prevBtn.disabled).toBe(false);
    expect(nextBtn.disabled).toBe(false);

    await user.click(prevBtn);
    expect(alert.textContent).toContain('First error');
    expect(alert.textContent).toContain('2/2');
    // Text updates in place without unmounting so paging never flickers through blank opacity.
    expect(alert.querySelector('.status-strip-error-text')).toBe(textSpan);
    expect(prevBtn.disabled).toBe(false);
    expect(nextBtn.disabled).toBe(false);

    await user.click(nextBtn);
    expect(alert.textContent).toContain('Second error');
    expect(alert.textContent).toContain('1/2');

    // A new error jumps back to 1/3 with the newest message visible.
    await user.click(screen.getByRole('button', { name: 'Push third' }));
    expect(alert.textContent).toContain('Third error');
    expect(alert.textContent).toContain('1/3');
    expect(alert.querySelector('.status-strip-error-text')).toBe(textSpan);

    // Closing 1/3 removes only the current error and reveals the previous one.
    await user.click(screen.getByRole('button', { name: 'common.close' }));
    expect(alert.textContent).toContain('Second error');
    expect(alert.textContent).toContain('1/2');

    // Closing down to the last error hides the pager, then closes the strip completely.
    await user.click(screen.getByRole('button', { name: 'common.close' }));
    expect(alert.textContent).toContain('First error');
    expect(screen.queryByRole('button', { name: 'common.next' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'common.close' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('deduplicates consecutive identical errors, stamps timestamps, and lifts repeated older errors to top', () => {
    let stack = pushErrorItem([], 'Alpha', undefined, 1000);
    const alphaId = stack[0]!.id;
    expect(stack[0]!.timestamp).toBe(1000);
    expect(pushErrorItem(stack, 'Alpha', undefined, 2000)).toBe(stack);

    stack = pushErrorItem(stack, 'Beta', undefined, 3000);
    expect(stack.map((item) => item.text)).toEqual(['Beta', 'Alpha']);
    expect(stack[0]!.timestamp).toBe(3000);

    stack = pushErrorItem(stack, 'Alpha', undefined, 4000);
    expect(stack.map((item) => item.text)).toEqual(['Alpha', 'Beta']);
    expect(stack[0]!.id).not.toBe(alphaId);
    expect(stack[0]!.timestamp).toBe(4000);
  });

  test('displays formatted error time beside text and includes it when copied', async () => {
    const user = userEvent.setup({ delay: null });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    try {
      const { container } = render(
        <StatusStripMessage
          items={[
            { id: 2, text: 'Second failure', timestamp: 2000 },
            { id: 1, text: 'First failure', timestamp: 1000 },
          ]}
          formatTime={(ts) => (ts === 2000 ? '01:13:10' : '01:12:05')}
          onDismissItem={vi.fn()}
        />,
      );
      expect(container.querySelector('.status-strip-error-time')?.textContent).toBe('01:13:10');
      expect(screen.getByRole('alert').textContent).toContain('01:13:10 Second failure');

      await user.click(screen.getByRole('button', { name: 'common.copy' }));
      expect(writeText).toHaveBeenCalledWith('01:13:10 Second failure');

      await user.click(screen.getByRole('button', { name: 'common.next' }));
      expect(container.querySelector('.status-strip-error-time')?.textContent).toBe('01:12:05');
      await user.click(screen.getByRole('button', { name: 'common.copy' }));
      expect(writeText).toHaveBeenLastCalledWith('01:12:05 First failure');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('remembers expanded height per error item across paging without leaking to other long errors', async () => {
    const user = userEvent.setup({ delay: null });
    const scrollHeightDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollHeight',
    );
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        if (!this.classList?.contains('status-strip-error-scroll')) return 0;
        if (this.textContent?.includes('Long A')) return 180;
        if (this.textContent?.includes('Long B')) return 220;
        return 16;
      },
    });
    try {
      const { container } = render(
        <StackedHarness
          initial={[
            'Short error',
            'Long B\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7',
            'Long A\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6',
          ]}
        />,
      );
      const alert = screen.getByRole('alert');
      const getResizer = () =>
        container.querySelector('.status-strip-resizer') as HTMLElement | null;
      const scrollEl = container.querySelector('.status-strip-error-scroll') as HTMLElement;
      expect(getResizer()).not.toBeNull();
      expect(scrollEl.style.maxHeight).toBe('');
      expect(alert.getAttribute('data-expanded')).toBeNull();

      // Expand Long A (item 1/3).
      fireEvent.doubleClick(getResizer()!);
      const longAHeight = scrollEl.style.maxHeight;
      const longAOverlap = alert.style.getPropertyValue('--strip-overlap');
      expect(longAHeight).not.toBe('');
      expect(alert.getAttribute('data-expanded')).toBe('true');
      expect(longAOverlap).toMatch(/^-\d+px$/);

      // Paging to another long error (Long B, 2/3) keeps Long B at default 4 lines.
      await user.click(screen.getByRole('button', { name: 'common.next' }));
      expect(alert.textContent).toContain('Long B');
      expect(scrollEl.style.maxHeight).toBe('');
      expect(alert.getAttribute('data-expanded')).toBeNull();

      // Paging to the short error (3/3) stays grounded without overlap.
      await user.click(screen.getByRole('button', { name: 'common.next' }));
      expect(alert.textContent).toContain('Short error');
      expect(scrollEl.style.maxHeight).toBe('');
      expect(alert.getAttribute('data-expanded')).toBeNull();
      expect(alert.style.getPropertyValue('--strip-overlap')).toBe('');

      // Wrapping back to Long A (1/3) restores its exact remembered height and overlap.
      await user.click(screen.getByRole('button', { name: 'common.next' }));
      expect(alert.textContent).toContain('Long A');
      expect(scrollEl.style.maxHeight).toBe(longAHeight);
      expect(alert.getAttribute('data-expanded')).toBe('true');
      expect(alert.style.getPropertyValue('--strip-overlap')).toBe(longAOverlap);

      // Collapsing Long A forgets its expansion.
      fireEvent.doubleClick(getResizer()!);
      expect(scrollEl.style.maxHeight).toBe('');
      expect(alert.getAttribute('data-expanded')).toBeNull();
      expect(alert.style.getPropertyValue('--strip-overlap')).toBe('');
    } finally {
      if (scrollHeightDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scrollHeightDescriptor);
      } else {
        delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
      }
    }
  });
});
