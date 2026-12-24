import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../platform/api/index.ts';
import { reportAsyncFailure } from '../../shared/asyncFailure.ts';

type ShutdownAction = 'quit' | 'installUpdate';

function failureFromOutcome(result: unknown): { code?: string; message: string } | null {
  if (typeof result !== 'object' || result === null || !('ok' in result)) return null;
  if ((result as { ok?: unknown }).ok !== false) return null;
  const message =
    'error' in result && typeof (result as { error?: unknown }).error === 'string'
      ? (result as { error: string }).error
      : 'Operation failed';
  const code =
    'errorCode' in result && typeof (result as { errorCode?: unknown }).errorCode === 'string'
      ? (result as { errorCode: string }).errorCode
      : undefined;
  return code ? { code, message } : { message };
}

export interface QuitWhenIdleModel {
  /** Quitting or update installation waits for the running transfers to finish. */
  pending: boolean;
  /** The window is asking about running transfers or edits not uploaded. */
  promptOpen: boolean;
  unsyncedEdits: number;
  /** A quit was asked for, from the tray or by closing the window. */
  request: (unsyncedEdits?: number) => void;
  /** Installing a downloaded update was asked for from the tray. */
  requestInstallUpdate: (unsyncedEdits?: number) => void;
  quitNow: () => void;
  quitWhenIdle: () => void;
  /** Closes the question and stays. */
  dismiss: () => void;
  /** Stops waiting to quit. */
  cancel: () => void;
}

/**
 * Quitting (or installing a downloaded update) while transfers are active or
 * paused. The backend hands the decision to the window, which asks: stop
 * transfers now, wait until active transfers finish, or stay.
 *
 * Asking includes paused transfers because paused transfers and the queue are
 * not preserved across exit. Waiting ("Quit when transfers finish") ends as
 * soon as nothing is active any more, stopping any remaining paused transfers
 * as stated in the dialog. A transfer started while waiting is active like any
 * other and is waited for too.
 */
export function useQuitWhenIdle({
  hasActiveTransfers,
  hasPausedTransfers = false,
  pausedTransfersCount,
  quit = (preserveEdits: boolean) => api.app.quit(preserveEdits),
  installUpdate = (preserveEdits: boolean) => api.updater.install(preserveEdits),
}: {
  hasActiveTransfers: boolean;
  hasPausedTransfers?: boolean;
  pausedTransfersCount?: number;
  quit?: (preserveEdits: boolean) => Promise<unknown>;
  installUpdate?: (preserveEdits: boolean) => Promise<unknown>;
}): QuitWhenIdleModel {
  const effectivePausedCount = pausedTransfersCount ?? (hasPausedTransfers ? 1 : 0);
  const [pending, setPending] = useState(false);
  const [promptOpen, setPromptOpen] = useState(false);
  const [unsyncedEdits, setUnsyncedEdits] = useState(0);
  const activeRef = useRef(hasActiveTransfers);
  activeRef.current = hasActiveTransfers;
  const pausedCountRef = useRef(effectivePausedCount);
  pausedCountRef.current = effectivePausedCount;
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const unsyncedEditsRef = useRef(unsyncedEdits);
  unsyncedEditsRef.current = unsyncedEdits;
  const pendingPausedBaselineRef = useRef(0);
  const quitRef = useRef(quit);
  quitRef.current = quit;
  const installUpdateRef = useRef(installUpdate);
  installUpdateRef.current = installUpdate;
  const actionRef = useRef<ShutdownAction>('quit');
  const submittedActionRef = useRef<ShutdownAction | null>(null);
  const quittingRef = useRef(false);

  const runOnce = useCallback((preserveEdits = false) => {
    if (quittingRef.current) return;
    quittingRef.current = true;
    const action = actionRef.current;
    submittedActionRef.current = action;
    actionRef.current = 'quit';
    const promise =
      action === 'installUpdate'
        ? installUpdateRef.current(preserveEdits)
        : quitRef.current(preserveEdits);
    void Promise.resolve(promise).then(
      (result) => {
        const failure = failureFromOutcome(result);
        if (!failure) return;
        quittingRef.current = false;
        submittedActionRef.current = null;
        reportAsyncFailure(failure);
      },
      (error: unknown) => {
        quittingRef.current = false;
        submittedActionRef.current = null;
        reportAsyncFailure(error);
      },
    );
  }, []);

  // Completed transfers can settle their own question, but edits, paused
  // transfers waiting for a decision, or transfers paused while waiting need
  // explicit consent before exiting.
  useEffect(() => {
    if (hasActiveTransfers || (!pending && !promptOpen)) return;
    if (unsyncedEdits > 0) {
      setPending(false);
      setPromptOpen(true);
      return;
    }
    if (promptOpen && effectivePausedCount > 0) return;
    if (pending && effectivePausedCount > pendingPausedBaselineRef.current) {
      setPending(false);
      setPromptOpen(true);
      return;
    }
    setPromptOpen(false);
    setPending(false);
    runOnce();
  }, [effectivePausedCount, hasActiveTransfers, pending, promptOpen, runOnce, unsyncedEdits]);

  const requestAction = useCallback(
    (action: ShutdownAction, edits = 0) => {
      // Ignore repeated clicks of the same shutdown action while it is already
      // in flight; backend bounce-backs (edits > 0) or quit overriding update
      // install still take over.
      if (quittingRef.current && edits === 0 && submittedActionRef.current === action) return;
      const nextEdits = edits > 0 ? edits : pendingRef.current ? unsyncedEditsRef.current : 0;
      quittingRef.current = false;
      submittedActionRef.current = null;
      actionRef.current = action;
      setPending(false);
      setUnsyncedEdits(nextEdits);
      if (activeRef.current || pausedCountRef.current > 0 || nextEdits > 0) setPromptOpen(true);
      else runOnce();
    },
    [runOnce],
  );
  const request = useCallback((edits = 0) => requestAction('quit', edits), [requestAction]);
  const requestInstallUpdate = useCallback(
    (edits = 0) => requestAction('installUpdate', edits),
    [requestAction],
  );
  const quitNow = useCallback(() => {
    setPromptOpen(false);
    runOnce(unsyncedEdits > 0);
  }, [runOnce, unsyncedEdits]);
  const quitWhenIdle = useCallback(() => {
    pendingPausedBaselineRef.current = pausedCountRef.current;
    setPromptOpen(false);
    setPending(true);
  }, []);
  const dismiss = useCallback(() => {
    actionRef.current = 'quit';
    setUnsyncedEdits(0);
    setPromptOpen(false);
  }, []);
  const cancel = useCallback(() => {
    actionRef.current = 'quit';
    setUnsyncedEdits(0);
    setPending(false);
  }, []);

  return {
    pending,
    promptOpen,
    unsyncedEdits,
    request,
    requestInstallUpdate,
    quitNow,
    quitWhenIdle,
    dismiss,
    cancel,
  };
}
