import { useRef } from 'react';
import { localSeparator } from '../../platform/os.ts';
import { api } from '../../platform/api/index.ts';
import type { RecursiveConflictPolicy } from '../../platform/api/transfers.ts';
import { useTranslation } from 'react-i18next';
import { isolate } from '../../shared/bidi.ts';
import { commandResultError, friendlyError } from '../../shared/errorMessages.ts';
import { dropDestinationPath, joinLocalPath, joinRemotePath } from '../../shared/paths.ts';
import type { CommandResult } from '../../platform/ipcContracts.ts';
import type {
  ConflictFileDetails,
  FileEntry,
  NameConflictAction,
  NameConflictDecision,
  NameConflictKind,
  NameConflictPromptOptions,
} from '../../shared/paneContracts.ts';
import type { OverwriteAction } from '../../shared/settingsDefaults.ts';
import {
  availableCopyName,
  availableCopyNameFromKeys,
  evaluateOverwritePolicy,
  namesMatchForTransfer,
  transferNameKey,
} from './nameConflict.ts';

function resolveOverwriteIfNewerAction(
  sourceDetails: ConflictFileDetails | undefined,
  destinationDetails: ConflictFileDetails | undefined,
): { decision: NameConflictDecision | undefined; uncertainTimestamp: boolean } {
  const evaluation = evaluateOverwritePolicy('overwriteIfNewer', sourceDetails, destinationDetails);
  if (evaluation.decision === 'overwrite') {
    return { decision: { action: 'overwrite' }, uncertainTimestamp: false };
  }
  if (evaluation.decision === 'skip') {
    return { decision: { action: 'skip' }, uncertainTimestamp: false };
  }
  return { decision: undefined, uncertainTimestamp: true };
}

