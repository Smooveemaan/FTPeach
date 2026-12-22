import { useRef } from 'react';
import { localSeparator } from '../../platform/os.ts';
import { api } from '../../platform/api/index.ts';
import { useTranslation } from 'react-i18next';
import { isolate } from '../../shared/bidi.ts';
import { commandResultError, friendlyError } from '../../shared/errorMessages.ts';
import { dropDestinationPath, joinLocalPath, joinRemotePath } from '../../shared/paths.ts';
import type { CommandResult } from '../../platform/ipcContracts.ts';
import type {
  FileEntry,
  NameConflictAction,
  NameConflictDecision,
  NameConflictKind,
  NameConflictPromptOptions,
} from '../../shared/paneContracts.ts';
import {
  availableCopyName,
  availableCopyNameFromKeys,
  namesMatchForTransfer,
  transferNameKey,
} from './nameConflict.ts';

export interface TransferTarget {
  kind: 'local' | 'remote';
  path: string;
  connectionId?: string | null;
  isDirectory?: boolean;
  merge?: boolean;
  transferId?: string | undefined;
}
export interface TransferOverwriteOptions {
  overwriteAction?: 'ask' | 'skip' | 'overwrite';
  confirmOverwrite?: (
    path: string,
    remaining: number,
    options?: NameConflictPromptOptions,
  ) => Promise<NameConflictDecision>;
  /** Called when a remote directory listing before a transfer/retry fails. */
  onRemoteListingFailed?:
    | ((
        connectionId: string,
        result: CommandResult,
        excludeTransferIds?: string | ReadonlySet<string>,
      ) => void)
    | undefined;
}
export interface TargetApproval {
  path: string;
  overwrite: boolean;
  skipExisting?: boolean;
}
export interface BatchOverwriteSession {
  remaining: number;
  remainingFolders?: number;
  applyToAll?: NameConflictAction;
  occupiedByParent: Map<string, Set<string>>;
  /** Directory listings reused across all items in the same retry batch. */
  listingsByParent?: Map<string, Promise<Awaited<ReturnType<typeof api.session.list>>>>;
  /** Transfer rows belonging to this batch, excluded when checking other active transfers. */
  transferIds?: ReadonlySet<string>;
}
export type OverwriteApproval = (
  target: TransferTarget,
  batch?: BatchOverwriteSession,
) => Promise<TargetApproval | null>;
export interface BatchTarget extends TransferTarget {
  entries: FileEntry[];
}
export interface BatchApproval {
  names: string[];
  overwrites: string[];
  skipExisting?: string[];
  copies: Record<string, string>;
}
/** How existing folder-on-folder collisions are resolved in a batch. */
export type BatchFolderConflictMode = 'merge' | 'rename' | 'ignore';
export type BatchSource = Pick<FileEntry, 'name' | 'isDirectory'> & { key?: string };
interface OverwriteApprovalModel {
  approveTarget: OverwriteApproval;
  approveBatch: (
    target: BatchTarget,
    targetFolder: string | null | undefined,
    names: string[],
    sources: BatchSource[],
    folderMode?: BatchFolderConflictMode,
  ) => Promise<BatchApproval>;
}

