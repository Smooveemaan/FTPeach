import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../platform/api/index.ts';
import type { LogEntry } from '../../shared/logEntry.ts';
import type { Unsubscribe } from '../../platform/ipcContracts.ts';
import { hasLogGap, mergeLogBatch } from './logBuffer.ts';

export type { LogEntry } from '../../shared/logEntry.ts';

interface LogApi {
  recent: () => Promise<LogEntry[]>;
  onMessage: (callback: (batch: LogEntry[]) => void) => Unsubscribe;
}

export interface LogLinesModel {
  lines: readonly LogEntry[];
  clear: () => void;
}

const logActivityListeners = new Set<() => void>();

/** Notifies subscribers when new live log lines arrive (never on initial history load or clear). */
export function subscribeLogActivity(listener: () => void): () => void {
  logActivityListeners.add(listener);
  return () => {
    logActivityListeners.delete(listener);
  };
}

function notifyLogActivity(): void {
  logActivityListeners.forEach((listener) => listener());
}

/**
 * The protocol log for the panel. The backend records whether or not anyone
 * is looking, so this only reads: while `enabled`, it takes the history the
 * backend holds and then follows the live batches. Closed, it holds nothing.
 */
export function useLogLines(enabled: boolean, logApi: LogApi = api.log): LogLinesModel {
  const [lines, setLines] = useState<readonly LogEntry[]>([]);
  // The newest record the panel has taken in, and the newest one the user
  // cleared. Both outlive a closed panel, so a cleared log stays cleared.
  const lastSeqRef = useRef(0);
  const clearedThroughRef = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    // Live batches that arrive while the history is loading wait here.
    let pending: readonly LogEntry[] | null = [];

    const apply = (batch: LogEntry[]) => {
      const afterSeq = lastSeqRef.current;
      const nextSeq = Math.max(afterSeq, batch.at(-1)?.seq ?? afterSeq);
      lastSeqRef.current = nextSeq;
      setLines((previous) => mergeLogBatch(previous, batch, afterSeq));
      if (nextSeq > afterSeq) notifyLogActivity();
    };

    const flushPending = () => {
      const queued = pending ?? [];
      pending = null;
      // Read once: if the history could not close the gap, take what came.
      apply([...queued]);
    };

    const load = (notifyOnAdvance: boolean) => {
      void logApi
        .recent()
        .then((history) => {
          if (disposed) return;
          const prevSeq = lastSeqRef.current;
          const clearedThrough = clearedThroughRef.current;
          const nextSeq = Math.max(history.at(-1)?.seq ?? 0, clearedThrough);
          lastSeqRef.current = nextSeq;
          setLines(mergeLogBatch([], history, clearedThrough));
          if (notifyOnAdvance && nextSeq > prevSeq) notifyLogActivity();
          flushPending();
        })
        .catch(() => {
          if (disposed) return;
          flushPending();
        });
    };

    const unsubscribe = logApi.onMessage((batch) => {
      if (batch.length === 0) return;
      if (pending) {
        pending = mergeLogBatch(pending, batch, pending.at(-1)?.seq ?? 0);
      } else if (hasLogGap(lastSeqRef.current, batch)) {
        pending = mergeLogBatch([], batch, 0);
        load(true);
      } else {
        apply(batch);
      }
    });
    // History read before the listener is in place could miss a batch sent
    // in between; read after, every later record reaches the listener. A
    // listener that could not be set up has been reported; the history
    // still shows what there is.
    void unsubscribe.ready.then(() => load(false));

    return () => {
      disposed = true;
      unsubscribe();
      setLines([]);
    };
  }, [enabled, logApi]);

  const clear = useCallback(() => {
    clearedThroughRef.current = lastSeqRef.current;
    setLines([]);
  }, []);

  return { lines, clear };
}
