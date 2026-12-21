import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../platform/api/index.ts';
import type { AppSettings } from '../platform/api/settings.ts';
import { persistSetting } from '../platform/persistSetting.ts';
import { reportRejection } from '../shared/asyncFailure.ts';
import { SUPPORT_URL } from '../shared/links.ts';

export const SUPPORT_PROMPT_DAYS_REQUIRED = 7;

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Local calendar day (`YYYY-MM-DD`), never UTC. */
export function localDayKey(date: Date = new Date()): string {
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function normalizeSupportPromptDays(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const unique: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !ISO_DAY_RE.test(entry)) continue;
    if (!unique.includes(entry)) {
      unique.push(entry);
      if (unique.length >= SUPPORT_PROMPT_DAYS_REQUIRED) break;
    }
  }
  return unique;
}

export function recordTransferDay(days: readonly string[], today: string): string[] {
  if (days.length >= SUPPORT_PROMPT_DAYS_REQUIRED || days.includes(today)) {
    return days as string[];
  }
  return [...days, today];
}

export interface SupportPromptActions {
  onOpen: () => void;
  onDismiss: () => void;
}

interface UseSupportPromptOptions {
  initialSettings: AppSettings | null;
  succeededTransfersCount: number;
  queueBusy: boolean;
  suppressed: boolean;
  now?: () => Date;
  openExternal?: (url: string) => Promise<unknown>;
  persist?: (patch: Record<string, unknown>) => void;
}

/**
 * Tracks distinct local calendar days with at least one successful transfer and
 * offers a single quiet status-bar support prompt once the threshold is reached.
 * Never shows at startup, while transfers run, or while higher-priority status
 * items are present; counts as shown only after the user opens the link or
 * clicks dismiss.
 */
export function useSupportPrompt({
  initialSettings,
  succeededTransfersCount,
  queueBusy,
  suppressed,
  now = () => new Date(),
  openExternal = (url) => api.app.openExternal(url),
  persist = persistSetting,
}: UseSupportPromptOptions): SupportPromptActions | undefined {
  const [hydrated, setHydrated] = useState(false);
  const [daysCount, setDaysCount] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [sessionSucceeded, setSessionSucceeded] = useState(false);

  const hydratedRef = useRef(false);
  const daysRef = useRef<string[]>([]);
  const dismissedRef = useRef(false);
  const lastRecordedSuccessRef = useRef(0);
  const nowRef = useRef(now);
  const openExternalRef = useRef(openExternal);
  const persistRef = useRef(persist);
  nowRef.current = now;
  openExternalRef.current = openExternal;
  persistRef.current = persist;

  useEffect(() => {
    if (!initialSettings || hydratedRef.current) return;
    hydratedRef.current = true;
    const savedDays = normalizeSupportPromptDays(initialSettings.supportPromptDays);
    const savedDismissed = Boolean(initialSettings.supportPromptDismissed);
    daysRef.current = savedDays;
    dismissedRef.current = savedDismissed;
    setDaysCount(savedDays.length);
    setDismissed(savedDismissed);
    setHydrated(true);
  }, [initialSettings]);

  useEffect(() => {
    if (!hydrated) return;
    if (succeededTransfersCount <= lastRecordedSuccessRef.current) return;
    lastRecordedSuccessRef.current = succeededTransfersCount;
    if (dismissedRef.current) return;
    setSessionSucceeded(true);
    const nextDays = recordTransferDay(daysRef.current, localDayKey(nowRef.current()));
    if (nextDays !== daysRef.current) {
      daysRef.current = nextDays;
      setDaysCount(nextDays.length);
      persistRef.current({ supportPromptDays: nextDays });
    }
  }, [hydrated, succeededTransfersCount]);

  const dismiss = useCallback(() => {
    if (dismissedRef.current) return;
    dismissedRef.current = true;
    setDismissed(true);
    persistRef.current({ supportPromptDismissed: true });
  }, []);

  const open = useCallback(() => {
    dismiss();
    reportRejection(openExternalRef.current(SUPPORT_URL));
  }, [dismiss]);

  const visible =
    hydrated &&
    !dismissed &&
    sessionSucceeded &&
    daysCount >= SUPPORT_PROMPT_DAYS_REQUIRED &&
    !queueBusy &&
    !suppressed;

  return useMemo(
    () => (visible ? { onOpen: open, onDismiss: dismiss } : undefined),
    [visible, open, dismiss],
  );
}
