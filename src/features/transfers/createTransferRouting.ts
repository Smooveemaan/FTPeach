import i18n from '../../i18n/index.ts';
import { api } from '../../platform/api/index.ts';
import type { RecursiveConflictPolicy } from '../../platform/api/transfers.ts';
import type {
  PreApprovedOverwrite,
  TransferLifecycleModel,
  RefreshCallback,
} from './useTransferLifecycle.ts';
import type { CommandResult } from '../../platform/ipcContracts.ts';
import { mapSettled, mapWithConcurrency } from '../../shared/lang.ts';
import { emptyBatch, failedBatch, summarizeBatch } from './transferBatchResult.ts';
import { beginTransferBatch, TRANSFER_ADMISSION_LIMIT } from './transferStore.ts';
import type {
  TransferBatchResult,
  TransferItemOutcome,
  TransferItemResult,
} from './transferBatchResult.ts';
import { commandResultError, friendlyError } from '../../shared/errorMessages.ts';
import { canMoveBetween } from '../../shared/movePolicy.ts';
import { dropDestinationPath, joinLocalPath, joinRemotePath } from '../../shared/paths.ts';
import { transferNameKey } from './nameConflict.ts';
import type { FileEntry, PaneKind, PaneStatus } from '../../shared/paneContracts.ts';
import type { SiteProtocol } from '../../shared/siteContracts.ts';
import type {
  BatchApproval,
  OverwriteApproval,
  TransferOverwriteOptions,
} from './useOverwriteApproval.ts';
interface TransferPane {
  kind: PaneKind;
  status: PaneStatus;
  connectionId: string | null;
  protocol: SiteProtocol | null;
  path: string;
  entries: FileEntry[];
}
interface CopyEntriesOptions {
  sourcePane: TransferPane;
  targetPane: TransferPane;
  names: string[];
  targetFolder?: string | null;
  move?: boolean;
  refreshSource?: RefreshCallback;
  refreshTarget?: RefreshCallback;
  /** Batch approval supplied internally by useTransfers. */
  approval?: BatchApproval;
  /** Names the batch approval already settled, counted in the batch's result. */
  settled?: TransferItemResult[];
}
interface OsDropFile {
  path: string;
  name: string;
  isDirectory: boolean;
  size?: number;
}
const RENDERER_FANOUT_LIMIT = 8;
// Paused, stopped, skipped or already queued is the user's call, not a refusal.
const outcomeOf = (
  report: { ok: boolean; skipped?: boolean; alreadyRunning?: boolean; cancelled?: boolean },
  done: 'copied' | 'moved',
): TransferItemOutcome =>
  report.ok
    ? done
    : report.skipped || report.alreadyRunning || report.cancelled
      ? 'skipped'
      : 'failed';

async function requireSuccess(result: Promise<CommandResult>, path: string) {
  const outcome = await result;
  // Told by its code, in the user's language; the backend's own sentence is for the log.
  if (!outcome.ok) {
    const reason = friendlyError(commandResultError(outcome)) || 'File operation failed';
    throw new Error(`${path}: ${reason}`);
  }
}

export interface TransferRoutingModel {
  copyEntries: (options: CopyEntriesOptions) => Promise<TransferBatchResult>;
  handleOsDropFiles: (
    targetPane: TransferPane,
    files: OsDropFile[],
    targetFolder?: string | null,
    refreshTarget?: RefreshCallback,
    approval?: BatchApproval,
    settled?: TransferItemResult[],
  ) => Promise<TransferBatchResult>;
}

