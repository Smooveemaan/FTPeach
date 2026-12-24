import { useCallback, useEffect, useRef } from 'react';
import { mapWithConcurrency } from '../../shared/lang.ts';
import type {
  BatchOverwriteSession,
  OverwriteApproval,
  TargetApproval,
  TransferTarget,
} from './useOverwriteApproval.ts';
import { useTranslation } from 'react-i18next';
import { api } from '../../platform/api/index.ts';
import type { RecursiveIntent, RecursiveReport } from '../../platform/api/transfers.ts';
import type { CommandResult } from '../../platform/ipcContracts.ts';
import { isCommandErrorCode } from '../../platform/ipcContracts.ts';
import { reportAsyncFailure, reportRejection } from '../../shared/asyncFailure.ts';
import { isolate } from '../../shared/bidi.ts';
import { commandResultError, friendlyError } from '../../shared/errorMessages.ts';
import {
  joinLocalPath,
  joinRemotePath,
  localPathParts,
  normalizeLocalPath,
} from '../../shared/paths.ts';
import type { SiteProtocol } from '../../shared/siteContracts.ts';
import type { TransferRow, TransferStatus } from './transferStore.ts';
import {
  activeTransferForTarget,
  beginTransferBatch,
  canPauseTransfer,
  canRetryTransfer,
  getTransfersSnapshot,
  getTransferRow,
  markConnectionDead,
  setTransfersStore,
  stopOpenTransferBatches,
  subscribeTransferStructure,
  TRANSFER_ADMISSION_LIMIT,
  transferTouchesConnection,
} from './transferStore.ts';
import { validateWindowsDownloadName } from './windowsDownloadName.ts';
import { createTransferAttempts, TRANSFERS_FAILED_OWNER } from './transferAttempts.ts';
import { useTransferNotifications } from './useTransferNotifications.ts';
import { useTransferProgressAdapter } from './useTransferProgressAdapter.ts';

import { followLanded, scheduleRecursive } from './recursiveSchedule.ts';
import type { RefreshCallback } from './recursiveSchedule.ts';
export type { RefreshCallback } from './recursiveSchedule.ts';

/** Owns individual transfer state, retries, cancellation and queue-wide actions. */

/**
 * Pre-approval passed by batch routing (`approveBatch`).
 * `true` overwrites without re-listing, `'create'` creates without replacing
 * (still refusing races on the backend) without a redundant listing roundtrip,
 * and `false`/`undefined` runs per-file `approveTarget`.
 */
export type PreApprovedOverwrite = boolean | 'create';

export interface TransferLifecycleModel {
  runLocalCopy: (
    source: string,
    destination: string,
    overwrite: boolean,
    size?: number,
    existingId?: string,
  ) => Promise<CommandResult>;
  runRecursive: (
    intent: RecursiveIntent,
    existingId?: string,
    /** The paused attempt whose journal this walk carries on from. */
    resumeFrom?: string,
    /** Lists the target again as the walk puts folders and files in place there. */
    refreshTarget?: RefreshCallback,
    /** The remote target's protocol, which decides whether the walk can pause. */
    targetProtocol?: SiteProtocol,
    /** Shared conflict session when retrying a batch of rows together. */
    batch?: BatchOverwriteSession,
  ) => Promise<RecursiveReport & Settled>;
  runUpload: (
    connectionId: string,
    protocol: SiteProtocol,
    localFile: string,
    name: string,
    remoteTargetDir: string,
    _localSize?: number,
    /** Pre-approval from batch routing (`true` overwrites, `'create'` creates without replacing). */
    overwriteApproved?: PreApprovedOverwrite,
    /** Resume a verified FTPeach staging upload when chosen in NameConflictDialog. */
    resume?: boolean,
  ) => Promise<
    | (CommandResult & Settled)
    | { ok: boolean; alreadyRunning: boolean; skipped?: never }
    | { ok: boolean; skipped: boolean; alreadyRunning?: never }
  >;
  runDownload: (
    connectionId: string,
    protocol: SiteProtocol,
    remoteFile: string,
    name: string,
    localTargetDir: string,
    resume?: boolean,
    /** Pre-approval from batch routing (`true` overwrites, `'create'` creates without replacing). */
    overwriteApproved?: PreApprovedOverwrite,
    remoteSize?: number,
  ) => Promise<
    | (CommandResult & Settled)
    | { ok: boolean; alreadyRunning: boolean; skipped?: never }
    | { ok: boolean; skipped: boolean; alreadyRunning?: never }
  >;
  runRemoteCopy: (
    sourceConnectionId: string,
    sourcePath: string,
    targetConnectionId: string,
    targetProtocol: SiteProtocol,
    name: string,
    targetTargetDir: string,
    /** Pre-approval from batch routing (`true` overwrites, `'create'` creates without replacing). */
    overwriteApproved?: PreApprovedOverwrite,
    sourceSize?: number,
  ) => Promise<
    | (CommandResult & Settled)
    | { ok: boolean; alreadyRunning: boolean; skipped?: never }
    | { ok: boolean; skipped: boolean; alreadyRunning?: never }
  >;
  retryTransfer: (id: string, refreshTarget?: RefreshCallback) => Promise<void>;
  pauseTransfer: (id: string) => Promise<void>;
  stopTransfer: (id: string) => Promise<void>;
  stopTransfersForConnection: (connectionId: string) => Promise<void[]>;
  pauseAllTransfers: () => void;
  stopAllTransfers: () => void;
  resumeAllTransfers: (refreshTargets?: RefreshCallback) => Promise<void>;
  retryAllTransfers: (refreshTargets?: RefreshCallback) => Promise<void>;
  removeTransfer: (id: string) => void;
  clearCompletedTransfers: () => void;
  clearFailedTransfers: () => void;
  clearAllTransfers: () => void;
  /** Marks the aggregated failed-transfers banner dismissed until a newer failure arrives. */
  dismissFailedErrors: () => void;
}