export interface ConflictEndpoint {
  kind: 'local' | 'remote';
  path: string;
  connectionId?: string | null | undefined;
  size?: number | null | undefined;
  modifiedAt?: string | number | null | undefined;
  modifiedAtPrecision?: 'exact' | 'coarse' | null | undefined;
  /** True only when the local file came without a pane listing (e.g. OS drag-and-drop). */
  needsLocalStat?: boolean | undefined;
}
export interface TransferTarget {
  kind: 'local' | 'remote';
  path: string;
  connectionId?: string | null;
  isDirectory?: boolean;
  merge?: boolean;
  transferId?: string | undefined;
  /** Source file details, when known, for side-by-side comparison and "if newer" checks. */
  source?: ConflictEndpoint | undefined;
}
export interface TransferOverwriteOptions {
  overwriteAction?: OverwriteAction;
  confirmOverwrite?: (
    path: string,
    remaining: number,
    options?: NameConflictPromptOptions,
  ) => Promise<NameConflictDecision>;
  /** Called once an entire conflict approval session finishes so the modal closes without flickering between items. */
  onOverwriteSessionEnd?: () => void;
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
  conflictPolicy?: RecursiveConflictPolicy;
  resume?: boolean;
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
export interface BatchSourceContext {
  kind: 'local' | 'remote';
  path?: string | undefined;
  connectionId?: string | null | undefined;
}
export interface BatchApproval {
  names: string[];
  overwrites: string[];
  skipExisting?: string[];
  conflictPolicies?: Record<string, RecursiveConflictPolicy>;
  resumes?: string[];
  copies: Record<string, string>;
}
/** How existing folder-on-folder collisions are resolved in a batch. */
export type BatchFolderConflictMode = 'merge' | 'rename' | 'ignore';
export type BatchSource = Pick<
  FileEntry,
  'name' | 'isDirectory' | 'size' | 'modifiedAt' | 'modifiedAtPrecision' | 'path'
> & { key?: string };
interface OverwriteApprovalModel {
  approveTarget: OverwriteApproval;
  approveBatch: (
    target: BatchTarget,
    targetFolder: string | null | undefined,
    names: string[],
    sources: BatchSource[],
    folderMode?: BatchFolderConflictMode,
    sourceContext?: BatchSourceContext,
  ) => Promise<BatchApproval>;
}

function isSmartPolicy(
  action: OverwriteAction,
): action is 'overwriteIfNewer' | 'overwriteIfNewerOrDifferentSize' {
  return action === 'overwriteIfNewer' || action === 'overwriteIfNewerOrDifferentSize';
}

function splitParentAndName(kind: 'local' | 'remote', fullPath: string): [string, string] {
  const separator = kind === 'local' ? localSeparator() : '/';
  const parts = fullPath.split(separator === '\\' ? /[\\/]/ : /\//);
  const name = parts.pop() || '';
  let parent = parts.join(separator) || '/';
  if (separator === '\\' && /^[a-z]:$/i.test(parent)) parent += separator;
  return [parent, name];
}

function toConflictDetails(endpoint: ConflictEndpoint): ConflictFileDetails {
  const precision =
    endpoint.modifiedAtPrecision ??
    (endpoint.kind === 'local' && endpoint.modifiedAt != null ? 'exact' : undefined);
  return {
    path: endpoint.path,
    ...(endpoint.size !== undefined ? { size: endpoint.size } : {}),
    ...(endpoint.modifiedAt !== undefined ? { modifiedAt: endpoint.modifiedAt } : {}),
    ...(precision !== undefined ? { modifiedAtPrecision: precision } : {}),
  };
}

function hasAnyMetadata(details: ConflictFileDetails | undefined): boolean {
  return Boolean(details && (details.size !== undefined || details.modifiedAt != null));
}

/** Serializes overwrite prompts while each operation retains its own decision. */
export function useOverwriteApproval(
  {
    overwriteAction = 'ask',
    confirmOverwrite,
    onOverwriteSessionEnd,
    onRemoteListingFailed,
  }: TransferOverwriteOptions,
  reportError: (message: string) => unknown,
): OverwriteApprovalModel {
  const { t } = useTranslation();
  const confirmations = useRef<Promise<unknown>>(Promise.resolve());
  const activePromptSessions = useRef(0);
  const promptedInSession = useRef(false);
  const beginPromptSession = () => {
    activePromptSessions.current += 1;
  };
  const endPromptSession = () => {
    activePromptSessions.current = Math.max(0, activePromptSessions.current - 1);
    if (activePromptSessions.current === 0 && promptedInSession.current) {
      promptedInSession.current = false;
      onOverwriteSessionEnd?.();
    }
  };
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

  const enrichFileEndpoint = async (
    endpoint: ConflictEndpoint,
    localListingCache?: Map<string, Promise<Listing>>,
  ): Promise<ConflictFileDetails> => {
    let current = endpoint;
    if (
      current.kind === 'local' &&
      current.needsLocalStat &&
      current.modifiedAt === undefined &&
      current.path &&
      typeof (api.fsLocal as { list?: unknown }).list === 'function'
    ) {
      const [parent, name] = splitParentAndName('local', current.path);
      if (name) {
        let pending = localListingCache?.get(parent);
        if (!pending) {
          pending = api.fsLocal.list(parent);
          localListingCache?.set(parent, pending);
        }
        const listing = await pending.catch(() => null);
        if (listing?.ok) {
          const entry = listing.entries.find((item) => matches('local', item.name, name));
          if (entry && !entry.isDirectory) {
            current = {
              ...current,
              ...(current.size === undefined && entry.size !== undefined
                ? { size: entry.size }
                : {}),
              ...(entry.modifiedAt !== undefined ? { modifiedAt: entry.modifiedAt } : {}),
              modifiedAtPrecision:
                entry.modifiedAtPrecision ?? (entry.modifiedAt != null ? 'exact' : undefined),
            };
          }
        }
      }
    }
    if (
      current.kind === 'remote' &&
      current.connectionId &&
      current.modifiedAtPrecision !== 'exact' &&
      typeof (api.session as { fileMtime?: unknown }).fileMtime === 'function'
    ) {
      const exactMtime = await api.session.fileMtime(current.connectionId, current.path);
      if (exactMtime) {
        current = {
          ...current,
          modifiedAt: exactMtime,
          modifiedAtPrecision: 'exact',
        };
      }
    }
    return toConflictDetails(current);
  };

  const queryResumableBytes = async (
    source: ConflictEndpoint | undefined,
    destination: ConflictEndpoint,
  ): Promise<number | undefined> => {
    if (!source || source.kind === destination.kind) return undefined;
    if (typeof (api.transfer as { checkResumable?: unknown }).checkResumable !== 'function')
      return undefined;
    const expectedSize =
      typeof source.size === 'number' && Number.isFinite(source.size) ? source.size : undefined;
    if (source.kind === 'remote' && destination.kind === 'local' && source.connectionId) {
      const bytes = await api.transfer.checkResumable(
        'download',
        source.connectionId,
        destination.path,
        source.path,
        expectedSize,
      );
      return bytes ?? undefined;
    }
    if (source.kind === 'local' && destination.kind === 'remote' && destination.connectionId) {
      const bytes = await api.transfer.checkResumable(
        'upload',
        destination.connectionId,
        source.path,
        destination.path,
        expectedSize,
      );
      return bytes ?? undefined;
    }
    return undefined;
  };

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
    const [parent, name] = splitParentAndName(target.kind, target.path);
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
      return canMerge
        ? { path: target.path, overwrite: false, skipExisting: true, conflictPolicy: 'skip' }
        : null;
    }
    if (isSmartPolicy(overwriteAction) && isDirectory && canMerge) {
      decrementRemaining();
      return {
        path: target.path,
        overwrite: false,
        skipExisting: false,
        conflictPolicy: overwriteAction,
      };
    }

    let sourceDetails: ConflictFileDetails | undefined;
    let destinationDetails: ConflictFileDetails | undefined;
    const destinationEndpoint: ConflictEndpoint | undefined = !isDirectory
      ? {
          kind: target.kind,
          path: target.path,
          connectionId: target.connectionId,
          ...(exists?.size !== undefined ? { size: exists.size } : {}),
          ...(exists?.modifiedAt !== undefined ? { modifiedAt: exists.modifiedAt } : {}),
          ...(exists?.modifiedAtPrecision !== undefined
            ? { modifiedAtPrecision: exists.modifiedAtPrecision }
            : {}),
        }
      : undefined;
    const ensureTargetDetails = async (force = false) => {
      if (isDirectory || !destinationEndpoint || destinationDetails) return;
      const shouldEnrich =
        force ||
        target.source !== undefined ||
        hasAnyMetadata(toConflictDetails(destinationEndpoint));
      if (!shouldEnrich) return;
      [sourceDetails, destinationDetails] = await Promise.all([
        target.source ? enrichFileEndpoint(target.source) : Promise.resolve(undefined),
        enrichFileEndpoint(destinationEndpoint),
      ]);
    };
    let uncertainTimestamp = false;
    if (!isDirectory && isSmartPolicy(overwriteAction)) {
      await ensureTargetDetails(true);
      const evaluation = evaluateOverwritePolicy(
        overwriteAction,
        sourceDetails,
        destinationDetails,
      );
      if (evaluation.decision === 'overwrite') {
        decrementRemaining();
        return { path: target.path, overwrite: true };
      }
      if (evaluation.decision === 'skip') {
        decrementRemaining();
        return null;
      }
      uncertainTimestamp = Boolean(evaluation.uncertainTimestamp);
    }

    if (!confirmOverwrite) {
      decrementRemaining();
      return null;
    }
    return confirm(async () => {
      decrementRemaining();
      const remaining = batch ? batch.remaining : 0;
      const remainingFolders = batch?.remainingFolders ?? 0;

      const reusableAction = batch?.applyToAll;
      let resolvedDecision: NameConflictDecision | undefined;

      if (reusableAction) {
        if (reusableAction === 'overwrite' && isDirectory && !canMerge) {
          resolvedDecision = undefined;
        } else if (reusableAction === 'overwriteIfNewer') {
          if (isDirectory && canMerge) {
            resolvedDecision = { action: 'overwriteIfNewer' };
          } else if (isDirectory) {
            resolvedDecision = undefined;
          } else {
            await ensureTargetDetails(true);
            const resolved = resolveOverwriteIfNewerAction(sourceDetails, destinationDetails);
            resolvedDecision = resolved.decision;
            uncertainTimestamp = resolved.uncertainTimestamp;
          }
        } else if (reusableAction === 'resume') {
          if (!isDirectory && destinationEndpoint) {
            const bytes = await queryResumableBytes(target.source, destinationEndpoint);
            if (bytes && bytes > 0) resolvedDecision = { action: 'resume' };
          }
        } else {
          resolvedDecision = { action: reusableAction };
        }
      }

      let decision = resolvedDecision;
      if (!decision) {
        await ensureTargetDetails();
        const resumableBytes =
          !isDirectory && destinationEndpoint
            ? await queryResumableBytes(target.source, destinationEndpoint)
            : undefined;
        const folderSource =
          isDirectory && target.source ? { path: target.source.path } : undefined;
        const folderDest = isDirectory && target.source ? { path: target.path } : undefined;
        const promptOptions: NameConflictPromptOptions = {
          ...(isDirectory ? { kind: 'folder' as const } : {}),
          ...(isDirectory && !canMerge ? { allowMerge: false } : {}),
          ...(remainingFolders > 0 ? { remainingIncludesFolders: true } : {}),
          ...(isDirectory && folderSource ? { source: folderSource } : {}),
          ...(isDirectory && folderDest ? { destination: folderDest } : {}),
          ...(!isDirectory && sourceDetails ? { source: sourceDetails } : {}),
          ...(!isDirectory && (sourceDetails || hasAnyMetadata(destinationDetails))
            ? { destination: destinationDetails }
            : {}),
          ...(resumableBytes ? { resumableBytes } : {}),
          ...(uncertainTimestamp ? { uncertainTimestamp: true } : {}),
        };
        beginPromptSession();
        promptedInSession.current = true;
        try {
          decision =
            Object.keys(promptOptions).length > 0
              ? await confirmOverwrite(target.path, remaining, promptOptions)
              : await confirmOverwrite(target.path, remaining);
        } finally {
          if (!batch || batch.remaining === 0) endPromptSession();
          else activePromptSessions.current = Math.max(0, activePromptSessions.current - 1);
        }
      }

      if (batch && decision.applyToAll) batch.applyToAll = decision.action;
      if (decision.action === 'skip') return null;
      if (decision.action === 'mergeSkip') {
        return canMerge
          ? { path: target.path, overwrite: false, skipExisting: true, conflictPolicy: 'skip' }
          : null;
      }
      if (decision.action === 'overwriteIfNewer') {
        if (isDirectory) {
          return canMerge
            ? {
                path: target.path,
                overwrite: false,
                skipExisting: false,
                conflictPolicy: 'overwriteIfNewer',
              }
            : null;
        }
        const evaluation = evaluateOverwritePolicy(
          'overwriteIfNewer',
          sourceDetails,
          destinationDetails,
        );
        return evaluation.decision === 'overwrite' ? { path: target.path, overwrite: true } : null;
      }
      if (decision.action === 'resume') {
        if (isDirectory) return null;
        return { path: target.path, overwrite: true, resume: true };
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
    sourceContext?: BatchSourceContext,
  ) => {
    const sourcesByKey = new Map<string, BatchSource>();
    for (const entry of sources) {
      const key = entry.key ?? entry.name;
      if (!sourcesByKey.has(key)) sourcesByKey.set(key, entry);
    }
    const sourceOf = (itemKey: string) => sourcesByKey.get(itemKey);
    const hasDirectorySource = names.some((itemKey) => sourceOf(itemKey)?.isDirectory);
    const targetDir = dropDestinationPath(target.kind, target.path, targetFolder);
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
        path: targetDir,
      });
      if (!listing.ok) {
        if (target.kind === 'remote' && target.connectionId) {
          onRemoteListingFailed?.(target.connectionId, listing);
        }
        throw new Error(friendlyError(commandResultError(listing)) || 'Cannot list destination');
      }
      entries = listing.entries;
    }
    const occupiedByKey = new Map<string, FileEntry>();
    for (const entry of entries) {
      const key = transferNameKey(target.kind, entry.name);
      if (!occupiedByKey.has(key)) occupiedByKey.set(key, entry);
    }
    const displayNameOf = (itemKey: string) => sourceOf(itemKey)?.name ?? itemKey;
    const kept: string[] = [];
    const takenNames: string[] = [];
    const conflicts: Array<{
      itemKey: string;
      kind: NameConflictKind;
      allowMerge: boolean;
      existing: FileEntry;
    }> = [];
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
            existing: existing!,
          });
        }
      } else if (existing) {
        conflicts.push({ itemKey, kind: 'file', allowMerge: false, existing });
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

    const joinSource = sourceContext?.kind === 'local' ? joinLocalPath : joinRemotePath;
    const joinTarget = target.kind === 'local' ? joinLocalPath : joinRemotePath;
    const localListingCache = new Map<string, Promise<Listing>>();
    const buildSourceEndpoint = (
      itemKey: string,
      displayName: string,
    ): ConflictEndpoint | undefined => {
      const source = sourceOf(itemKey);
      if (!sourceContext && !source?.path) return undefined;
      const kind = sourceContext?.kind ?? 'local';
      const path =
        source?.path ??
        (sourceContext?.path ? joinSource(sourceContext.path, displayName) : displayName);
      const needsLocalStat = kind === 'local' && !sourceContext?.path && Boolean(source?.path);
      return {
        kind,
        path,
        connectionId: sourceContext?.connectionId,
        ...(needsLocalStat ? { needsLocalStat: true } : {}),
        ...(source?.size !== undefined ? { size: source.size } : {}),
        ...(source?.modifiedAt !== undefined ? { modifiedAt: source.modifiedAt } : {}),
        ...(source?.modifiedAtPrecision !== undefined
          ? { modifiedAtPrecision: source.modifiedAtPrecision }
          : {}),
      };
    };
    const buildDestEndpoint = (existing: FileEntry, displayName: string): ConflictEndpoint => ({
      kind: target.kind,
      path: joinTarget(targetDir, existing.name || displayName),
      connectionId: target.connectionId,
      ...(existing.size !== undefined ? { size: existing.size } : {}),
      ...(existing.modifiedAt !== undefined ? { modifiedAt: existing.modifiedAt } : {}),
      ...(existing.modifiedAtPrecision !== undefined
        ? { modifiedAtPrecision: existing.modifiedAtPrecision }
        : {}),
    });

    const conflictSet = new Set(conflicts.map((conflict) => conflict.itemKey));
    const approvedNameSet = new Set(kept.filter((itemKey) => !conflictSet.has(itemKey)));
    const approved: BatchApproval = {
      names: [],
      overwrites: [],
      skipExisting: [],
      copies: {},
    };
    const recordConflictPolicy = (itemKey: string, policy: RecursiveConflictPolicy) => {
      approved.conflictPolicies ??= {};
      approved.conflictPolicies[itemKey] = policy;
    };
    const recordResume = (itemKey: string) => {
      approved.resumes ??= [];
      approved.resumes.push(itemKey);
    };

    // For smart policies ("if newer" / "if newer or different size"), resolve every
    // decisive item upfront so `remaining` counts only conflicts that truly need input.
    const promptQueue: Array<{
      itemKey: string;
      kind: NameConflictKind;
      allowMerge: boolean;
      existing: FileEntry;
      sourceEndpoint?: ConflictEndpoint | undefined;
      destEndpoint?: ConflictEndpoint | undefined;
      sourceDetails?: ConflictFileDetails | undefined;
      destinationDetails?: ConflictFileDetails | undefined;
      uncertainTimestamp?: boolean;
    }> = [];

    if (isSmartPolicy(overwriteAction)) {
      for (const conflict of conflicts) {
        const { itemKey, kind, allowMerge, existing } = conflict;
        if (kind === 'folder') {
          if (allowMerge) {
            approvedNameSet.add(itemKey);
            recordConflictPolicy(itemKey, overwriteAction);
          } else {
            promptQueue.push(conflict);
          }
          continue;
        }
        const displayName = displayNameOf(itemKey);
        const sourceEndpoint = buildSourceEndpoint(itemKey, displayName);
        const destEndpoint = buildDestEndpoint(existing, displayName);
        const [sourceDetails, destinationDetails] = await Promise.all([
          sourceEndpoint
            ? enrichFileEndpoint(sourceEndpoint, localListingCache)
            : Promise.resolve(undefined),
          enrichFileEndpoint(destEndpoint, localListingCache),
        ]);
        const evaluation = evaluateOverwritePolicy(
          overwriteAction,
          sourceDetails,
          destinationDetails,
        );
        if (evaluation.decision === 'overwrite') {
          approvedNameSet.add(itemKey);
          approved.overwrites.push(itemKey);
        } else if (evaluation.decision === 'ask') {
          promptQueue.push({
            ...conflict,
            sourceEndpoint,
            destEndpoint,
            sourceDetails,
            destinationDetails,
            uncertainTimestamp: Boolean(evaluation.uncertainTimestamp),
          });
        }
      }
    } else {
      for (const conflict of conflicts) {
        promptQueue.push(conflict);
      }
    }

    const occupiedKeys = new Set(occupiedByKey.keys());
    let remainingFolders = promptQueue.reduce(
      (count, conflict) => count + (conflict.kind === 'folder' ? 1 : 0),
      0,
    );
    let applyToAll: NameConflictAction | undefined;
    type PrefetchedItem = {
      sourceEndpoint: ConflictEndpoint | undefined;
      destEndpoint: ConflictEndpoint;
      sourceDetails: ConflictFileDetails | undefined;
      destinationDetails: ConflictFileDetails | undefined;
      resumableBytes: number | undefined;
    };
    const prefetched = new Map<number, Promise<PrefetchedItem>>();
    const prefetchFile = (idx: number): Promise<PrefetchedItem> | undefined => {
      const item = promptQueue[idx];
      if (!item || item.kind !== 'file') return undefined;
      const existingPromise = prefetched.get(idx);
      if (existingPromise) return existingPromise;
      const itemName = displayNameOf(item.itemKey);
      const srcEp = item.sourceEndpoint ?? buildSourceEndpoint(item.itemKey, itemName);
      const dstEp = item.destEndpoint ?? buildDestEndpoint(item.existing, itemName);
      const needMeta =
        !item.destinationDetails &&
        (srcEp !== undefined || hasAnyMetadata(toConflictDetails(dstEp)));
      const work = (async (): Promise<PrefetchedItem> => {
        let srcDetails = item.sourceDetails;
        let dstDetails = item.destinationDetails;
        if (needMeta) {
          [srcDetails, dstDetails] = await Promise.all([
            srcEp ? enrichFileEndpoint(srcEp, localListingCache) : Promise.resolve(undefined),
            enrichFileEndpoint(dstEp, localListingCache),
          ]);
        }
        const bytes = await queryResumableBytes(srcEp, dstEp);
        return {
          sourceEndpoint: srcEp,
          destEndpoint: dstEp,
          sourceDetails: srcDetails,
          destinationDetails: dstDetails,
          resumableBytes: bytes,
        };
      })();
      prefetched.set(idx, work);
      return work;
    };

    beginPromptSession();
    try {
      for (const [index, conflict] of promptQueue.entries()) {
        const { itemKey, kind, allowMerge, existing } = conflict;
        if (kind === 'folder') remainingFolders--;
        const displayName = displayNameOf(itemKey);
        const remaining = promptQueue.length - index - 1;

        let sourceEndpoint = conflict.sourceEndpoint;
        let destEndpoint = conflict.destEndpoint;
        let sourceDetails = conflict.sourceDetails;
        let destinationDetails = conflict.destinationDetails;
        const resumableCache: { ready: boolean; bytes: number | undefined } = {
          ready: false,
          bytes: undefined,
        };
        let uncertainTimestamp = Boolean(conflict.uncertainTimestamp);

        const ensureFileDetails = async (force = false) => {
          if (kind !== 'file' || destinationDetails) return;
          const ready = prefetched.get(index);
          if (ready) {
            const loaded = await ready;
            sourceEndpoint = loaded.sourceEndpoint;
            destEndpoint = loaded.destEndpoint;
            sourceDetails = loaded.sourceDetails;
            destinationDetails = loaded.destinationDetails;
            resumableCache.ready = true;
            resumableCache.bytes = loaded.resumableBytes;
            return;
          }
          sourceEndpoint ??= buildSourceEndpoint(itemKey, displayName);
          destEndpoint ??= buildDestEndpoint(existing, displayName);
          const needMetadata =
            force ||
            sourceEndpoint !== undefined ||
            hasAnyMetadata(toConflictDetails(destEndpoint));
          if (!needMetadata) return;
          [sourceDetails, destinationDetails] = await Promise.all([
            sourceEndpoint
              ? enrichFileEndpoint(sourceEndpoint, localListingCache)
              : Promise.resolve(undefined),
            enrichFileEndpoint(destEndpoint, localListingCache),
          ]);
        };

        let resolvedDecision: NameConflictDecision | undefined;
        if (applyToAll) {
          if (applyToAll === 'overwrite' && kind === 'folder' && !allowMerge) {
            resolvedDecision = undefined;
          } else if (applyToAll === 'overwriteIfNewer') {
            if (kind === 'folder' && allowMerge) {
              resolvedDecision = { action: 'overwriteIfNewer' };
            } else if (kind === 'folder') {
              resolvedDecision = undefined;
            } else {
              await ensureFileDetails(true);
              const resolved = resolveOverwriteIfNewerAction(sourceDetails, destinationDetails);
              resolvedDecision = resolved.decision;
              uncertainTimestamp = resolved.uncertainTimestamp;
            }
          } else if (applyToAll === 'resume') {
            if (kind === 'file') {
              sourceEndpoint ??= buildSourceEndpoint(itemKey, displayName);
              destEndpoint ??= buildDestEndpoint(existing, displayName);
              const bytes = resumableCache.ready
                ? resumableCache.bytes
                : await queryResumableBytes(sourceEndpoint, destEndpoint);
              if (bytes && bytes > 0) resolvedDecision = { action: 'resume' };
            }
          } else {
            resolvedDecision = { action: applyToAll };
          }
        }

        let decision = resolvedDecision;
        if (!decision) {
          await ensureFileDetails();
          const resumableBytes =
            kind === 'file' && destEndpoint
              ? resumableCache.ready
                ? resumableCache.bytes
                : await queryResumableBytes(sourceEndpoint, destEndpoint)
              : undefined;
          const folderSourceEndpoint =
            kind === 'folder' ? buildSourceEndpoint(itemKey, displayName) : undefined;
          const folderDestEndpoint =
            kind === 'folder' && folderSourceEndpoint
              ? buildDestEndpoint(existing, displayName)
              : undefined;
          const promptOptions: NameConflictPromptOptions = {
            ...(kind === 'folder' ? { kind } : {}),
            ...(kind === 'folder' && !allowMerge ? { allowMerge: false } : {}),
            ...(remainingFolders > 0 ? { remainingIncludesFolders: true } : {}),
            ...(folderSourceEndpoint ? { source: { path: folderSourceEndpoint.path } } : {}),
            ...(folderDestEndpoint ? { destination: { path: folderDestEndpoint.path } } : {}),
            ...(kind === 'file' && sourceDetails ? { source: sourceDetails } : {}),
            ...(kind === 'file' && (sourceDetails || hasAnyMetadata(destinationDetails))
              ? { destination: destinationDetails }
              : {}),
            ...(resumableBytes ? { resumableBytes } : {}),
            ...(uncertainTimestamp ? { uncertainTimestamp: true } : {}),
          };
          // Warm the immediate next file while the user reads this dialog so switching
          // between sequential conflicts is instant with zero overlay flicker.
          if (remaining > 0 && confirmOverwrite) void prefetchFile(index + 1);
          if (confirmOverwrite) promptedInSession.current = true;
          decision = confirmOverwrite
            ? await confirm(() =>
                Object.keys(promptOptions).length > 0
                  ? confirmOverwrite(displayName, remaining, promptOptions)
                  : confirmOverwrite(displayName, remaining),
              )
            : { action: 'skip' as const };
        }

        if (decision.applyToAll) applyToAll = decision.action;
        if (decision.action === 'skip') continue;
        if (decision.action === 'mergeSkip') {
          if (kind === 'folder' && allowMerge) {
            approvedNameSet.add(itemKey);
            approved.skipExisting!.push(itemKey);
            recordConflictPolicy(itemKey, 'skip');
          }
          continue;
        }
        if (decision.action === 'overwriteIfNewer') {
          if (kind === 'folder') {
            if (allowMerge) {
              approvedNameSet.add(itemKey);
              recordConflictPolicy(itemKey, 'overwriteIfNewer');
            }
            continue;
          }
          const evaluation = evaluateOverwritePolicy(
            'overwriteIfNewer',
            sourceDetails,
            destinationDetails,
          );
          if (evaluation.decision === 'overwrite') {
            approvedNameSet.add(itemKey);
            approved.overwrites.push(itemKey);
          }
          continue;
        }
        if (decision.action === 'resume') {
          if (kind === 'file') {
            approvedNameSet.add(itemKey);
            approved.overwrites.push(itemKey);
            recordResume(itemKey);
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
    } finally {
      endPromptSession();
    }
    approved.names = kept.filter((itemKey) => approvedNameSet.has(itemKey));
    return approved;
  };
  return { approveTarget, approveBatch };
}
