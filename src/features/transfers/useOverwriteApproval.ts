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
} from '../../shared/paneContracts.ts';
import {
  availableCopyName,
  availableCopyNameFromKeys,
  isTransferNameConflict,
  namesMatchForTransfer,
  transferNameKey,
} from './nameConflict.ts';

export interface TransferTarget {
  kind: 'local' | 'remote';
  path: string;
  connectionId?: string | null;
  merge?: boolean;
  transferId?: string | undefined;
}
export interface TransferOverwriteOptions {
  overwriteAction?: 'ask' | 'skip' | 'overwrite';
  confirmOverwrite?: (path: string, remaining: number) => Promise<NameConflictDecision>;
  confirmMerge?: (path: string) => Promise<boolean>;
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
}
export interface BatchOverwriteSession {
  remaining: number;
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
  copies: Record<string, string>;
}
export type BatchSource = Pick<FileEntry, 'name' | 'isDirectory'> & { key?: string };
interface OverwriteApprovalModel {
  approveTarget: OverwriteApproval;
  approveBatch: (
    target: BatchTarget,
    targetFolder: string | null | undefined,
    names: string[],
    sources: BatchSource[],
  ) => Promise<BatchApproval>;
}

/** Serializes overwrite prompts while each operation retains its own decision. */
export function useOverwriteApproval(
  {
    overwriteAction = 'ask',
    confirmOverwrite,
    confirmMerge,
    onRemoteListingFailed,
  }: TransferOverwriteOptions,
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
    if (overwriteAction === 'overwrite') {
      if (batch) batch.remaining = Math.max(0, batch.remaining - 1);
      return { path: target.path, overwrite: true };
    }
    const separator = target.kind === 'local' ? localSeparator() : '/';
    const parts = target.path.split(separator === '\\' ? /[\\/]/ : /\//);
    const name = parts.pop()!;
    let parent = parts.join(separator) || '/';
    if (separator === '\\' && /^[a-z]:$/i.test(parent)) parent += separator;
    const listing = await list({ ...target, path: parent }, batch);
    if (!listing.ok) {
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
    if (target.merge && exists && !exists.isDirectory)
      throw new Error(t('errors.typeConflict', { name: isolate(name) }));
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
      if (batch) batch.remaining = Math.max(0, batch.remaining - 1);
      occupiedNow?.add(destKey);
      return { path: target.path, overwrite: false };
    }
    const ask = target.merge ? confirmMerge : undefined;
    if (target.merge) {
      if (batch) batch.remaining = Math.max(0, batch.remaining - 1);
      if (overwriteAction === 'skip' || !ask) return null;
      return (await confirm(() => ask(target.path)))
        ? { path: target.path, overwrite: true }
        : null;
    }
    if (overwriteAction === 'skip' || !confirmOverwrite) {
      if (batch) batch.remaining = Math.max(0, batch.remaining - 1);
      return null;
    }
    return confirm(async () => {
      const remaining = batch ? Math.max(0, batch.remaining - 1) : 0;
      if (batch) batch.remaining = remaining;
      const decision = batch?.applyToAll
        ? { action: batch.applyToAll }
        : await confirmOverwrite(target.path, remaining);
      if (batch && decision.applyToAll) batch.applyToAll = decision.action;
      if (decision.action === 'skip') return null;
      if (decision.action === 'overwrite') return { path: target.path, overwrite: true };
      const occupied = ensureOccupied();
      const copyName = occupied
        ? availableCopyNameFromKeys(name, occupied, target.kind)
        : availableCopyName(name, listing.entries, target.kind);
      occupied?.add(transferNameKey(target.kind, copyName));
      const join = target.kind === 'local' ? joinLocalPath : joinRemotePath;
      return { path: join(parent, copyName), overwrite: false };
    });
  };
  /** Batch approval keeps folder merges and type collisions distinct from file replacement. */
  const approveBatch = async (
    target: BatchTarget,
    targetFolder: string | null | undefined,
    names: string[],
    sources: BatchSource[],
  ) => {
    let entries = target.entries;
    if (targetFolder) {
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
    const sourcesByKey = new Map<string, BatchSource>();
    for (const entry of sources) {
      const key = entry.key ?? entry.name;
      if (!sourcesByKey.has(key)) sourcesByKey.set(key, entry);
    }
    const occupiedByKey = new Map<string, Pick<FileEntry, 'name' | 'isDirectory'>>();
    for (const entry of entries) {
      const key = transferNameKey(target.kind, entry.name);
      if (!occupiedByKey.has(key)) occupiedByKey.set(key, entry);
    }
    const sourceOf = (itemKey: string) => sourcesByKey.get(itemKey);
    const displayNameOf = (itemKey: string) => sourceOf(itemKey)?.name ?? itemKey;
    const kept: string[] = [];
    const takenNames: string[] = [];
    const conflicts: string[] = [];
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
      if (isTransferNameConflict(source, existing)) {
        conflicts.push(itemKey);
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
    if (!conflicts.length) return { names: kept, overwrites: [], copies: {} };
    if (overwriteAction === 'overwrite') return { names: kept, overwrites: conflicts, copies: {} };
    const conflictSet = new Set(conflicts);
    if (overwriteAction === 'skip')
      return {
        names: kept.filter((itemKey) => !conflictSet.has(itemKey)),
        overwrites: [],
        copies: {},
      };
    const approvedNameSet = new Set(kept.filter((itemKey) => !conflictSet.has(itemKey)));
    const approved: BatchApproval = {
      names: [],
      overwrites: [],
      copies: {},
    };
    const occupiedKeys = new Set(occupiedByKey.keys());
    let applyToAll: NameConflictAction | undefined;
    for (const [index, itemKey] of conflicts.entries()) {
      const displayName = displayNameOf(itemKey);
      const decision = applyToAll
        ? { action: applyToAll }
        : confirmOverwrite
          ? await confirm(() => confirmOverwrite(displayName, conflicts.length - index - 1))
          : { action: 'skip' as const };
      if (decision.applyToAll) applyToAll = decision.action;
      if (decision.action === 'skip') continue;
      approvedNameSet.add(itemKey);
      if (decision.action === 'overwrite') approved.overwrites.push(itemKey);
      else {
        const copyName = availableCopyNameFromKeys(displayName, occupiedKeys, target.kind);
        approved.copies[itemKey] = copyName;
        occupiedKeys.add(transferNameKey(target.kind, copyName));
      }
    }
    approved.names = kept.filter((itemKey) => approvedNameSet.has(itemKey));
    return approved;
  };
  return { approveTarget, approveBatch };
}