/** Serializes overwrite prompts while each operation retains its own decision. */
export function useOverwriteApproval(
  { overwriteAction = 'ask', confirmOverwrite, onRemoteListingFailed }: TransferOverwriteOptions,
  reportError: (message: string) => unknown,
): OverwriteApprovalModel {
  const { t } = useTranslation();
  const confirmations = useRef<Promise<unknown>>(Promise.resolve());
  type Listing = Awaited<ReturnType<typeof api.session.list>>;
  const pendingListings = useRef(new Map<string, Promise<Listing>>());
  const listUncached = (target: TransferTarget, key: string) => {
    let pending = pendingListings.current.get(key);
    if (!pending) {
      // Share only an in-flight lookup. A later operation must see fresh
      // directory contents, including files written by this transfer batch.
      pending = (
        target.kind === 'local'
          ? api.fsLocal.list(target.path)
          : api.session.list(target.connectionId!, target.path)
      ).finally(() => pendingListings.current.delete(key));
      pendingListings.current.set(key, pending);
    }
    return pending;
  };
  const list = (target: TransferTarget, batch?: BatchOverwriteSession) => {
    if (target.kind === 'remote' && !target.connectionId)
      throw new Error('Remote pane has no active connection');
    const key = JSON.stringify([target.kind, target.connectionId ?? null, target.path]);
    if (batch) {
      batch.listingsByParent ??= new Map();
      let cached = batch.listingsByParent.get(key);
      if (!cached) {
        cached = listUncached(target, key);
        batch.listingsByParent.set(key, cached);
      }
      return cached;
    }
    return listUncached(target, key);
  };
  const confirm = <T>(ask: () => Promise<T>) => {
    const decision = confirmations.current.then(ask);
    // One failed question must not block the questions queued behind it.
    confirmations.current = decision.catch(() => {});
    return decision;
  };
  const matches = namesMatchForTransfer;
  const approveTarget: OverwriteApproval = async (target, batch) => {
    const isDirectory = Boolean(target.isDirectory || target.merge);
    const canMerge = Boolean(target.merge);
    const decrementRemaining = () => {
      if (!batch) return;
      batch.remaining = Math.max(0, batch.remaining - 1);
      if (isDirectory && batch.remainingFolders !== undefined) {
        batch.remainingFolders = Math.max(0, batch.remainingFolders - 1);
      }
    };
    if (overwriteAction === 'overwrite' && !(isDirectory && !canMerge)) {
      decrementRemaining();
      return { path: target.path, overwrite: true };
    }
    const separator = target.kind === 'local' ? localSeparator() : '/';
    const parts = target.path.split(separator === '\\' ? /[\\/]/ : /\//);
    const name = parts.pop()!;
    let parent = parts.join(separator) || '/';
    if (separator === '\\' && /^[a-z]:$/i.test(parent)) parent += separator;
    const listing = await list({ ...target, path: parent }, batch);
    if (!listing.ok) {
      decrementRemaining();
      if (target.kind === 'remote' && target.connectionId) {
        onRemoteListingFailed?.(
          target.connectionId,
          listing,
          batch?.transferIds ?? target.transferId,
        );
      }
      throw new Error(friendlyError(commandResultError(listing)) || 'Cannot check destination');
    }
    const exists = listing.entries.find((entry) => matches(target.kind, entry.name, name));
    if (isDirectory && exists && !exists.isDirectory) {
      decrementRemaining();
      throw new Error(t('errors.typeConflict', { name: isolate(name) }));
    }
    const parentKey = JSON.stringify([target.kind, target.connectionId ?? null, parent]);
    const destKey = transferNameKey(target.kind, name);
    const ensureOccupied = () => {
      if (!batch) return null;
      let occupied = batch.occupiedByParent.get(parentKey);
      if (!occupied) {
        occupied = new Set(
          listing.entries.map((entry) => transferNameKey(target.kind, entry.name)),
        );
        batch.occupiedByParent.set(parentKey, occupied);
      }
      return occupied;
    };
    const occupiedNow = ensureOccupied();
    // A free name needs no permission: every backend commits without
    // replacing, so a file that appears there meanwhile is refused, not lost.
    if (!exists && !occupiedNow?.has(destKey)) {
      decrementRemaining();
      occupiedNow?.add(destKey);
      return { path: target.path, overwrite: false };
    }
    if (overwriteAction === 'overwrite') {
      // Native remote folder rename cannot merge and must never wipe an existing folder.
      decrementRemaining();
      return null;
    }
    if (overwriteAction === 'skip') {
      decrementRemaining();
      return canMerge ? { path: target.path, overwrite: false, skipExisting: true } : null;
    }
    if (!confirmOverwrite) {
      decrementRemaining();
      return null;
    }
    return confirm(async () => {
      decrementRemaining();
      const remaining = batch ? batch.remaining : 0;
      const remainingFolders = batch?.remainingFolders ?? 0;
      const promptOptions: NameConflictPromptOptions | undefined =
        isDirectory || remainingFolders > 0
          ? {
              ...(isDirectory ? { kind: 'folder' as const } : {}),
              ...(isDirectory && !canMerge ? { allowMerge: false } : {}),
              ...(remainingFolders > 0 ? { remainingIncludesFolders: true } : {}),
            }
          : undefined;
      // An earlier file "Overwrite" consent never authorizes recursively wiping a
      // non-mergeable remote folder via native rename; ask explicitly instead.
      const reusableApplyToAll =
        batch?.applyToAll && !(isDirectory && !canMerge && batch.applyToAll === 'overwrite')
          ? batch.applyToAll
          : undefined;
      const decision = reusableApplyToAll
        ? { action: reusableApplyToAll }
        : promptOptions
          ? await confirmOverwrite(target.path, remaining, promptOptions)
          : await confirmOverwrite(target.path, remaining);
      if (batch && decision.applyToAll) batch.applyToAll = decision.action;
      if (decision.action === 'skip') return null;
      if (decision.action === 'mergeSkip') {
        return canMerge ? { path: target.path, overwrite: false, skipExisting: true } : null;
      }
      if (decision.action === 'overwrite') {
        if (isDirectory && !canMerge) return null;
        return { path: target.path, overwrite: true };
      }
      const occupied = ensureOccupied();
      const copyName = occupied
        ? availableCopyNameFromKeys(name, occupied, target.kind, undefined, isDirectory)
        : availableCopyName(name, listing.entries, target.kind, undefined, isDirectory);
      occupied?.add(transferNameKey(target.kind, copyName));
      const join = target.kind === 'local' ? joinLocalPath : joinRemotePath;
      return { path: join(parent, copyName), overwrite: false };
    });
  };
  /** Batch approval resolves both file and folder conflicts upfront before starting transfers. */
  const approveBatch = async (
    target: BatchTarget,
    targetFolder: string | null | undefined,
    names: string[],
    sources: BatchSource[],
    folderMode: BatchFolderConflictMode = 'merge',
  ) => {
    const sourcesByKey = new Map<string, BatchSource>();
    for (const entry of sources) {
      const key = entry.key ?? entry.name;
      if (!sourcesByKey.has(key)) sourcesByKey.set(key, entry);
    }
    const sourceOf = (itemKey: string) => sourcesByKey.get(itemKey);
    const hasDirectorySource = names.some((itemKey) => sourceOf(itemKey)?.isDirectory);
    let entries = target.entries;
    // Always fetch a live listing for subfolder drops and for batches that include
    // directories: recursive walks reuse an existing root directory instead of
    // refusing it atomically like single files do, so a stale pane cache would
    // silently merge folders without consent.
    if (
      targetFolder ||
      (hasDirectorySource &&
        folderMode !== 'ignore' &&
        (overwriteAction !== 'overwrite' || folderMode === 'rename'))
    ) {
      const listing = await list({
        ...target,
        path: dropDestinationPath(target.kind, target.path, targetFolder),
      });
      if (!listing.ok) {
        if (target.kind === 'remote' && target.connectionId) {
          onRemoteListingFailed?.(target.connectionId, listing);
        }
        throw new Error(friendlyError(commandResultError(listing)) || 'Cannot list destination');
      }
      entries = listing.entries;
    }
    const occupiedByKey = new Map<string, Pick<FileEntry, 'name' | 'isDirectory'>>();
    for (const entry of entries) {
      const key = transferNameKey(target.kind, entry.name);
      if (!occupiedByKey.has(key)) occupiedByKey.set(key, entry);
    }
    const displayNameOf = (itemKey: string) => sourceOf(itemKey)?.name ?? itemKey;
    const kept: string[] = [];
    const takenNames: string[] = [];
    const conflicts: Array<{ itemKey: string; kind: NameConflictKind; allowMerge: boolean }> = [];
    for (const itemKey of names) {
      const source = sourceOf(itemKey);
      const displayName = source?.name ?? itemKey;
      const destKey = transferNameKey(target.kind, displayName);
      const existing = occupiedByKey.get(destKey);
      if (source && existing && source.isDirectory !== existing.isDirectory) {
        takenNames.push(displayName);
        continue;
      }
      kept.push(itemKey);
      const bothDirs = Boolean(source?.isDirectory && existing?.isDirectory);
      if (bothDirs) {
        if (folderMode !== 'ignore') {
          conflicts.push({
            itemKey,
            kind: 'folder',
            allowMerge: folderMode === 'merge',
          });
        }
      } else if (existing) {
        conflicts.push({ itemKey, kind: 'file', allowMerge: false });
      } else {
        occupiedByKey.set(destKey, {
          name: displayName,
          isDirectory: source?.isDirectory ?? false,
        });
      }
    }
    if (takenNames.length) {
      reportError(t('errors.typeConflict', { name: takenNames.map(isolate).join(', ') }));
    }
    if (!conflicts.length) return { names: kept, overwrites: [], skipExisting: [], copies: {} };
    if (overwriteAction === 'overwrite') {
      const unmergeableFolders = new Set(
        conflicts
          .filter((conflict) => conflict.kind === 'folder' && !conflict.allowMerge)
          .map((conflict) => conflict.itemKey),
      );
      return {
        names: kept.filter((itemKey) => !unmergeableFolders.has(itemKey)),
        overwrites: conflicts
          .filter((conflict) => !unmergeableFolders.has(conflict.itemKey))
          .map((conflict) => conflict.itemKey),
        skipExisting: [],
        copies: {},
      };
    }
    if (overwriteAction === 'skip') {
      const skippedItems = new Set(
        conflicts
          .filter((conflict) => conflict.kind === 'file' || !conflict.allowMerge)
          .map((conflict) => conflict.itemKey),
      );
      return {
        names: kept.filter((itemKey) => !skippedItems.has(itemKey)),
        overwrites: [],
        skipExisting: conflicts
          .filter((conflict) => conflict.kind === 'folder' && conflict.allowMerge)
          .map((conflict) => conflict.itemKey),
        copies: {},
      };
    }
    const conflictSet = new Set(conflicts.map((conflict) => conflict.itemKey));
    const approvedNameSet = new Set(kept.filter((itemKey) => !conflictSet.has(itemKey)));
    const approved: BatchApproval = {
      names: [],
      overwrites: [],
      skipExisting: [],
      copies: {},
    };
    const occupiedKeys = new Set(occupiedByKey.keys());
    let remainingFolders = conflicts.reduce(
      (count, conflict) => count + (conflict.kind === 'folder' ? 1 : 0),
      0,
    );
    let applyToAll: NameConflictAction | undefined;
    for (const [index, conflict] of conflicts.entries()) {
      const { itemKey, kind, allowMerge } = conflict;
      if (kind === 'folder') remainingFolders--;
      const displayName = displayNameOf(itemKey);
      const remaining = conflicts.length - index - 1;
      const promptOptions: NameConflictPromptOptions | undefined =
        kind === 'folder' || remainingFolders > 0
          ? {
              ...(kind === 'folder' ? { kind } : {}),
              ...(kind === 'folder' && !allowMerge ? { allowMerge: false } : {}),
              ...(remainingFolders > 0 ? { remainingIncludesFolders: true } : {}),
            }
          : undefined;
      const reusableApplyToAll =
        applyToAll && !(kind === 'folder' && !allowMerge && applyToAll === 'overwrite')
          ? applyToAll
          : undefined;
      const decision = reusableApplyToAll
        ? { action: reusableApplyToAll }
        : confirmOverwrite
          ? await confirm(() =>
              promptOptions
                ? confirmOverwrite(displayName, remaining, promptOptions)
                : confirmOverwrite(displayName, remaining),
            )
          : { action: 'skip' as const };
      if (decision.applyToAll) applyToAll = decision.action;
      if (decision.action === 'skip') continue;
      if (decision.action === 'mergeSkip') {
        if (kind === 'folder' && allowMerge) {
          approvedNameSet.add(itemKey);
          approved.skipExisting!.push(itemKey);
        }
        continue;
      }
      if (decision.action === 'overwrite') {
        if (kind === 'folder' && !allowMerge) continue;
        approvedNameSet.add(itemKey);
        approved.overwrites.push(itemKey);
      } else {
        approvedNameSet.add(itemKey);
        const copyName = availableCopyNameFromKeys(
          displayName,
          occupiedKeys,
          target.kind,
          undefined,
          sourceOf(itemKey)?.isDirectory ?? false,
        );
        approved.copies[itemKey] = copyName;
        occupiedKeys.add(transferNameKey(target.kind, copyName));
      }
    }
    approved.names = kept.filter((itemKey) => approvedNameSet.has(itemKey));
    return approved;
  };
  return { approveTarget, approveBatch };
}
