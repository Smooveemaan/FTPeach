import {
  checkedResponse,
  commandFailure,
  isCommandRecord,
  isDragOutBatch,
  isDragOutTransferStarted,
  isTransferProgress,
  voidOutcome,
} from '../ipcContracts.ts';
import type { EventRegistrar, InvokeFn } from '../ipcContracts.ts';

export type RecursiveEndpoint =
  { kind: 'local'; path: string } | { kind: 'remote'; path: string; connectionId: string };
export type RecursiveConflictPolicy =
  'overwrite' | 'skip' | 'overwriteIfNewer' | 'overwriteIfNewerOrDifferentSize';

export interface RecursiveIntent {
  id: string;
  source: RecursiveEndpoint;
  target: RecursiveEndpoint;
  moving: boolean;
  overwrite: boolean;
  skipExisting?: boolean;
  conflictPolicy?: RecursiveConflictPolicy | undefined;
  /** The paused attempt whose journal this walk carries on from. */
  resumeFrom?: string;
}
export interface RecursiveReport {
  ok: boolean;
  outcome: 'complete' | 'partial' | 'failed';
  scanned: number;
  completed: number;
  skipped?: number;
  /** Folders made and files delivered on the target, earlier attempts included. */
  landed?: number;
  errors: { message: string; code?: string }[];
  /** The walk was paused and kept its journal for the next attempt. */
  paused?: boolean;
  /** A move copied everything, but removing its originals stopped at this one. */
  sourceNotRemoved?: string;
}
function isRecursiveReport(value: unknown): value is RecursiveReport {
  return (
    isCommandRecord(value) &&
    (value.sourceNotRemoved === undefined || typeof value.sourceNotRemoved === 'string') &&
    typeof value.ok === 'boolean' &&
    ['complete', 'partial', 'failed'].includes(String(value.outcome)) &&
    typeof value.scanned === 'number' &&
    typeof value.completed === 'number' &&
    Array.isArray(value.errors) &&
    value.errors.every(
      (error) =>
        isCommandRecord(error) &&
        typeof error.message === 'string' &&
        (error.code === undefined || typeof error.code === 'string'),
    )
  );
}

export function createTransferApi(invoke: InvokeFn, onEvent: EventRegistrar) {
  return {
    recursive: async (intent: RecursiveIntent): Promise<RecursiveReport> => {
      let authorizationToken: string | undefined;
      if (intent.moving && intent.source.kind === 'local') {
        const locale = typeof document !== 'undefined' ? document.documentElement.lang : '';
        const grant = await invoke('plugin:sensitive|authorize_sensitive', {
          operation: 'fs_delete',
          target: intent.source.path,
          locale,
        });
        if (!isCommandRecord(grant) || typeof grant.token !== 'string') {
          const failure = commandFailure('authorize_sensitive', grant);
          return {
            ok: false,
            outcome: 'failed',
            scanned: 0,
            completed: 0,
            errors: [
              {
                message: failure.error || 'Authorization failed',
                ...(failure.errorCode ? { code: failure.errorCode } : {}),
              },
            ],
          };
        }
        authorizationToken = grant.token;
      }
      return checkedResponse(
        'transfer_recursive',
        invoke('transfer_recursive', { intent, authorizationToken }),
        isRecursiveReport,
        (raw) => {
          const failure = commandFailure('transfer_recursive', raw);
          return {
            ok: false,
            outcome: 'failed',
            scanned: 0,
            completed: 0,
            errors: [
              {
                message: failure.error || 'Recursive operation failed',
                ...(failure.errorCode ? { code: failure.errorCode } : {}),
              },
            ],
          };
        },
      );
    },
    /** A pause keeps what the walk has written for a resume; a stop takes it back. */
    cancelRecursive: (id: string, intent: 'pause' | 'stop' = 'stop') =>
      invoke('transfer_cancel_recursive', { id, intent }),
    /** Takes back what a paused walk wrote, once a stop rules out resuming it. */
    discardRecursive: async (id: string): Promise<unknown> => {
      const raw = await invoke('transfer_discard_recursive', { id });
      // The transport normalizes rejected Tauri commands into ok:false.
      // Re-throw here so both Stop paths reach the application's error banner.
      if (raw == null || (isCommandRecord(raw) && raw.ok === true)) return raw;
      const failure = commandFailure('transfer_discard_recursive', raw);
      throw Object.assign(new Error(failure.error), {
        code: failure.errorCode,
        details:
          isCommandRecord(raw) && typeof raw.diagnosticDetails === 'string'
            ? raw.diagnosticDetails
            : failure.diagnosticDetails,
      });
    },
    validateRemoteCopy: (
      sourcePath: string,
      targetPath: string,
      sourceConnectionId: string,
      targetConnectionId: string,
      moving: boolean,
    ) =>
      voidOutcome(invoke, 'transfer_validate_remote_copy', {
        sourcePath,
        targetPath,
        sourceConnectionId,
        targetConnectionId,
        moving,
      }),
    /** Verified partial bytes owned by FTPeach for this exact source and destination, else null. */
    checkResumable: (
      direction: 'download' | 'upload',
      connectionId: string,
      localPath: string,
      remotePath: string,
      expectedSize?: number,
    ): Promise<number | null> =>
      invoke('transfer_check_resumable', {
        direction,
        connectionId,
        localPath,
        remotePath,
        ...(expectedSize === undefined ? {} : { expectedSize }),
      })
        .then((value) =>
          typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null,
        )
        .catch(() => null),
    upload: (
      connectionId: string,
      transferId: string,
      localPath: string,
      remotePath: string,
      resume: boolean,
      overwrite = false,
    ) =>
      voidOutcome(invoke, 'transfer_upload', {
        connectionId,
        transferId,
        localPath,
        remotePath,
        resume,
        overwrite,
      }),
    download: (
      connectionId: string,
      transferId: string,
      remotePath: string,
      localPath: string,
      resume: boolean,
      overwrite = false,
    ) =>
      voidOutcome(invoke, 'transfer_download', {
        connectionId,
        transferId,
        remotePath,
        localPath,
        resume,
        overwrite,
      }),
    cancel: (connectionId: string, transferId: string, intent: 'pause' | 'stop') =>
      voidOutcome(invoke, 'transfer_cancel', { connectionId, transferId, intent }),
    remoteCopy: (
      sourceConnectionId: string,
      targetConnectionId: string,
      transferId: string,
      sourcePath: string,
      targetPath: string,
      overwrite = false,
    ) =>
      voidOutcome(invoke, 'transfer_remote_copy', {
        sourceConnectionId,
        targetConnectionId,
        transferId,
        sourcePath,
        targetPath,
        overwrite,
      }),
    cancelRemoteCopy: (
      sourceConnectionId: string,
      targetConnectionId: string,
      transferId: string,
    ) =>
      voidOutcome(invoke, 'transfer_cancel_remote_copy', {
        sourceConnectionId,
        targetConnectionId,
        transferId,
      }),
    onProgress: onEvent('transfer:progress', isTransferProgress),
    onDragOutStarted: onEvent('transfer:dragOutStarted', isDragOutTransferStarted),
    onDragOutBatch: onEvent('transfer:dragOutBatch', isDragOutBatch),
  };
}
