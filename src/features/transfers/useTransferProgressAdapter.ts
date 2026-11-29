import type { MutableRefObject } from 'react';
import { useEffect } from 'react';
import { api } from '../../platform/api/index.ts';
import { friendlyError } from '../../shared/errorMessages.ts';
import type { TransferRow, TransferStatus } from './transferStore.ts';
import { setTransfersStore, transferForAttempt, updateTransferRow } from './transferStore.ts';

/**
 * Statuses a row reaches only once its attempt is over. A terminal payload may
 * still land on one — it carries the final byte count and cannot move a settled
 * row anywhere — but an in-progress one may not: those are flushed on a timer
 * (see the backend's ProgressEmitter), so the last one an operation sends can
 * arrive after the command sending it has already resolved and settled the row.
 * Applying that straggler would put the row back to "in progress" with nothing
 * left running to finish it or answer a cancel, stranding it there and turning
 * Stop into a permanent "cancelling".
 */
const SETTLED_STATUSES: ReadonlySet<TransferStatus> = new Set([
  'done',
  'error',
  'stopped',
  'paused',
]);

export function useTransferProgressAdapter(
  cancelIntentRef: MutableRefObject<Record<string, TransferStatus>>,
): void {
  useEffect(
    () =>
      api.transfer.onProgress((payload) => {
        const matched = transferForAttempt(payload.id);
        if (!matched) return;
        // Waiting for a turn and working are both reports from a transfer
        // still under way; the row follows whichever the backend last said.
        const live = payload.status === 'progress' || payload.status === 'queued';
        updateTransferRow(
          matched.id,
          (existing) => {
            if (live && SETTLED_STATUSES.has(existing.status)) return existing;
            if (existing.status === 'cancelling' && (live || existing.attemptId)) return existing;
            const status =
              existing.attemptId && !live
                ? existing.status
                : payload.status === 'done'
                  ? 'done'
                  : (cancelIntentRef.current[existing.id] ?? payload.status);
            if (!live && !existing.attemptId) delete cancelIntentRef.current[existing.id];
            return {
              ...existing,
              bytes: payload.bytes ?? existing.bytes,
              total: payload.total ?? existing.total,
              landed: payload.landed ?? existing.landed,
              currentFile: payload.file ?? existing.currentFile,
              status,
              errorMessage:
                status === 'error'
                  ? friendlyError(
                      payload.errorCode
                        ? { code: payload.errorCode, message: payload.error }
                        : payload.error,
                    ) || undefined
                  : existing.errorMessage,
              errorCode: status === 'error' ? payload.errorCode : existing.errorCode,
            };
          },
          live,
        );
      }),
    [cancelIntentRef],
  );

  // Native drag-out downloads are started by the OS, not by us, so their
  // queue rows are created from the backend's announcement rather than by
  // runDownload. Progress then flows through the handler above as usual.
  useEffect(
    () =>
      api.transfer.onDragOutStarted((payload) => {
        setTransfersStore((previous) => {
          if (previous[payload.id]) return previous;
          const row: TransferRow = {
            id: payload.id,
            direction: 'down',
            name: payload.name,
            protocol: payload.protocol,
            status: 'progress',
            bytes: 0,
            total: payload.total,
            startedAt: Date.now(),
            connectionId: payload.connectionId,
            remoteFile: payload.remoteFile,
            localTarget: payload.localTarget,
            dragOut: true,
            isDirectory: payload.isDirectory,
          };
          return { ...previous, [payload.id]: row };
        });
      }),
    [],
  );
}