/** The user paused or stopped the transfer: its ending is their call, not a refusal. */
type Settled = { cancelled?: boolean };

function failureResult(error: unknown): CommandResult {
  return { ok: false, error: error instanceof Error ? error.message : String(error) };
}

function knownByteSize(size: number | undefined): number | undefined {
  return typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : undefined;
}

export function useTransferLifecycle(
  setErrorMessage: (message: string | undefined, owner: string) => unknown,
  approveTarget: OverwriteApproval = (target) =>
    Promise.resolve({ path: target.path, overwrite: false }),
  withdrawErrorMessage: (message: string, owner: string) => void = () => undefined,
  onOverwriteSessionEnd?: () => void,
): TransferLifecycleModel {
  const { t } = useTranslation();
  // What each failed row contributed to the aggregated error banner, taken back when
  // retried to success or removed from the queue.
  const shownErrors = useRef(new Map<string, string>());
  const lastShownSummaryRef = useRef<string | undefined>(undefined);
  const bannerDismissedRef = useRef(false);
  const cancelIntentRef = useRef<Record<string, TransferStatus>>({});
  const waitingRecursive = useRef(new Map<string, AbortController>());
  const setErrorMessageRef = useRef(setErrorMessage);
  setErrorMessageRef.current = setErrorMessage;
  const withdrawErrorMessageRef = useRef(withdrawErrorMessage);
  withdrawErrorMessageRef.current = withdrawErrorMessage;
  const tRef = useRef(t);
  tRef.current = t;

  const syncFailedErrors = useCallback(({ newFailure = false }: { newFailure?: boolean } = {}) => {
    const count = shownErrors.current.size;
    if (count === 0) {
      bannerDismissedRef.current = false;
      const previous = lastShownSummaryRef.current;
      if (previous !== undefined) {
        lastShownSummaryRef.current = undefined;
        withdrawErrorMessageRef.current(previous, TRANSFERS_FAILED_OWNER);
      }
      return;
    }
    if (newFailure) bannerDismissedRef.current = false;
    if (bannerDismissedRef.current) return;
    const next =
      count === 1
        ? [...shownErrors.current.values()][0]!
        : tRef.current('transfers.failedSummary', { count });
    lastShownSummaryRef.current = next;
    setErrorMessageRef.current(next, TRANSFERS_FAILED_OWNER);
  }, []);

  const dismissFailedErrors = useCallback(() => {
    bannerDismissedRef.current = true;
    lastShownSummaryRef.current = undefined;
  }, []);

  const handleDragOutError = useCallback(
    (id: string, message: string) => {
      shownErrors.current.set(id, message);
      syncFailedErrors({ newFailure: true });
    },
    [syncFailedErrors],
  );

  useEffect(
    () =>
      subscribeTransferStructure(() => {
        for (const id of Object.keys(cancelIntentRef.current))
          if (!getTransferRow(id)) delete cancelIntentRef.current[id];
        let pruned = false;
        for (const id of [...shownErrors.current.keys()]) {
          if (getTransferRow(id)?.status !== 'error') {
            shownErrors.current.delete(id);
            pruned = true;
          }
        }
        if (pruned) syncFailedErrors();
      }),
    [syncFailedErrors],
  );

  useTransferNotifications(t);
  useTransferProgressAdapter(cancelIntentRef, handleDragOutError);

  const { startAttempt, requeueAttempt, settleTransferResult } = createTransferAttempts({
    t,
    cancelIntentRef,
    shownErrors,
    syncFailedErrors,
  });

  const executeLocalCopy = async (
    id: string,
    attemptId: string,
    source: string,
    destination: string,
    overwrite: boolean,
    size?: number,
  ): Promise<CommandResult> => {
    setTransfersStore((previous) => {
      const row = previous[id];
      if (row?.attemptId !== attemptId) return previous;
      return { ...previous, [id]: { ...row, status: 'progress', overwrite } };
    });
    let result: CommandResult;
    try {
      result = await api.fsLocal.copyFile(source, destination, overwrite);
    } catch (error) {
      result = failureResult(error);
    }
    if (result.ok) {
      setTransfersStore((previous) => {
        const row = previous[id];
        if (row?.attemptId !== attemptId) return previous;
        return { ...previous, [id]: { ...row, bytes: knownByteSize(size) ?? 0 } };
      });
    }
    settleTransferResult(id, result, attemptId, { kind: 'local', path: destination });
    return result;
  };

  const runLocalCopy: TransferLifecycleModel['runLocalCopy'] = async (
    source,
    destination,
    overwrite,
    size,
    existingId,
  ) => {
    let id: string;
    let attemptId: string;
    if (existingId) {
      id = existingId;
      attemptId = requeueAttempt(id, { keepBytes: false, overwrite });
    } else {
      ({ id, attemptId } = startAttempt(
        {
          direction: 'local',
          name: source.split(/[\\/]/).pop()!,
          localFile: source,
          localTarget: destination,
          total: knownByteSize(size),
        },
        overwrite,
      ));
    }
    return executeLocalCopy(id, attemptId, source, destination, overwrite, size);
  };

  /**
   * What one file upload, download or server-to-server copy does around its
   * command: refuse a second run to the same target, ask about replacing it,
   * put an earlier row for the same file back in the queue once its attempt
   * has settled (`reuse`, keeping its bytes when `keepBytes`), run the
   * attempt and settle its row.
   */
  const runFileTransfer = async ({
    target,
    targetKey,
    overwriteApproved,
    reuse,
    keepBytes = false,
    total,
    start,
    run,
  }: {
    target: TransferTarget;
    targetKey: (path: string) => string;
    overwriteApproved: PreApprovedOverwrite;
    reuse?: (row: TransferRow, path: string) => boolean;
    keepBytes?: boolean | ((row: TransferRow) => boolean);
    total?: number | undefined;
    start: (path: string, overwrite: boolean) => { id: string; attemptId: string };
    run: (
      attemptId: string,
      overwrite: boolean,
      path: string,
      resumeOverride?: boolean,
    ) => Promise<CommandResult>;
  }) => {
    if (activeTransferForTarget(targetKey(target.path))) return { ok: false, alreadyRunning: true };
    const approval: TargetApproval | null =
      overwriteApproved === true
        ? { path: target.path, overwrite: true }
        : overwriteApproved === 'create'
          ? { path: target.path, overwrite: false }
          : await approveTarget(target);
    if (approval === null) return { ok: false, skipped: true };
    const approvedTarget = { ...target, path: approval.path };
    if (activeTransferForTarget(targetKey(approval.path)))
      return { ok: false, alreadyRunning: true };
    const existing = reuse
      ? Object.values(getTransfersSnapshot()).find(
          (row) => row.status !== 'done' && reuse(row, approval.path),
        )
      : undefined;
    if (
      existing?.status === 'progress' ||
      existing?.status === 'queued' ||
      existing?.status === 'cancelling'
    ) {
      // Keep the row attached to its running backend attempt.
      return { ok: false, alreadyRunning: true };
    }
    const resumeOverride = approval.resume;
    let id: string;
    let attemptId: string;
    if (existing) {
      id = existing.id;
      attemptId = requeueAttempt(id, {
        keepBytes:
          resumeOverride !== undefined
            ? resumeOverride && existing.status === 'paused'
            : typeof keepBytes === 'function'
              ? keepBytes(existing)
              : keepBytes,
        overwrite: approval.overwrite,
        ...(total === undefined ? {} : { total }),
      });
    } else {
      ({ id, attemptId } = start(approval.path, approval.overwrite));
    }
    let result: CommandResult;
    try {
      result = await run(attemptId, approval.overwrite, approval.path, resumeOverride);
    } catch (error) {
      result = failureResult(error);
    }
    const cancelled = settleTransferResult(id, result, attemptId, approvedTarget);
    return { ...result, cancelled };
  };

  const runUpload = async (
    connectionId: string,
    protocol: SiteProtocol,
    localFile: string,
    name: string,
    remoteTargetDir: string,
    localSize?: number,
    overwriteApproved: PreApprovedOverwrite = false,
    resume = false,
  ) => {
    const remoteTarget = joinRemotePath(remoteTargetDir, name);
    return runFileTransfer({
      target: {
        kind: 'remote',
        connectionId,
        path: remoteTarget,
        source: {
          kind: 'local',
          path: localFile,
          size: knownByteSize(localSize),
          needsLocalStat: true,
        },
      },
      targetKey: (path) => `remote:${connectionId}:${path}`,
      overwriteApproved,
      reuse: (row, path) =>
        row.direction === 'up' &&
        row.connectionId === connectionId &&
        row.localFile === localFile &&
        row.remoteTarget === path,
      keepBytes: (row) => resume && row.status === 'paused',
      total: knownByteSize(localSize),
      start: (path, overwrite) =>
        startAttempt(
          {
            direction: 'up',
            name: path.split('/').pop()!,
            protocol,
            localFile,
            remoteTarget: path,
            connectionId,
            total: knownByteSize(localSize),
          },
          overwrite,
        ),
      // Starting an upload stages fresh unless the conflict dialog explicitly
      // chose Resume for a verified FTPeach staging file.
      run: (attemptId, overwrite, path, resumeOverride) =>
        api.transfer.upload(
          connectionId,
          attemptId,
          localFile,
          path,
          resumeOverride ?? resume,
          overwrite,
        ),
    });
  };

  const runDownload = async (
    connectionId: string,
    protocol: SiteProtocol,
    remoteFile: string,
    name: string,
    localTargetDir: string,
    resume = true,
    overwriteApproved: PreApprovedOverwrite = false,
    remoteSize?: number,
  ) => {
    validateWindowsDownloadName(name);
    const localTarget = joinLocalPath(localTargetDir, name);
    return runFileTransfer({
      target: {
        kind: 'local',
        path: localTarget,
        source: {
          kind: 'remote',
          connectionId,
          path: remoteFile,
          size: knownByteSize(remoteSize),
        },
      },
      targetKey: (path) => `local:${normalizeLocalPath(path)}`,
      overwriteApproved,
      reuse: (row, path) =>
        row.direction === 'down' &&
        !row.dragOut &&
        row.connectionId === connectionId &&
        row.remoteFile === remoteFile &&
        row.localTarget === path,
      // A download carries on from its partial only when one was actually kept;
      // a stopped download discarded its partial, so reusing its row starts at 0.
      keepBytes: (row) =>
        resume &&
        (row.status === 'paused' ||
          (row.status === 'error' && row.errorCode !== 'integrityMismatch')),
      total: knownByteSize(remoteSize),
      start: (path, overwrite) =>
        startAttempt(
          {
            direction: 'down',
            name: localPathParts(path).pop()!,
            protocol,
            remoteFile,
            localTarget: path,
            connectionId,
            total: knownByteSize(remoteSize),
          },
          overwrite,
        ),
      run: (attemptId, overwrite, path, resumeOverride) =>
        api.transfer.download(
          connectionId,
          attemptId,
          remoteFile,
          path,
          resumeOverride ?? (overwriteApproved === false && overwrite ? false : resume),
          overwrite,
        ),
    });
  };

  const runRemoteCopy = async (
    sourceConnectionId: string,
    sourcePath: string,
    targetConnectionId: string,
    targetProtocol: SiteProtocol,
    name: string,
    targetTargetDir: string,
    overwriteApproved: PreApprovedOverwrite = false,
    sourceSize?: number,
  ) => {
    const targetPath = joinRemotePath(targetTargetDir, name);
    return runFileTransfer({
      target: { kind: 'remote', connectionId: targetConnectionId, path: targetPath },
      targetKey: (path) => `remote:${targetConnectionId}:${path}`,
      overwriteApproved,
      total: knownByteSize(sourceSize),
      start: (path, overwrite) =>
        startAttempt(
          {
            direction: 'copy',
            name: path.split('/').pop()!,
            protocol: targetProtocol,
            sourceConnectionId,
            sourcePath,
            targetConnectionId,
            remoteTarget: path,
            total: knownByteSize(sourceSize),
          },
          overwrite,
        ),
      run: (attemptId, overwrite, path) =>
        api.transfer.remoteCopy(
          sourceConnectionId,
          targetConnectionId,
          attemptId,
          sourcePath,
          path,
          overwrite,
        ),
    });
  };

  const runRecursive = async (
    intent: RecursiveIntent,
    existingId?: string,
    resumeFrom?: string,
    refreshTarget?: RefreshCallback,
    targetProtocol?: SiteProtocol,
    batch?: BatchOverwriteSession,
  ) => {
    let id: string;
    let attemptId: string;
    if (existingId) {
      id = existingId;
      attemptId = requeueAttempt(id, { keepBytes: resumeFrom !== undefined });
    } else {
      ({ id, attemptId } = startAttempt({
        direction: 'recursive',
        name: intent.source.path,
        intent,
        targetProtocol,
      }));
    }
    const stopFollowing = followLanded(id, attemptId, refreshTarget);
    const waiting = new AbortController();
    waitingRecursive.current.set(id, waiting);
    const dispatch = { started: false };
    let report: RecursiveReport;
    try {
      report = await scheduleRecursive(async () => {
        if (existingId && resumeFrom === undefined) {
          // Stop leaves completed uploads in place; a fresh attempt needs merge consent.
          const canMerge = !(
            intent.moving &&
            intent.source.kind === 'remote' &&
            intent.target.kind === 'remote'
          );
          const approval = await approveTarget(
            {
              ...intent.target,
              isDirectory: true,
              merge: canMerge,
              transferId: id,
              source: {
                kind: intent.source.kind,
                path: intent.source.path,
                ...(intent.source.kind === 'remote'
                  ? { connectionId: intent.source.connectionId }
                  : {}),
              },
            },
            batch,
          );
          waiting.signal.throwIfAborted();
          if (getTransferRow(id)?.attemptId !== attemptId) {
            throw new Error('Folder transfer superseded');
          }
          if (approval === null) {
            cancelIntentRef.current[id] = 'stopped';
            throw new Error('Folder transfer retry cancelled');
          }
          const { conflictPolicy: _previousPolicy, ...baseIntent } = intent;
          intent = {
            ...baseIntent,
            target: { ...intent.target, path: approval.path },
            overwrite: approval.overwrite,
            skipExisting: approval.skipExisting ?? false,
            ...(approval.conflictPolicy ? { conflictPolicy: approval.conflictPolicy } : {}),
          };
          setTransfersStore((previous) => {
            const row = previous[id];
            if (row?.attemptId !== attemptId) return previous;
            return { ...previous, [id]: { ...row, intent } };
          });
        }
        waiting.signal.throwIfAborted();
        if (getTransferRow(id)?.attemptId !== attemptId) {
          throw new Error('Folder transfer superseded');
        }
        dispatch.started = true;
        if (waitingRecursive.current.get(id) === waiting) waitingRecursive.current.delete(id);
        return api.transfer.recursive({
          ...intent,
          id: attemptId,
          ...(resumeFrom === undefined ? {} : { resumeFrom }),
        });
      }, waiting.signal);
    } catch (error) {
      report = {
        ok: false,
        outcome: 'failed',
        scanned: 0,
        completed: 0,
        errors: [{ message: String(error) }],
      };
    } finally {
      // Whoever started the walk lists the target once more when it ends.
      stopFollowing();
      if (waitingRecursive.current.get(id) === waiting) waitingRecursive.current.delete(id);
    }
    // A stop that overtook the pause reached the walk too late to change how
    // it ended: it kept what it wrote for a resume that will now never come.
    const stillOwned = getTransferRow(id)?.attemptId === attemptId;
    if (
      stillOwned &&
      cancelIntentRef.current[id] === 'stopped' &&
      (report.paused || (!dispatch.started && resumeFrom !== undefined))
    ) {
      try {
        await api.transfer.discardRecursive(dispatch.started ? attemptId : resumeFrom!);
      } catch (error) {
        reportAsyncFailure(error);
      }
    }
    const cleanupFailure = report.errors.find((error) => error.code === 'cleanupIncomplete');
    if (cleanupFailure) reportAsyncFailure(cleanupFailure);
    if (
      stillOwned &&
      dispatch.started &&
      !report.paused &&
      cancelIntentRef.current[id] === 'paused'
    ) {
      delete cancelIntentRef.current[id];
    }
    // Zero too: an empty folder or one skipped whole delivered no file.
    setTransfersStore((previous) => {
      const row = previous[id];
      if (row?.attemptId !== attemptId) return previous;
      return { ...previous, [id]: { ...row, files: report.completed } };
    });
    const result = {
      ok: report.ok,
      error: report.errors.map((error) => error.message).join('\n'),
      errorCode: isCommandErrorCode(report.errors[0]?.code) ? report.errors[0].code : undefined,
    };
    // A move that copied everything and then could not remove an original
    // says so, rather than reading like a failed copy.
    const notice =
      report.sourceNotRemoved === undefined
        ? undefined
        : t('transfers.moveSourceNotRemoved', {
            name: isolate(report.sourceNotRemoved),
            reason: friendlyError(commandResultError(result)) ?? '',
          });
    const cancelled = settleTransferResult(
      id,
      result,
      attemptId,
      { kind: intent.target.kind, path: intent.target.path },
      notice,
    );
    // A skip that found everything already there sent nothing: like a skipped
    // file, it leaves no row behind. A retried row stays where the user put it.
    if (
      !existingId &&
      intent.skipExisting &&
      report.ok &&
      report.completed === 0 &&
      report.landed === 0
    ) {
      setTransfersStore((previous) => {
        if (previous[id]?.attemptId !== attemptId) return previous;
        const { [id]: _skipped, ...rest } = previous;
        return rest;
      });
    }
    // No backend journal exists when a pause happened before dispatch.
    if (!dispatch.started) {
      setTransfersStore((previous) => {
        const row = previous[id];
        if (row?.attemptId !== attemptId) return previous;
        const { attemptId: _attemptId, ...rest } = row;
        return { ...previous, [id]: { ...rest, ...(resumeFrom ? { attemptId: resumeFrom } : {}) } };
      });
    }
    return { ...report, cancelled };
  };

  const retryTransfer = async (
    id: string,
    refreshTarget?: RefreshCallback,
    batch?: BatchOverwriteSession,
  ) => {
    const transfer = getTransferRow(id);
    // On Windows/Linux, drag-out's local destination is unknown; macOS file
    // promises supply `localTarget`, so retry/resume can run normally.
    if (
      !transfer ||
      (transfer.dragOut && transfer.localTarget === undefined) ||
      ['queued', 'progress', 'cancelling', 'done'].includes(transfer.status) ||
      !canRetryTransfer(transfer)
    )
      return;
    if (transfer.direction === 'local') {
      // Reserve the row before asking, so repeated Retry cannot start competing copies.
      const attemptId = requeueAttempt(id, { keepBytes: false });
      const target: TransferTarget = {
        kind: 'local',
        path: transfer.localTarget,
        source: {
          kind: 'local',
          path: transfer.localFile,
          ...(transfer.total === undefined ? {} : { size: transfer.total }),
          needsLocalStat: true,
        },
      };
      try {
        const approval = await approveTarget(target, batch);
        if (getTransferRow(id)?.attemptId !== attemptId) return;
        if (approval === null) {
          setTransfersStore((previous) => {
            const row = previous[id];
            if (row?.attemptId !== attemptId) return previous;
            return { ...previous, [id]: { ...row, status: 'stopped' } };
          });
        } else {
          setTransfersStore((previous) => {
            const row = previous[id];
            if (row?.attemptId !== attemptId) return previous;
            return {
              ...previous,
              [id]: {
                ...row,
                localTarget: approval.path,
                name: approval.path.split(/[\\/]/).pop()!,
              },
            };
          });
          await executeLocalCopy(
            id,
            attemptId,
            transfer.localFile,
            approval.path,
            approval.overwrite,
            transfer.total,
          );
        }
      } catch (error) {
        settleTransferResult(id, failureResult(error), attemptId, target);
      }
      refreshTarget?.();
      return;
    }
    if (transfer.direction === 'recursive') {
      // A paused walk carries on from the journal its attempt kept; any other
      // ending starts over.
      await runRecursive(
        transfer.intent,
        id,
        transfer.status === 'paused' ? transfer.attemptId : undefined,
        refreshTarget,
        transfer.targetProtocol,
        batch,
      );
      refreshTarget?.();
      return;
    }
    if (transfer.dragOut && transfer.isDirectory) {
      const intent: RecursiveIntent = {
        id,
        source: {
          kind: 'remote',
          connectionId: transfer.connectionId,
          path: transfer.remoteFile,
        },
        target: { kind: 'local', path: transfer.localTarget! },
        moving: false,
        overwrite: false,
        skipExisting: false,
      };
      setTransfersStore((previous) => {
        const row = previous[id];
        if (!row || !row.dragOut) return previous;
        const {
          dragOut: _dragOut,
          isDirectory: _isDirectory,
          connectionId: _connectionId,
          protocol: _protocol,
          remoteFile: _remoteFile,
          localTarget: _localTarget,
          ...base
        } = row;
        return {
          ...previous,
          [id]: { ...base, direction: 'recursive', intent },
        };
      });
      await runRecursive(intent, id, undefined, refreshTarget, undefined, batch);
      refreshTarget?.();
      return;
    }
    const downTarget = transfer.direction === 'down' ? transfer.localTarget! : '';
    // An upload resumes only from a deliberate pause: every other ending has
    // already discarded its staging file on the server, so there is nothing
    // left to append to and the attempt would silently restart anyway.
    const resume =
      transfer.direction === 'down'
        ? transfer.status === 'paused' ||
          (transfer.status === 'error' && transfer.errorCode !== 'integrityMismatch')
        : transfer.direction === 'up' && canPauseTransfer(transfer) && transfer.status === 'paused';
    const attemptId = requeueAttempt(id, { keepBytes: resume });
    let approval: TargetApproval | null;
    try {
      // A resumed pause carries on under the answer its first attempt got: the
      // file there may be what that attempt was allowed to replace.
      approval =
        transfer.status === 'paused' && transfer.overwrite !== undefined
          ? {
              path: transfer.direction === 'down' ? downTarget : transfer.remoteTarget,
              overwrite: transfer.overwrite,
            }
          : await approveTarget(
              transfer.direction === 'down'
                ? {
                    kind: 'local',
                    path: downTarget,
                    source: {
                      kind: 'remote',
                      connectionId: transfer.connectionId,
                      path: transfer.remoteFile,
                      ...(transfer.total === undefined ? {} : { size: transfer.total }),
                    },
                  }
                : {
                    kind: 'remote',
                    connectionId:
                      transfer.direction === 'up'
                        ? transfer.connectionId
                        : transfer.targetConnectionId,
                    path: transfer.remoteTarget,
                    transferId: id,
                    source:
                      transfer.direction === 'up'
                        ? {
                            kind: 'local',
                            path: transfer.localFile,
                            ...(transfer.total === undefined ? {} : { size: transfer.total }),
                            needsLocalStat: true,
                          }
                        : {
                            kind: 'remote',
                            connectionId: transfer.sourceConnectionId,
                            path: transfer.sourcePath,
                            ...(transfer.total === undefined ? {} : { size: transfer.total }),
                          },
                  },
              batch,
            );
    } catch (error) {
      settleTransferResult(id, failureResult(error), attemptId, {
        kind: 'local',
        path: '',
      });
      return;
    }
    if (getTransferRow(id)?.attemptId !== attemptId) return;
    const cancelIntent = cancelIntentRef.current[id];
    if (approval === null || cancelIntent) {
      delete cancelIntentRef.current[id];
      setTransfersStore((previous) => {
        const current = previous[id];
        if (current?.attemptId !== attemptId) return previous;
        return {
          ...previous,
          [id]: { ...current, status: approval === null ? 'stopped' : cancelIntent! },
        };
      });
      return;
    }
    const targetPath = approval.path;
    const overwrite = approval.overwrite;
    const effectiveResume = approval.resume ?? resume;
    setTransfersStore((previous) => {
      const current = previous[id];
      if (current?.attemptId !== attemptId) return previous;
      if (current.direction === 'down' && current.dragOut) {
        const { dragOut: _dragOut, isDirectory: _isDirectory, ...rest } = current;
        return {
          ...previous,
          [id]: {
            ...rest,
            direction: 'down',
            name: targetPath.split(/[\\/]/).pop()!,
            overwrite,
            localTarget: targetPath,
          },
        };
      }
      return {
        ...previous,
        [id]: {
          ...current,
          name: targetPath.split(/[\\/]/).pop()!,
          overwrite,
          ...(transfer.direction === 'down'
            ? { localTarget: targetPath }
            : { remoteTarget: targetPath }),
        },
      };
    });
    const target: TransferTarget =
      transfer.direction === 'up'
        ? { kind: 'remote', connectionId: transfer.connectionId, path: targetPath }
        : transfer.direction === 'copy'
          ? { kind: 'remote', connectionId: transfer.targetConnectionId, path: targetPath }
          : { kind: 'local', path: targetPath };
    let result: CommandResult;
    try {
      if (transfer.direction === 'up') {
        result = await api.transfer.upload(
          transfer.connectionId,
          attemptId,
          transfer.localFile,
          targetPath,
          effectiveResume,
          overwrite,
        );
      } else if (transfer.direction === 'copy') {
        // Relay copies cannot be paused, so retries always start from scratch.
        result = await api.transfer.remoteCopy(
          transfer.sourceConnectionId,
          transfer.targetConnectionId,
          attemptId,
          transfer.sourcePath,
          targetPath,
          overwrite,
        );
      } else {
        result = await api.transfer.download(
          transfer.connectionId,
          attemptId,
          transfer.remoteFile,
          targetPath,
          effectiveResume,
          overwrite,
        );
      }
    } catch (error) {
      result = failureResult(error);
    }
    settleTransferResult(id, result, attemptId, target);
    refreshTarget?.();
  };

  const requestCancel = async (id: string, intent: 'paused' | 'stopped') => {
    const current = getTransferRow(id);
    if (
      !current ||
      current.direction === 'local' ||
      ['done', 'error', 'stopped'].includes(current.status) ||
      (current.status === 'cancelling' && intent === 'paused')
    )
      return;
    const wasRunning = current.status === 'progress' || current.status === 'queued';
    // A paused transfer still holds what it wrote (journal, partial or staging),
    // kept for a resume a stop now rules out. The row reads "cancelling" while
    // that is taken back, blocking premature Retry during cleanup.
    const discarding =
      intent === 'stopped' &&
      current.status === 'paused' &&
      (current.direction === 'recursive' ||
        current.direction === 'down' ||
        current.direction === 'up');
    cancelIntentRef.current[id] = intent;
    setTransfersStore((previous) =>
      previous[id] &&
      (previous[id].status === 'progress' ||
        previous[id].status === 'queued' ||
        previous[id].status === 'paused')
        ? {
            ...previous,
            [id]: { ...previous[id], status: wasRunning || discarding ? 'cancelling' : intent },
          }
        : previous,
    );
    const restoreRunning = () => {
      const latest = getTransferRow(id);
      if (
        !latest ||
        latest.attemptId !== current.attemptId ||
        cancelIntentRef.current[id] !== intent
      )
        return;
      delete cancelIntentRef.current[id];
      setTransfersStore((previous) => {
        const row = previous[id];
        return row && row.attemptId === current.attemptId && row.status === 'cancelling'
          ? { ...previous, [id]: { ...row, status: current.status } }
          : previous;
      });
    };
    const finishDiscard = () => {
      const latest = getTransferRow(id);
      if (latest && latest.attemptId === current.attemptId) {
        delete cancelIntentRef.current[id];
      }
      setTransfersStore((previous) => {
        const row = previous[id];
        return row && row.attemptId === current.attemptId && row.status === 'cancelling'
          ? { ...previous, [id]: { ...row, status: 'stopped' } }
          : previous;
      });
    };
    if (current.direction === 'recursive') {
      const waiting = waitingRecursive.current.get(id);
      if (waiting) {
        waiting.abort();
        return;
      }
      const attemptId = current.attemptId || id;
      if (wasRunning) {
        try {
          await api.transfer.cancelRecursive(attemptId, intent === 'paused' ? 'pause' : 'stop');
        } catch (error) {
          restoreRunning();
          throw error;
        }
      } else if (discarding) {
        try {
          await api.transfer.discardRecursive(attemptId);
        } finally {
          finishDiscard();
        }
      } else if (current.status === 'cancelling' && intent === 'stopped') {
        // A stop overtaking a pause still winding down: the walk takes back
        // what it wrote instead of keeping it.
        await api.transfer.cancelRecursive(attemptId, 'stop');
      }
    } else if (
      wasRunning ||
      // Nothing runs, but the pause kept a partial or a staging file that a
      // stop takes back. One still winding the pause down drops it instead.
      (intent === 'stopped' &&
        (current.status === 'paused' || current.status === 'cancelling') &&
        (current.direction === 'down' || current.direction === 'up'))
    ) {
      try {
        if (current.direction === 'copy') {
          await api.transfer.cancelRemoteCopy(
            current.sourceConnectionId,
            current.targetConnectionId,
            current.attemptId || id,
          );
        } else {
          await api.transfer.cancel(
            current.connectionId,
            current.attemptId || id,
            intent === 'paused' ? 'pause' : 'stop',
          );
        }
      } catch (error) {
        if (wasRunning) restoreRunning();
        throw error;
      } finally {
        if (discarding) finishDiscard();
      }
    }
  };

  // canPauseTransfer is the only authority on this: a row may end up marked "paused"
  // only if it can genuinely be resumed, whoever asked. Anything else degrades
  // to a stop instead of offering a resume that would silently start over.
  const pauseTransfer = (id: string) => {
    const transfer = getTransferRow(id);
    return requestCancel(id, transfer && canPauseTransfer(transfer) ? 'paused' : 'stopped');
  };
  const stopTransfer = (id: string) => requestCancel(id, 'stopped');

  // Disconnecting a pane tears down its session out from under any transfer
  // still using it. Cancel those transfers the same way "Stop" would first, so
  // they resolve as user-cancelled instead of racing the teardown and
  // surfacing as a spurious connection-lost error.
  //
  // Everything settles as stopped, including rows already sitting at "paused":
  // a connection id is never reissued — reconnecting mints a fresh one — so
  // nothing bound to this one can be resumed once it is gone. The server side
  // agrees: teardown deletes the staging file every paused upload would append
  // to. A row left claiming "paused" would be a promise to resume that can only
  // fail, so the honest ending is a stop.
  const stopTransfersForConnection = async (connectionId: string) => {
    markConnectionDead(connectionId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopping = Promise.allSettled(
      Object.values(getTransfersSnapshot())
        .filter(
          (transfer) =>
            !['done', 'error', 'stopped'].includes(transfer.status) &&
            transferTouchesConnection(transfer, connectionId),
        )
        .map((transfer) => requestCancel(transfer.id, 'stopped')),
    );
    try {
      const results = await Promise.race([
        stopping,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Disconnect cleanup deadline exceeded; results may remain')),
            5000,
          );
        }),
      ]);
      const failure = results.find((result) => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
      return results.map(() => undefined);
    } finally {
      clearTimeout(timer);
      setTransfersStore((previous) =>
        Object.fromEntries(
          Object.entries(previous).map(([id, row]) => [
            id,
            transferTouchesConnection(row, connectionId) &&
            ['queued', 'progress', 'paused', 'cancelling'].includes(row.status)
              ? { ...row, status: 'stopped' as const }
              : row,
          ]),
        ),
      );
    }
  };

  const idsWithStatus = (...statuses: TransferStatus[]) =>
    Object.values(getTransfersSnapshot())
      .filter((transfer) => statuses.includes(transfer.status))
      .map((transfer) => transfer.id);
  const pauseAllTransfers = () =>
    idsWithStatus('progress', 'queued')
      .filter((id) => {
        const transfer = getTransferRow(id);
        return transfer !== undefined && canPauseTransfer(transfer);
      })
      .forEach((id) => reportRejection(pauseTransfer(id)));
  const stopAllTransfers = () => {
    // Selections still admitting items would otherwise refill the queue.
    stopOpenTransferBatches();
    idsWithStatus('progress', 'queued', 'paused', 'cancelling').forEach((id) =>
      reportRejection(stopTransfer(id)),
    );
  };
  const runRetryBatch = async (ids: string[], refreshTargets?: RefreshCallback) => {
    if (ids.length === 0) return;
    const batch = beginTransferBatch();
    const remainingFolders = ids.reduce((count, id) => {
      const row = getTransferRow(id);
      return (
        count +
        (row &&
        ((row.direction === 'recursive' && row.status !== 'paused') ||
          (row.direction === 'down' &&
            row.dragOut &&
            row.isDirectory &&
            row.localTarget !== undefined))
          ? 1
          : 0)
      );
    }, 0);
    const overwriteSession: BatchOverwriteSession = {
      remaining: ids.length,
      remainingFolders,
      occupiedByParent: new Map(),
      listingsByParent: new Map(),
      transferIds: new Set(ids),
    };
    try {
      await mapWithConcurrency(ids, TRANSFER_ADMISSION_LIMIT, async (id) => {
        if (batch.stopped()) return;
        try {
          await retryTransfer(id, undefined, overwriteSession);
        } catch (error) {
          reportAsyncFailure(error);
        }
      });
    } finally {
      batch.end();
      onOverwriteSessionEnd?.();
      refreshTargets?.();
    }
  };
  const resumeAllTransfers = (refreshTargets?: RefreshCallback) =>
    runRetryBatch(idsWithStatus('paused'), refreshTargets);
  const retryAllTransfers = (refreshTargets?: RefreshCallback) =>
    runRetryBatch(
      idsWithStatus('error', 'stopped').filter((id) => {
        const transfer = getTransferRow(id);
        return transfer !== undefined && canRetryTransfer(transfer);
      }),
      refreshTargets,
    );
  const removeTransfer = (id: string) => {
    setTransfersStore((previous) => {
      const row = previous[id];
      if (!row || (row.status !== 'done' && row.status !== 'error' && row.status !== 'stopped')) {
        return previous;
      }
      const next = { ...previous };
      delete next[id];
      return next;
    });
  };
  const clearCompletedTransfers = () => {
    setTransfersStore((previous) =>
      Object.fromEntries(
        Object.entries(previous).filter(
          ([, transfer]) => transfer.status !== 'done' && transfer.status !== 'stopped',
        ),
      ),
    );
  };
  const clearFailedTransfers = () => {
    setTransfersStore((previous) =>
      Object.fromEntries(
        Object.entries(previous).filter(([, transfer]) => transfer.status !== 'error'),
      ),
    );
  };
  const clearAllTransfers = () => {
    setTransfersStore((previous) =>
      Object.fromEntries(
        Object.entries(previous).filter(
          ([, transfer]) =>
            transfer.status !== 'done' &&
            transfer.status !== 'stopped' &&
            transfer.status !== 'error',
        ),
      ),
    );
  };

  return {
    runLocalCopy,
    runRecursive,
    runUpload,
    runDownload,
    runRemoteCopy,
    retryTransfer,
    pauseTransfer,
    stopTransfer,
    stopTransfersForConnection,
    pauseAllTransfers,
    stopAllTransfers,
    resumeAllTransfers,
    retryAllTransfers,
    removeTransfer,
    clearCompletedTransfers,
    clearFailedTransfers,
    clearAllTransfers,
    dismissFailedErrors,
  };
}
