import type { TransferLifecycleModel } from './useTransferLifecycle.ts';
import type { TransferSummary } from './useTransferSummary.ts';
import { useTransferLifecycle } from './useTransferLifecycle.ts';
import { useTransferSummary } from './useTransferSummary.ts';
import { createTransferRouting } from './createTransferRouting.ts';
import type { TransferRoutingModel } from './createTransferRouting.ts';
import { useOverwriteApproval } from './useOverwriteApproval.ts';
import type {
  BatchApproval,
  BatchFolderConflictMode,
  BatchSource,
  BatchSourceContext,
  BatchTarget,
  TransferOverwriteOptions,
} from './useOverwriteApproval.ts';
import { api } from '../../platform/api/index.ts';
import { commandResultError, friendlyError } from '../../shared/errorMessages.ts';
import { dropDestinationPath, joinLocalPath, joinRemotePath } from '../../shared/paths.ts';
import { emptyBatch, failedBatch, summarizeBatch } from './transferBatchResult.ts';
import type { TransferBatchResult, TransferItemResult } from './transferBatchResult.ts';

type CopyEntriesOptions = Omit<
  Parameters<TransferRoutingModel['copyEntries']>[0],
  'approval' | 'settled'
>;

export interface TransfersModel
  extends
    Omit<TransferLifecycleModel, 'runLocalCopy' | 'runRecursive' | 'runRemoteCopy'>,
    TransferSummary {
  copyEntries: (options: CopyEntriesOptions) => Promise<TransferBatchResult>;
  handleOsDropFiles: (
    target: Parameters<TransferRoutingModel['handleOsDropFiles']>[0],
    files: Parameters<TransferRoutingModel['handleOsDropFiles']>[1],
    folder?: string | null,
    refresh?: () => unknown,
  ) => Promise<TransferBatchResult>;
  /** Moves entries into a folder of the same pane using native rename. */
  moveWithinPane: (
    pane: BatchTarget,
    names: string[],
    folder: string,
    refresh: () => unknown,
  ) => Promise<TransferBatchResult>;
}

/** Composes overwrite policy, job lifecycle, pane routing and queue summary. */
export function useTransfers({
  setErrorMessage,
  withdrawErrorMessage,
  overwriteAction = 'ask',
  confirmOverwrite,
  onOverwriteSessionEnd,
  onRemoteListingFailed,
}: TransferOverwriteOptions & {
  setErrorMessage: (message?: string, owner?: string) => unknown;
  /** Takes back a message this transfer showed, once it has gone through. */
  withdrawErrorMessage?: (message: string, owner?: string) => void;
}): TransfersModel {
  const { approveTarget, approveBatch } = useOverwriteApproval(
    {
      overwriteAction,
      ...(confirmOverwrite ? { confirmOverwrite } : {}),
      ...(onOverwriteSessionEnd ? { onOverwriteSessionEnd } : {}),
      ...(onRemoteListingFailed ? { onRemoteListingFailed } : {}),
    },
    setErrorMessage,
  );
  const lifecycle = useTransferLifecycle(
    setErrorMessage,
    approveTarget,
    withdrawErrorMessage,
    onOverwriteSessionEnd,
  );
  const { runLocalCopy, runRecursive, runRemoteCopy, ...commands } = lifecycle;
  const routing = createTransferRouting(lifecycle, approveTarget, overwriteAction, setErrorMessage);
  const summary = useTransferSummary();
  const runBatch = async (
    target: BatchTarget,
    folder: string | null | undefined,
    names: string[],
    sources: BatchSource[],
    // `settled` are the names approval left out; the executor counts them in
    // the batch it reports, so "2 of 12" still says 12 when 2 were skipped.
    execute: (
      approval: BatchApproval,
      settled: TransferItemResult[],
    ) => Promise<TransferBatchResult>,
    moving = false,
    folderMode: BatchFolderConflictMode = 'merge',
    sourceContext?: BatchSourceContext,
  ): Promise<TransferBatchResult> => {
    if (!names.length) return emptyBatch();
    try {
      const approval = await approveBatch(
        target,
        folder,
        names,
        sources,
        folderMode,
        sourceContext,
      );
      const included = new Set(approval.names);
      const sourceNameByKey = new Map(
        sources.map((entry) => [entry.key ?? entry.name, entry.name]),
      );
      const settled = names
        .filter((key) => !included.has(key))
        .map((key) => ({
          name: sourceNameByKey.get(key) ?? key,
          outcome: 'skipped' as const,
          sourceRetained: moving,
        }));
      return approval.names.length
        ? await execute(approval, settled)
        : summarizeBatch(settled, moving);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setErrorMessage(message);
      return failedBatch(message, moving);
    }
  };
  const copyEntries: TransfersModel['copyEntries'] = (options) =>
    runBatch(
      options.targetPane,
      options.targetFolder,
      options.names,
      options.sourcePane.entries,
      (approval, settled) => routing.copyEntries({ ...options, approval, settled }),
      !!options.move,
      options.move && options.sourcePane.kind === 'remote' && options.targetPane.kind === 'remote'
        ? 'rename'
        : 'merge',
      {
        kind: options.sourcePane.kind,
        path: options.sourcePane.path,
        connectionId: options.sourcePane.connectionId,
      },
    );
  const handleOsDropFiles: TransfersModel['handleOsDropFiles'] = (target, files, folder, refresh) =>
    runBatch(
      target,
      folder,
      files.map((file) => file.path),
      files.map((file) => ({ ...file, key: file.path })),
      (approval, settled) => {
        const approvedKeys = new Set(approval.names);
        return routing.handleOsDropFiles(
          target,
          files.filter((file) => approvedKeys.has(file.path)),
          folder,
          refresh,
          approval,
          settled,
        );
      },
      false,
      'merge',
      { kind: 'local' },
    );
  const moveWithinPane: TransfersModel['moveWithinPane'] = (pane, names, folder, refresh) =>
    runBatch(
      pane,
      folder,
      names,
      pane.entries,
      async (approval, settled) => {
        const join = pane.kind === 'local' ? joinLocalPath : joinRemotePath;
        const target = dropDestinationPath(pane.kind, pane.path, folder);
        if (pane.kind === 'remote' && !pane.connectionId)
          throw new Error('Remote pane has no active connection');
        const overwrites = new Set(approval.overwrites);
        const items: TransferItemResult[] = [];
        for (const name of approval.names) {
          const source = join(pane.path, name);
          const destination = join(
            target,
            Object.hasOwn(approval.copies, name) ? approval.copies[name]! : name,
          );
          const overwrite = overwrites.has(name);
          const response =
            pane.kind === 'local'
              ? await api.fsLocal.rename(source, destination, overwrite)
              : await api.session.rename(pane.connectionId!, source, destination, overwrite);
          if (!response.ok)
            setErrorMessage(friendlyError(commandResultError(response)) ?? undefined);
          items.push({
            name,
            outcome: response.ok ? 'moved' : 'failed',
            sourceRetained: !response.ok,
          });
        }
        refresh();
        return summarizeBatch([...settled, ...items], true);
      },
      true,
      'ignore',
      { kind: pane.kind, path: pane.path, connectionId: pane.connectionId },
    );
  return { ...commands, copyEntries, handleOsDropFiles, moveWithinPane, ...summary };
}
