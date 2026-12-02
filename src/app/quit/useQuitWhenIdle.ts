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
 * Quitting (or installing a downloaded update) while transfers run. The backend
 * hands the decision to the window, which asks: stop transfers now, wait until
 * they finish, or stay.
 *
 * Waiting ends when nothing is active any more. Paused and failed transfers
 * are not active, so they never hold the exit up: a pause is a choice the user
 * made, and its progress is already saved. A transfer started while waiting is
 * active like any other and is waited for too.
 */
export function useQuitWhenIdle({
  hasActiveTransfers,
  quit = (preserveEdits: boolean) => api.app.quit(preserveEdits),
  installUpdate = () => api.updater.install(),
}: {
  hasActiveTransfers: boolean;
  quit?: (preserveEdits: boolean) => Promise<unknown>;
  installUpdate?: () => Promise<unknown>;
}): QuitWhenIdleModel {
  const [pending, setPending] = useState(false);
  const [promptOpen, setPromptOpen] = useState(false);
  const [unsyncedEdits, setUnsyncedEdits] = useState(0);
  const activeRef = useRef(hasActiveTransfers);
  activeRef.current = hasActiveTransfers;
  const quitRef = useRef(quit);
  quitRef.current = quit;
  const installUpdateRef = useRef(installUpdate);
  installUpdateRef.current = installUpdate;
  const actionRef = useRef<ShutdownAction>('quit');
  const quittingRef = useRef(false);

  const runOnce = useCallback((preserveEdits = false) => {
    if (quittingRef.current) return;
    quittingRef.current = true;
    const action = actionRef.current;
    actionRef.current = 'quit';
    const promise =
      action === 'installUpdate' ? installUpdateRef.current() : quitRef.current(preserveEdits);
    void Promise.resolve(promise).then(
      (result) => {
        const failure = failureFromOutcome(result);
        if (!failure) return;
        quittingRef.current = false;
        reportAsyncFailure(failure);
      },
      (error: unknown) => {
        quittingRef.current = false;
        reportAsyncFailure(error);
      },
    );
  }, []);

  // Completed transfers can settle their own question, but edits still need
  // explicit consent to keep them for recovery and exit.
  useEffect(() => {
    if (hasActiveTransfers || (!pending && !promptOpen)) return;
    if (unsyncedEdits > 0) {
      setPending(false);
      setPromptOpen(true);
      return;
    }
    setPromptOpen(false);
    setPending(false);
    runOnce();
  }, [hasActiveTransfers, pending, promptOpen, runOnce, unsyncedEdits]);

  const requestAction = useCallback(
    (action: ShutdownAction, edits = 0) => {
      quittingRef.current = false;
      actionRef.current = action;
      setPending(false);
      setUnsyncedEdits(edits);
      if (activeRef.current || edits > 0) setPromptOpen(true);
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
    setPromptOpen(false);
    setPending(true);
  }, []);
  const dismiss = useCallback(() => {
    actionRef.current = 'quit';
    setPromptOpen(false);
  }, []);
  const cancel = useCallback(() => {
    actionRef.current = 'quit';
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
