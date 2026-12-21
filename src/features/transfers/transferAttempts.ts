import type { MutableRefObject } from 'react';
import type { CommandResult } from '../../platform/ipcContracts.ts';
import { commandResultError, friendlyTransferError } from '../../shared/errorMessages.ts';
import type { Translate } from '../../shared/translate.ts';
import { transferDisplayName } from './transferPresentation.ts';
import type { TransferInput, TransferStatus } from './transferStore.ts';
import {
  addTransferRow,
  getTransferRow,
  hasTransferCapacity,
  PENDING_TRANSFER_LIMIT,
  updateTransferRow,
} from './transferStore.ts';
import type { TransferTarget } from './useOverwriteApproval.ts';

let transferSequence = 0;

function nextTransferId() {
  let id: string;
  do {
    transferSequence += 1;
    id = `t${transferSequence}`;
  } while (getTransferRow(id) !== undefined);
  return id;
}

/** Single error-banner owner shared by all failed transfer rows. */
export const TRANSFERS_FAILED_OWNER = 'transfers:failed';

interface TransferAttemptsOptions {
  t: Translate;
  /** Pause or stop the user asked for, by row. */
  cancelIntentRef: MutableRefObject<Record<string, TransferStatus>>;
  /** What each failed row contributed to the aggregated error banner. */
  shownErrors: MutableRefObject<Map<string, string>>;
  syncFailedErrors: (options?: { newFailure?: boolean }) => void;
}

/**
 * A queue row's life: created, given an attempt, put back in the queue for
 * another one, and settled by the result of the attempt that is still its own.
 */
export function createTransferAttempts({
  t,
  cancelIntentRef,
  shownErrors,
  syncFailedErrors,
}: TransferAttemptsOptions) {
  const startTransfer = (input: TransferInput) => {
    if (!hasTransferCapacity())
      throw new Error(t('transferQueue.capacity', { limit: PENDING_TRANSFER_LIMIT }));
    const id = nextTransferId();
    addTransferRow({
      id,
      ...input,
      bytes: 0,
      status: 'queued',
      startedAt: Date.now(),
    });
    return id;
  };

  const startAttempt = (input: TransferInput, overwrite?: boolean) => {
    if (!hasTransferCapacity())
      throw new Error(t('transferQueue.capacity', { limit: PENDING_TRANSFER_LIMIT }));
    const id = nextTransferId();
    const attemptId = crypto.randomUUID();
    addTransferRow({
      id,
      attemptId,
      ...input,
      ...(overwrite === undefined ? {} : { overwrite }),
      bytes: 0,
      status: 'queued',
      startedAt: Date.now(),
    });
    return { id, attemptId };
  };

  const beginAttempt = (id: string, overwrite?: boolean) => {
    const attemptId = crypto.randomUUID();
    updateTransferRow(id, (row) => ({
      ...row,
      attemptId,
      ...(overwrite === undefined ? {} : { overwrite }),
    }));
    return attemptId;
  };

  /**
   * Puts an existing row back in the queue for a new attempt: admission
   * against the queue limit, the old cancel intent and error dropped, and a
   * fresh attempt id in the same update, so progress from the attempt before
   * cannot land on this one. `keepBytes` is for a download or a paused
   * upload that carries on where it stopped; anything else starts over.
   */
  const requeueAttempt = (
    id: string,
    { keepBytes, overwrite, total }: { keepBytes: boolean; overwrite?: boolean; total?: number },
  ) => {
    if (!hasTransferCapacity(false))
      throw new Error(t('transferQueue.capacity', { limit: PENDING_TRANSFER_LIMIT }));
    delete cancelIntentRef.current[id];
    const attemptId = crypto.randomUUID();
    updateTransferRow(id, (row) => ({
      ...row,
      attemptId,
      status: 'queued',
      waiting: undefined,
      bytes: keepBytes ? row.bytes : 0,
      ...(overwrite === undefined ? {} : { overwrite }),
      ...(total === undefined ? {} : { total }),
      errorMessage: undefined,
      errorCode: undefined,
    }));
    return attemptId;
  };

  const settleTransferResult = (
    id: string,
    result: CommandResult,
    attemptId: string,
    _target: TransferTarget,
    /** Says more than the error code alone would. */
    notice?: string,
  ) => {
    const current = getTransferRow(id);
    if (current?.attemptId !== attemptId) return false;
    const intent = cancelIntentRef.current[id];
    delete cancelIntentRef.current[id];
    const cancelled = !result.ok && !intent && result.errorCode === 'cancelled';
    const message = result.ok
      ? undefined
      : (notice ??
        (friendlyTransferError(commandResultError(result), transferDisplayName(current)) ||
          undefined));
    const nextStatus = result.ok ? 'done' : intent || (cancelled ? 'stopped' : 'error');
    updateTransferRow(id, (row) =>
      row.attemptId === attemptId
        ? {
            ...row,
            status: nextStatus,
            waiting: undefined,
            errorCode: result.ok ? undefined : result.errorCode,
            // A stopped row keeps the raw message: for `stagingLeft` it is the path.
            errorMessage: intent && !result.ok ? result.error : message,
          }
        : row,
    );
    if (nextStatus === 'error' && message) {
      shownErrors.current.set(id, message);
      syncFailedErrors({ newFailure: true });
    } else if (shownErrors.current.delete(id)) {
      syncFailedErrors();
    }
    return !!(intent || cancelled);
  };

  return { startTransfer, startAttempt, beginAttempt, requeueAttempt, settleTransferResult };
}
