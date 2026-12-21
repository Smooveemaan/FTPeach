import { act, renderHook } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import {
  localDayKey,
  normalizeSupportPromptDays,
  recordTransferDay,
  SUPPORT_PROMPT_DAYS_REQUIRED,
  useSupportPrompt,
} from '../../../src/app/useSupportPrompt.ts';
import type { AppSettings } from '../../../src/platform/api/settings.ts';
import { SUPPORT_URL } from '../../../src/shared/links.ts';

const SIX_DAYS = [
  '2026-10-01',
  '2026-10-02',
  '2026-10-03',
  '2026-10-04',
  '2026-10-05',
  '2026-10-06',
];
const SEVEN_DAYS = [...SIX_DAYS, '2026-10-07'];

describe('support prompt day helpers', () => {
  test('localDayKey formats local calendar date regardless of timezone offset', () => {
    expect(localDayKey(new Date(2026, 0, 5, 23, 59, 59))).toBe('2026-01-05');
    expect(localDayKey(new Date(2026, 11, 31, 0, 0, 1))).toBe('2026-12-31');
  });

  test('normalizeSupportPromptDays deduplicates, drops invalid entries, and caps at 7 days', () => {
    expect(normalizeSupportPromptDays(null)).toEqual([]);
    expect(
      normalizeSupportPromptDays([
        '2026-10-01',
        '2026-10-01',
        'bad-date',
        42,
        ...SEVEN_DAYS,
        '2026-10-08',
      ]),
    ).toEqual(SEVEN_DAYS);
  });

  test('recordTransferDay returns same reference when day already recorded or threshold reached', () => {
    expect(recordTransferDay(SIX_DAYS, '2026-10-06')).toBe(SIX_DAYS);
    expect(recordTransferDay(SIX_DAYS, '2026-10-07')).toEqual(SEVEN_DAYS);
    expect(recordTransferDay(SEVEN_DAYS, '2026-10-08')).toBe(SEVEN_DAYS);
  });
});