/** Routes pane copies, moves and OS drops through the transfer lifecycle. */
export function createTransferRouting(
  {
    runLocalCopy,
    runRecursive,
    runUpload,
    runDownload,
    runRemoteCopy,
  }: Pick<
    TransferLifecycleModel,
    'runLocalCopy' | 'runRecursive' | 'runUpload' | 'runDownload' | 'runRemoteCopy'
  >,
  approveTarget: OverwriteApproval,
  overwriteAction: TransferOverwriteOptions['overwriteAction'],
  setErrorMessage: (message?: string) => unknown,
): TransferRoutingModel {
  const copyNameOf = (copies: Record<string, string>, key: string): string | undefined =>
    Object.hasOwn(copies, key) ? copies[key] : undefined;

  const preApprovedOverwrite = (
    name: string,
    approval: BatchApproval,
    overwrites: ReadonlySet<string>,
    batchApproved: boolean,
  ): PreApprovedOverwrite =>
    overwrites.has(name) || (!copyNameOf(approval.copies, name) && overwriteAction === 'overwrite')
      ? true
      : batchApproved
        ? 'create'
        : false;

  const preApprovedFolder = (
    key: string,
    approval: BatchApproval,
    overwrites: ReadonlySet<string>,
    skipExisting: ReadonlySet<string>,
    batchApproved: boolean,
    canMerge: boolean,
  ):
    | { overwrite: boolean; skipExisting: boolean; conflictPolicy?: RecursiveConflictPolicy }
    | false => {
    if (!batchApproved) return false;
    if (Object.hasOwn(approval.copies, key)) return { overwrite: false, skipExisting: false };
    const explicitPolicy = approval.conflictPolicies?.[key];
    if (canMerge && explicitPolicy) {
      return {
        overwrite: explicitPolicy === 'overwrite',
        skipExisting: explicitPolicy === 'skip',
        conflictPolicy: explicitPolicy,
      };
    }
    if (canMerge && (overwrites.has(key) || overwriteAction === 'overwrite')) {
      return { overwrite: true, skipExisting: false };
    }
    if (canMerge && (skipExisting.has(key) || overwriteAction === 'skip')) {
      return { overwrite: false, skipExisting: true };
    }
    if (
      canMerge &&
      (overwriteAction === 'overwriteIfNewer' ||
        overwriteAction === 'overwriteIfNewerOrDifferentSize')
    ) {
      return { overwrite: false, skipExisting: false, conflictPolicy: overwriteAction };
    }
    return { overwrite: false, skipExisting: false };
  };

  const recursiveFolder = async (
    source: TransferPane,
    target: TransferPane,
    sourcePath: string,
    targetPath: string,
    moving = false,
    refreshTarget?: RefreshCallback,
    folderApproval:
      | { overwrite: boolean; skipExisting: boolean; conflictPolicy?: RecursiveConflictPolicy }
      | false = false,
  ): Promise<TransferItemOutcome> => {
    const canMerge = !(moving && source.kind === 'remote' && target.kind === 'remote');
    const approved =
      folderApproval !== false
        ? { path: targetPath, ...folderApproval }
        : overwriteAction === 'skip' && canMerge
          ? { path: targetPath, overwrite: false, skipExisting: true }
          : (overwriteAction === 'overwriteIfNewer' ||
                overwriteAction === 'overwriteIfNewerOrDifferentSize') &&
              canMerge
            ? {
                path: targetPath,
                overwrite: false,
                skipExisting: false,
                conflictPolicy: overwriteAction,
              }
            : await approveTarget({
                kind: target.kind,
                path: targetPath,
                isDirectory: true,
                merge: canMerge,
                ...(target.connectionId ? { connectionId: target.connectionId } : {}),
              });
    if (approved === null) return 'skipped';
    const report = await runRecursive(
      {
        id: crypto.randomUUID(),
        source:
          source.kind === 'local'
            ? { kind: 'local', path: sourcePath }
            : { kind: 'remote', path: sourcePath, connectionId: source.connectionId! },
        target:
          target.kind === 'local'
            ? { kind: 'local', path: approved.path }
            : { kind: 'remote', path: approved.path, connectionId: target.connectionId! },
        moving,
        overwrite: approved.overwrite,
        skipExisting: Boolean(approved.skipExisting) || (overwriteAction === 'skip' && canMerge),
        ...(approved.conflictPolicy ? { conflictPolicy: approved.conflictPolicy } : {}),
      },
      undefined,
      undefined,
      refreshTarget,
      target.protocol ?? undefined,
    );
    // A walk's `skipped` counts files inside it, so only its ending is read here.
    return outcomeOf({ ok: report.ok, cancelled: !!report.cancelled }, moving ? 'moved' : 'copied');
  };

  // A dropped path has no pane behind it, so the walk gets a stand-in built
  // from the path alone; recursiveFolder only reads the endpoint kinds and
  // their session details.
  const localEndpoint = (path: string): TransferPane => ({
    kind: 'local',
    status: 'connected',
    connectionId: null,
    protocol: null,
    path,
    entries: [],
  });

  const uploadFolderEntry = (
    connectionId: string,
    protocol: SiteProtocol,
    sourcePath: string,
    name: string,
    targetDir: string,
    refreshTarget?: RefreshCallback,
    folderApproval:
      | { overwrite: boolean; skipExisting: boolean; conflictPolicy?: RecursiveConflictPolicy }
      | false = false,
  ) =>
    recursiveFolder(
      localEndpoint(sourcePath),
      { kind: 'remote', status: 'connected', connectionId, protocol, path: targetDir, entries: [] },
      sourcePath,
      joinRemotePath(targetDir, name),
      false,
      refreshTarget,
      folderApproval,
    );

  // Pane-to-pane routing
  const copyLocalFile = async (
    source: string,
    destination: string,
    overwrite: boolean,
    size?: number,
  ): Promise<TransferItemOutcome> => {
    await requireSuccess(api.fsLocal.validateCopy(source, destination), destination);
    const res = await runLocalCopy(source, destination, overwrite, size);
    return outcomeOf(res, 'copied');
  };

  const copyLocalEntry = async (
    sourceDir: string,
    entry: FileEntry,
    targetDir: string,
    approval: BatchApproval,
    overwrites: ReadonlySet<string>,
  ): Promise<TransferItemOutcome> => {
    if (entry.isDirectory) throw new Error('Folders must use the recursive backend operation');
    return copyLocalFile(
      joinLocalPath(sourceDir, entry.name),
      joinLocalPath(targetDir, copyNameOf(approval.copies, entry.name) ?? entry.name),
      overwrites.has(entry.name),
      entry.size,
    );
  };

  /**
   * Runs one item's work and says what it did. A refusal is the item's outcome,
   * not the batch's: the rest of the selection still has to be attempted, and
   * the user still has to be told which names did not make it.
   */
  const runItem = async (
    name: string,
    moving: boolean,
    work: () => Promise<TransferItemOutcome>,
  ): Promise<TransferItemResult> => {
    try {
      const outcome = await work();
      return { name, outcome, sourceRetained: moving && outcome !== 'moved' };
    } catch (error) {
      return {
        name,
        outcome: 'failed',
        sourceRetained: moving,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  /** Runs one item per name, admitting at most `limit` at a time. */
  const runItems = async (
    names: string[],
    limit: number,
    moving: boolean,
    stopped: () => boolean,
    work: (name: string) => Promise<TransferItemOutcome>,
  ): Promise<TransferItemResult[]> => {
    const settled = await mapSettled(
      names,
      limit,
      // After "Stop all" the rest of the selection is not admitted.
      (name) => runItem(name, moving, () => (stopped() ? Promise.resolve('skipped') : work(name))),
      // Every name is attempted: one destination refusing a file says nothing
      // about the next, and the result names both anyway.
      { stopOnError: false },
    );
    return settled.map((item, index) =>
      item.status === 'fulfilled'
        ? item.value
        : { name: names[index] ?? '', outcome: 'failed' as const, sourceRetained: moving },
    );
  };

  const copyEntriesUnchecked = async (
    {
      sourcePane,
      targetPane,
      names,
      targetFolder,
      move,
      refreshSource,
      refreshTarget,
      approval = { names, overwrites: [], copies: {} },
    }: CopyEntriesOptions,
    stopped: () => boolean,
    batchApproved = false,
    overwrites: ReadonlySet<string> = new Set(approval.overwrites),
  ): Promise<TransferItemResult[]> => {
    if (names.length === 0) return [];
    // Every UI entry point already offers only Copy here; this keeps a caller
    // that asks anyway from reaching the copy, let alone a delete.
    if (move && !canMoveBetween(sourcePane, targetPane)) {
      throw new Error(i18n.t('errors.moveBetweenEndpoints'));
    }
    const sourceEntriesByName = new Map(sourcePane.entries.map((entry) => [entry.name, entry]));
    const targetDir = dropDestinationPath(targetPane.kind, targetPane.path, targetFolder);

    const folders = names.filter((name) => sourceEntriesByName.get(name)?.isDirectory);
    // Start the folders alongside the files rather than one after the other:
    // the backend owns network concurrency, and a folder must not hide its
    // siblings. Every group is waited for, including after one of them fails.
    if (folders.length > 0 && names.length > 1) {
      const groups = [
        ...folders.map((name) => [name]),
        names.filter((name) => !sourceEntriesByName.get(name)?.isDirectory),
      ];
      const grouped = await mapWithConcurrency(groups, TRANSFER_ADMISSION_LIMIT, (group) =>
        copyEntriesUnchecked(
          {
            sourcePane,
            targetPane,
            names: group,
            ...(targetFolder === undefined ? {} : { targetFolder }),
            ...(move === undefined ? {} : { move }),
            ...(refreshSource ? { refreshSource } : {}),
            ...(refreshTarget ? { refreshTarget } : {}),
            approval,
          },
          stopped,
          batchApproved,
          overwrites,
        ),
      );
      return grouped.flat();
    }
    const results: TransferItemResult[] = [];
    const skipExistingSet = new Set(approval.skipExisting);
    const canMergeFolders = !(move && sourcePane.kind === 'remote' && targetPane.kind === 'remote');
    for (const name of folders) {
      if (stopped()) {
        results.push({ name, outcome: 'skipped', sourceRetained: !!move });
        continue;
      }
      const sourcePath =
        sourcePane.kind === 'local'
          ? joinLocalPath(sourcePane.path, name)
          : joinRemotePath(sourcePane.path, name);
      const destinationName = copyNameOf(approval.copies, name) ?? name;
      const targetPath =
        targetPane.kind === 'local'
          ? joinLocalPath(targetDir, destinationName)
          : joinRemotePath(targetDir, destinationName);
      const folderApproval = preApprovedFolder(
        name,
        approval,
        overwrites,
        skipExistingSet,
        batchApproved,
        canMergeFolders,
      );
      results.push(
        await runItem(name, !!move, () =>
          recursiveFolder(
            sourcePane,
            targetPane,
            sourcePath,
            targetPath,
            move,
            refreshTarget,
            folderApproval,
          ),
        ),
      );
    }
    if (folders.length > 0) {
      refreshTarget?.();
      if (move) refreshSource?.();
    }
    names = names.filter((name) => !sourceEntriesByName.get(name)?.isDirectory);
    if (names.length === 0) return results;

    if (sourcePane.kind === 'local' && targetPane.kind === 'local') {
      if (move) {
        try {
          results.push(
            ...(await runItems(names, RENDERER_FANOUT_LIMIT, true, stopped, async (name) => {
              if (!sourceEntriesByName.has(name)) return 'skipped';
              const destination = joinLocalPath(
                targetDir,
                copyNameOf(approval.copies, name) ?? name,
              );
              await requireSuccess(
                api.fsLocal.rename(
                  joinLocalPath(sourcePane.path, name),
                  destination,
                  overwrites.has(name),
                ),
                destination,
              );
              return 'moved';
            })),
          );
        } finally {
          refreshSource?.();
          refreshTarget?.();
        }
        return results;
      }
      results.push(
        ...(await runItems(names, RENDERER_FANOUT_LIMIT, false, stopped, async (name) => {
          const entry = sourceEntriesByName.get(name);
          if (!entry) return 'skipped';
          return copyLocalEntry(sourcePane.path, entry, targetDir, approval, overwrites);
        })),
      );
      refreshTarget?.();
      return results;
    }

    if (sourcePane.kind === 'remote' && targetPane.kind === 'remote') {
      results.push(
        ...(await runItems(names, TRANSFER_ADMISSION_LIMIT, !!move, stopped, async (name) => {
          const entry = sourceEntriesByName.get(name);
          if (!entry) return 'skipped';
          if (entry.isDirectory && move) {
            const source = joinRemotePath(sourcePane.path, name);
            const destination = joinRemotePath(targetDir, name);
            await requireSuccess(
              api.transfer.validateRemoteCopy(
                source,
                destination,
                sourcePane.connectionId!,
                targetPane.connectionId!,
                true,
              ),
              destination,
            );
          }
          if (sourcePane.connectionId === targetPane.connectionId && move) {
            const sourceFull = joinRemotePath(sourcePane.path, name);
            const destFull = joinRemotePath(targetDir, copyNameOf(approval.copies, name) ?? name);
            // Native rename lets the server enforce directory identity and
            // aliases without a recursive copy followed by destructive delete.
            await requireSuccess(
              api.session.rename(
                sourcePane.connectionId!,
                sourceFull,
                destFull,
                overwrites.has(name),
              ),
              sourceFull,
            );
            return 'moved';
          }
          const overwrite = preApprovedOverwrite(name, approval, overwrites, batchApproved);
          const copied = await runRemoteCopy(
            sourcePane.connectionId!,
            joinRemotePath(sourcePane.path, name),
            targetPane.connectionId!,
            targetPane.protocol!,
            copyNameOf(approval.copies, name) ?? name,
            targetDir,
            overwrite,
            entry.size,
          );
          return outcomeOf(copied, 'copied');
        })),
      );
      refreshTarget?.();
      if (move) refreshSource?.();
      return results;
    }

    const resumes = new Set(approval.resumes);
    results.push(
      ...(await runItems(names, TRANSFER_ADMISSION_LIMIT, !!move, stopped, async (name) => {
        const entry = sourceEntriesByName.get(name);
        if (!entry) return 'skipped';
        const destinationName = copyNameOf(approval.copies, name) ?? name;
        const overwrite = preApprovedOverwrite(name, approval, overwrites, batchApproved);
        const resumeDownload = overwrites.has(name) ? resumes.has(name) : true;
        const report =
          targetPane.kind === 'remote'
            ? await runUpload(
                targetPane.connectionId!,
                targetPane.protocol!,
                joinLocalPath(sourcePane.path, name),
                destinationName,
                targetDir,
                entry.size,
                overwrite,
                resumes.has(name),
              )
            : await runDownload(
                sourcePane.connectionId!,
                sourcePane.protocol!,
                joinRemotePath(sourcePane.path, name),
                destinationName,
                targetDir,
                resumeDownload,
                overwrite,
                entry.size,
              );
        return outcomeOf(report, 'copied');
      })),
    );
    refreshTarget?.();
    return results;
  };

  // Files dropped from the operating system
  const handleOsDropFilesUnchecked = async (
    stopped: () => boolean,
    targetPane: TransferPane,
    files: OsDropFile[],
    targetFolder?: string | null,
    refreshTarget?: RefreshCallback,
    approval: BatchApproval = { names: [], overwrites: [], copies: {} },
    batchApproved = false,
  ): Promise<TransferItemResult[]> => {
    const targetDir = dropDestinationPath(targetPane.kind, targetPane.path, targetFolder);
    const overwrites = new Set(approval.overwrites);
    const skipExistingSet = new Set(approval.skipExisting);
    const resumes = new Set(approval.resumes);
    const limit = targetPane.kind === 'local' ? RENDERER_FANOUT_LIMIT : TRANSFER_ADMISSION_LIMIT;
    // Duplicate basenames with overwrite target the same destination; serialize
    // writes per destination key so two transfers never race on one target file.
    const destChains = new Map<string, Promise<unknown>>();
    const serializeByDestination = <T>(destKey: string, work: () => Promise<T>): Promise<T> => {
      const previous = destChains.get(destKey) ?? Promise.resolve();
      const next = previous.then(work, work);
      destChains.set(
        destKey,
        next.catch(() => {}),
      );
      return next;
    };
    const settled = await mapSettled(
      files,
      limit,
      (file) => {
        const copyName =
          copyNameOf(approval.copies, file.path) ??
          copyNameOf(approval.copies, file.name) ??
          file.name;
        const destKey = transferNameKey(targetPane.kind, copyName);
        return serializeByDestination(destKey, () =>
          runItem(file.name, false, async () => {
            if (stopped()) return 'skipped';
            const key =
              Object.hasOwn(approval.copies, file.path) ||
              overwrites.has(file.path) ||
              skipExistingSet.has(file.path) ||
              resumes.has(file.path) ||
              Boolean(
                approval.conflictPolicies && Object.hasOwn(approval.conflictPolicies, file.path),
              )
                ? file.path
                : file.name;
            if (targetPane.kind === 'local') {
              const destination = joinLocalPath(targetDir, copyName);
              return file.isDirectory
                ? recursiveFolder(
                    localEndpoint(file.path),
                    localEndpoint(targetDir),
                    file.path,
                    destination,
                    false,
                    refreshTarget,
                    preApprovedFolder(
                      key,
                      approval,
                      overwrites,
                      skipExistingSet,
                      batchApproved,
                      true,
                    ),
                  )
                : copyLocalFile(file.path, destination, overwrites.has(key), file.size);
            }
            if (file.isDirectory) {
              return uploadFolderEntry(
                targetPane.connectionId!,
                targetPane.protocol!,
                file.path,
                copyName,
                targetDir,
                refreshTarget,
                preApprovedFolder(key, approval, overwrites, skipExistingSet, batchApproved, true),
              );
            }
            const overwrite = preApprovedOverwrite(key, approval, overwrites, batchApproved);
            const report = await runUpload(
              targetPane.connectionId!,
              targetPane.protocol!,
              file.path,
              copyName,
              targetDir,
              file.size,
              overwrite,
              resumes.has(key),
            );
            return outcomeOf(report, 'copied');
          }),
        );
      },
      { stopOnError: false },
    );
    refreshTarget?.();
    return settled.map((item, index) =>
      item.status === 'fulfilled'
        ? item.value
        : { name: files[index]?.name ?? '', outcome: 'failed' as const, sourceRetained: false },
    );
  };

  /**
   * Turns a batch into one answer: what each item did, and the one message the
   * user needs about it. An error thrown before any item ran — a Move the
   * policy refuses — is the batch's own failure and is reported as such.
   * Names settled before routing (skipped by the overwrite setting) still
   * count towards the selection the message speaks of.
   */
  const reportOperation = async (
    operation: (stopped: () => boolean) => Promise<TransferItemResult[]>,
    moving = false,
    settled: TransferItemResult[] = [],
  ): Promise<TransferBatchResult> => {
    const batch = beginTransferBatch();
    let result;
    try {
      result = summarizeBatch([...settled, ...(await operation(batch.stopped))], moving);
    } catch (error) {
      result = failedBatch(error instanceof Error ? error.message : String(error), moving);
    } finally {
      batch.end();
    }
    // Queued transfers already aggregate their failures in the live transfer-error
    // banner; report a batch message only for unqueued failures (e.g. policy refusals,
    // native renames) or moves that left original files in place.
    const hasUnqueuedFailure =
      result.items.length === 0 ||
      result.items.some((item) => item.outcome === 'failed' && item.error !== undefined) ||
      (moving && result.sourceRetained);
    if (result.message !== undefined && hasUnqueuedFailure) setErrorMessage(result.message);
    return result;
  };
  const copyEntries = (options: CopyEntriesOptions) =>
    options.names.length === 0
      ? Promise.resolve(emptyBatch())
      : reportOperation(
          (stopped) =>
            copyEntriesUnchecked(
              { ...options, names: options.approval?.names ?? options.names },
              stopped,
              options.approval !== undefined,
            ),
          !!options.move,
          options.settled,
        );
  const handleOsDropFiles: TransferRoutingModel['handleOsDropFiles'] = (
    target,
    files,
    folder,
    refresh,
    approved,
    settled,
  ) =>
    reportOperation(
      (stopped) =>
        handleOsDropFilesUnchecked(
          stopped,
          target,
          files,
          folder,
          refresh,
          approved,
          approved !== undefined,
        ),
      false,
      settled,
    );

  return { copyEntries, handleOsDropFiles };
}
