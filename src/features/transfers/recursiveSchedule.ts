import { getTransferRow, subscribeTransferRow } from './transferStore.ts';

export type RefreshCallback = () => unknown;

// Keep manifests bounded while every selected folder already has a queue row.
const MAX_RECURSIVE_SLOTS = 2;
let activeRecursive = 0;
const recursiveWaiters: Array<() => void> = [];

function releaseRecursiveSlot(): void {
  activeRecursive = Math.max(0, activeRecursive - 1);
  const next = recursiveWaiters.shift();
  if (next) next();
}

export function scheduleRecursive<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error('Recursive transfer cancelled before dispatch'));
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let acquired = false;
    let waiter: (() => void) | undefined;

    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      outcome();
    };

    const onAbort = () => {
      if (waiter) {
        const index = recursiveWaiters.indexOf(waiter);
        if (index !== -1) recursiveWaiters.splice(index, 1);
        waiter = undefined;
      }
      finish(() => reject(new Error('Recursive transfer cancelled before dispatch')));
    };

    const toError = (error: unknown): Error =>
      error instanceof Error ? error : new Error(String(error));

    const start = () => {
      waiter = undefined;
      if (settled || signal.aborted) {
        onAbort();
        const next = recursiveWaiters.shift();
        if (next) next();
        return;
      }
      acquired = true;
      activeRecursive++;
      let task: Promise<T>;
      try {
        task = Promise.resolve(run());
      } catch (error) {
        releaseRecursiveSlot();
        finish(() => reject(toError(error)));
        return;
      }
      task.then(
        (value) => {
          if (acquired) {
            acquired = false;
            releaseRecursiveSlot();
          }
          finish(() => resolve(value));
        },
        (error) => {
          if (acquired) {
            acquired = false;
            releaseRecursiveSlot();
          }
          finish(() => reject(toError(error)));
        },
      );
    };

    signal.addEventListener('abort', onAbort, { once: true });
    if (activeRecursive < MAX_RECURSIVE_SLOTS) {
      start();
    } else {
      waiter = start;
      recursiveWaiters.push(waiter);
    }
  });
}

/**
 * Lists a folder walk's parent target once when the root target folder first
 * appears (`landed > 0`), without polling the parent pane every second while
 * files are written inside nested subdirectories. Awaits an in-flight refresh
 * so calls never overlap. Returns what stops following.
 */
export function followLanded(id: string, attemptId: string, refresh: RefreshCallback | undefined) {
  if (!refresh) return () => {};
  const initial = getTransferRow(id)?.landed ?? 0;
  let stopped = false;
  let refreshed = false;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const trigger = () => {
    timer = undefined;
    if (stopped || refreshed || inFlight) return;
    refreshed = true;
    inFlight = true;
    unsubscribe();
    Promise.resolve()
      .then(() => refresh())
      .catch(() => {})
      .finally(() => {
        inFlight = false;
      });
  };

  const unsubscribe = subscribeTransferRow(id, () => {
    if (stopped || refreshed || inFlight) return;
    const row = getTransferRow(id);
    if (row?.attemptId !== attemptId || row.landed === undefined || row.landed <= initial) return;
    if (row.landed > 0) {
      timer ??= setTimeout(trigger, 0);
    }
  });

  return () => {
    stopped = true;
    unsubscribe();
    clearTimeout(timer);
    timer = undefined;
  };
}