describe('useSupportPrompt lifecycle', () => {
  test('waits for 7 distinct local transfer days, hides during transfers and higher-priority states, and persists days once per day', () => {
    const persist = vi.fn();
    const openExternal = vi.fn().mockResolvedValue({ ok: true });
    let currentTime = new Date(2026, 9, 6, 23, 55, 0);

    type Props = {
      initialSettings: AppSettings | null;
      succeededTransfersCount: number;
      queueBusy: boolean;
      suppressed: boolean;
    };

    const { result, rerender } = renderHook(
      (props: Props) =>
        useSupportPrompt({
          ...props,
          now: () => currentTime,
          openExternal,
          persist,
        }),
      {
        initialProps: {
          initialSettings: null,
          succeededTransfersCount: 0,
          queueBusy: false,
          suppressed: false,
        } as Props,
      },
    );

    // Never shows before settings load.
    expect(result.current).toBeUndefined();

    // Hydrate with 5 prior days.
    const initial: AppSettings = {
      supportPromptDays: SIX_DAYS.slice(0, 5),
      supportPromptDismissed: false,
    };
    rerender({
      initialSettings: initial,
      succeededTransfersCount: 0,
      queueBusy: false,
      suppressed: false,
    });
    expect(result.current).toBeUndefined();

    // Day 6 transfer succeeds: persists once, still below 7 days.
    rerender({
      initialSettings: initial,
      succeededTransfersCount: 1,
      queueBusy: false,
      suppressed: false,
    });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenLastCalledWith({ supportPromptDays: SIX_DAYS });
    expect(result.current).toBeUndefined();

    // Second transfer on the same day does not rewrite settings.
    rerender({
      initialSettings: initial,
      succeededTransfersCount: 2,
      queueBusy: false,
      suppressed: false,
    });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(result.current).toBeUndefined();

    // Clock crosses midnight into Day 7 while a batch is still running: records Day 7, waits for idle queue.
    currentTime = new Date(2026, 9, 7, 0, 5, 0);
    rerender({
      initialSettings: initial,
      succeededTransfersCount: 3,
      queueBusy: true,
      suppressed: false,
    });
    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith({ supportPromptDays: SEVEN_DAYS });
    expect(SEVEN_DAYS).toHaveLength(SUPPORT_PROMPT_DAYS_REQUIRED);
    expect(result.current).toBeUndefined();

    // Higher-priority item (update/quit/error) holds the prompt back even once idle.
    rerender({
      initialSettings: initial,
      succeededTransfersCount: 3,
      queueBusy: false,
      suppressed: true,
    });
    expect(result.current).toBeUndefined();

    // Queue idle and nothing higher priority -> prompt appears.
    rerender({
      initialSettings: initial,
      succeededTransfersCount: 3,
      queueBusy: false,
      suppressed: false,
    });
    expect(result.current).toBeDefined();

    // Starting another transfer hides it again without dismissing it.
    rerender({
      initialSettings: initial,
      succeededTransfersCount: 3,
      queueBusy: true,
      suppressed: false,
    });
    expect(result.current).toBeUndefined();

    // Queue idle again -> prompt returns.
    rerender({
      initialSettings: initial,
      succeededTransfersCount: 3,
      queueBusy: false,
      suppressed: false,
    });
    expect(result.current).toBeDefined();
    expect(persist).toHaveBeenCalledTimes(2);
  });

  test('never shows at startup even with 7 days saved; returns on next launch after a transfer if closed without dismissing', () => {
    const persist = vi.fn();
    const initial: AppSettings = {
      supportPromptDays: SEVEN_DAYS,
      supportPromptDismissed: false,
    };
    const { result, rerender } = renderHook(
      ({ succeeded }: { succeeded: number }) =>
        useSupportPrompt({
          initialSettings: initial,
          succeededTransfersCount: succeeded,
          queueBusy: false,
          suppressed: false,
          now: () => new Date(2026, 9, 8, 10, 0, 0),
          persist,
        }),
      { initialProps: { succeeded: 0 } },
    );

    // At startup with 0 session successes: stays hidden.
    expect(result.current).toBeUndefined();

    // After one transfer finishes successfully in the new session: appears without adding an 8th day.
    rerender({ succeeded: 1 });
    expect(result.current).toBeDefined();
    expect(persist).not.toHaveBeenCalled();

    // Dismissing with the close button marks it permanently dismissed.
    act(() => result.current!.onDismiss());
    expect(result.current).toBeUndefined();
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenLastCalledWith({ supportPromptDismissed: true });

    // Further transfers never bring it back.
    rerender({ succeeded: 2 });
    expect(result.current).toBeUndefined();
    expect(persist).toHaveBeenCalledTimes(1);
  });

  test('opening Ways to help dismisses the prompt permanently and opens the support page', () => {
    const persist = vi.fn();
    const openExternal = vi.fn().mockResolvedValue({ ok: true });
    const initial: AppSettings = {
      supportPromptDays: SEVEN_DAYS,
      supportPromptDismissed: false,
    };
    const { result } = renderHook(() =>
      useSupportPrompt({
        initialSettings: initial,
        succeededTransfersCount: 1,
        queueBusy: false,
        suppressed: false,
        openExternal,
        persist,
      }),
    );

    expect(result.current).toBeDefined();
    act(() => result.current!.onOpen());
    expect(result.current).toBeUndefined();
    expect(openExternal).toHaveBeenCalledWith(SUPPORT_URL);
    expect(persist).toHaveBeenCalledWith({ supportPromptDismissed: true });
  });

  test('already dismissed settings never show the prompt or write days again', () => {
    const persist = vi.fn();
    const { result, rerender } = renderHook(
      ({ succeeded }: { succeeded: number }) =>
        useSupportPrompt({
          initialSettings: {
            supportPromptDays: SIX_DAYS,
            supportPromptDismissed: true,
          },
          succeededTransfersCount: succeeded,
          queueBusy: false,
          suppressed: false,
          now: () => new Date(2026, 9, 9, 12, 0, 0),
          persist,
        }),
      { initialProps: { succeeded: 0 } },
    );

    rerender({ succeeded: 1 });
    expect(result.current).toBeUndefined();
    expect(persist).not.toHaveBeenCalled();
  });

  test('defers recording a transfer that finishes before settings hydrate and still shows once hydrated', () => {
    const persist = vi.fn();
    const { result, rerender } = renderHook(
      ({ initialSettings }: { initialSettings: AppSettings | null }) =>
        useSupportPrompt({
          initialSettings,
          succeededTransfersCount: 1,
          queueBusy: false,
          suppressed: false,
          now: () => new Date(2026, 9, 7, 9, 0, 0),
          persist,
        }),
      { initialProps: { initialSettings: null as AppSettings | null } },
    );

    expect(result.current).toBeUndefined();
    expect(persist).not.toHaveBeenCalled();

    rerender({
      initialSettings: {
        supportPromptDays: SIX_DAYS,
        supportPromptDismissed: false,
      },
    });
    expect(persist).toHaveBeenCalledWith({ supportPromptDays: SEVEN_DAYS });
    expect(result.current).toBeDefined();
  });
});
