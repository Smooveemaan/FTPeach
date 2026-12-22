import { useCallback, useSyncExternalStore } from 'react';
import { api } from '../../platform/api/index.ts';
import type {
  CommandResult,
  EventSubscription,
  FolderStats,
  FolderStatsProgress,
  FolderStatsResult,
} from '../../platform/ipcContracts.ts';
import { reportAsyncFailure } from '../../shared/asyncFailure.ts';
import type { FriendlyErrorInput } from '../../shared/errorMessages.ts';
import { commandResultError, friendlyError } from '../../shared/errorMessages.ts';
import type { FolderPropertiesTarget, PaneId, PaneKind } from '../../shared/paneContracts.ts';
import { joinLocalPath, joinRemotePath, normalizeLocalPath } from '../../shared/paths.ts';
import type { FolderSizeEntry } from './components/fileListModel.ts';

export interface FolderSizeApi {
  countLocal: (requestId: string, localPath: string) => Promise<FolderStatsResult>;
  cancelLocal: (requestId: string) => Promise<CommandResult>;
  countRemote: (
    requestId: string,
    connectionId: string,
    remotePath: string,
  ) => Promise<FolderStatsResult>;
  cancelRemote: (requestId: string) => Promise<CommandResult>;
  onProgress: EventSubscription<FolderStatsProgress>;
}

export interface FolderSizeSlotMeta {
  kind: PaneKind;
  connectionId: string | null;
  path: string;
  disconnected: boolean;
  refreshedAt: number | null;
}

const MAX_LOCAL_CONCURRENT = 4;
const MAX_REMOTE_CONCURRENT = 2;
/** Leaves headroom below the backend's 16-op limit for Properties dialogs. */
const MAX_GLOBAL_CONCURRENT = 12;

const EMPTY_SIZES: ReadonlyMap<string, FolderSizeEntry> = new Map();

const defaultStatsApi = (): FolderSizeApi => ({
  countLocal: (requestId, localPath) => api.fsLocal.folderStats(requestId, localPath),
  cancelLocal: (requestId) => api.fsLocal.cancelFolderStats(requestId),
  countRemote: (requestId, connectionId, remotePath) =>
    api.session.folderStats(requestId, connectionId, remotePath),
  cancelRemote: (requestId) => api.session.cancelFolderStats(requestId),
  onProgress: (callback) => api.fsLocal.onFolderStatsProgress(callback),
});

interface QueuedJob {
  slotKey: string;
  generation: number;
  name: string;
  kind: PaneKind;
  connectionId: string | null;
  path: string;
  requestId: string;
  cancelled: boolean;
  started: boolean;
  onError?: ((error: FriendlyErrorInput) => unknown) | undefined;
  reportedErrors: Set<string>;
}

interface SlotRecord {
  meta: FolderSizeSlotMeta | null;
  generationKey: string;
  generation: number;
  entries: Map<string, FolderSizeEntry>;
  snapshot: ReadonlyMap<string, FolderSizeEntry>;
  activeCount: number;
  activeByName: Map<string, QueuedJob>;
  queue: QueuedJob[];
  listeners: Set<() => void>;
}

function generationKeyOf(meta: FolderSizeSlotMeta): string {
  return `${meta.kind}:${meta.connectionId ?? ''}:${meta.disconnected ? '0' : '1'}:${meta.path}:${meta.refreshedAt ?? 0}`;
}

function sameFolderPath(kind: PaneKind, a: string, b: string): boolean {
  return kind === 'local' ? normalizeLocalPath(a) === normalizeLocalPath(b) : a === b;
}

function joinFolderPath(kind: PaneKind, parentPath: string, name: string): string {
  return kind === 'local' ? joinLocalPath(parentPath, name) : joinRemotePath(parentPath, name);
}

export function createFolderSizeStore(getApi: () => FolderSizeApi = defaultStatsApi) {
  const slots = new Map<string, SlotRecord>();
  const activeByRequestId = new Map<string, QueuedJob>();
  let progressSub: ReturnType<EventSubscription<FolderStatsProgress>> | null = null;
  let globalActive = 0;

  const getOrCreateSlot = (slotKey: string): SlotRecord => {
    let slot = slots.get(slotKey);
    if (!slot) {
      slot = {
        meta: null,
        generationKey: '',
        generation: 0,
        entries: new Map(),
        snapshot: EMPTY_SIZES,
        activeCount: 0,
        activeByName: new Map(),
        queue: [],
        listeners: new Set(),
      };
      slots.set(slotKey, slot);
    }
    return slot;
  };

  const pruneSlot = (slotKey: string, slot: SlotRecord) => {
    if (
      slot.listeners.size === 0 &&
      slot.activeCount === 0 &&
      slot.queue.length === 0 &&
      slot.entries.size === 0
    ) {
      slots.delete(slotKey);
    }
  };

  const emitSlot = (slot: SlotRecord) => {
    slot.snapshot = slot.entries.size === 0 ? EMPTY_SIZES : new Map(slot.entries);
    slot.listeners.forEach((listener) => listener());
  };

  const maybeReleaseProgressListener = () => {
    if (globalActive > 0 || activeByRequestId.size > 0) return;
    if (!progressSub) return;
    const unsubscribe = progressSub;
    progressSub = null;
    unsubscribe();
  };

  const ensureProgressListener = (): Promise<void> => {
    if (!progressSub) {
      progressSub = getApi().onProgress((progress) => {
        const job = activeByRequestId.get(progress.requestId);
        if (!job || job.cancelled) return;
        const slot = slots.get(job.slotKey);
        if (!slot || slot.generation !== job.generation) return;
        const existing = slot.entries.get(job.name);
        if (
          existing?.status === 'counting' &&
          existing.hasProgress &&
          existing.bytes === progress.totalBytes
        ) {
          return;
        }
        slot.entries.set(job.name, {
          status: 'counting',
          bytes: progress.totalBytes,
          hasProgress: true,
        });
        emitSlot(slot);
      });
    }
    return progressSub.ready.then(
      () => {},
      () => {},
    );
  };

  const cancelJob = (job: QueuedJob) => {
    if (job.cancelled) return;
    job.cancelled = true;
    activeByRequestId.delete(job.requestId);
    if (!job.started) return;
    const statsApi = getApi();
    const call =
      job.kind === 'local'
        ? statsApi.cancelLocal(job.requestId)
        : statsApi.cancelRemote(job.requestId);
    call.catch(reportAsyncFailure);
  };

  const cancelSlotJobs = (slot: SlotRecord, names?: readonly string[]) => {
    const filter = names ? new Set(names) : null;
    let changed = false;

    slot.queue = slot.queue.filter((job) => {
      if (filter && !filter.has(job.name)) return true;
      job.cancelled = true;
      if (slot.entries.get(job.name)?.status === 'counting') {
        slot.entries.delete(job.name);
        changed = true;
      }
      return false;
    });

    for (const [name, job] of [...slot.activeByName.entries()]) {
      if (filter && !filter.has(name)) continue;
      slot.activeByName.delete(name);
      cancelJob(job);
      if (slot.entries.get(name)?.status === 'counting') {
        slot.entries.delete(name);
        changed = true;
      }
    }

    if (!filter && slot.entries.size > 0) {
      slot.entries.clear();
      changed = true;
    }

    if (changed) emitSlot(slot);
    maybeReleaseProgressListener();
  };

  const isJobStale = (slot: SlotRecord, job: QueuedJob) =>
    job.cancelled || slot.generation !== job.generation;

  const runJob = async (slot: SlotRecord, job: QueuedJob) => {
    const statsApi = getApi();
    try {
      await ensureProgressListener();
      if (isJobStale(slot, job)) return;
      job.started = true;
      const result =
        job.kind === 'local'
          ? await statsApi.countLocal(job.requestId, job.path)
          : await statsApi.countRemote(job.requestId, job.connectionId!, job.path);
      if (isJobStale(slot, job)) return;

      if (result.ok && result.stats) {
        slot.entries.set(job.name, { status: 'done', stats: result.stats });
        emitSlot(slot);
      } else if (result.errorCode === 'cancelled') {
        if (slot.entries.delete(job.name)) emitSlot(slot);
      } else {
        const errorInput = commandResultError(result);
        const message = friendlyError(errorInput) ?? '';
        slot.entries.set(job.name, { status: 'error', message });
        emitSlot(slot);
        if (job.onError) {
          const dedupeKey = message || result.errorCode || 'error';
          if (!job.reportedErrors.has(dedupeKey)) {
            job.reportedErrors.add(dedupeKey);
            job.onError(errorInput);
          }
        }
      }
    } catch (caught: unknown) {
      if (isJobStale(slot, job)) return;
      const errorInput: FriendlyErrorInput =
        caught instanceof Error ? caught.message : { code: 'internal' };
      const message = friendlyError(errorInput) ?? '';
      slot.entries.set(job.name, { status: 'error', message });
      emitSlot(slot);
      if (job.onError) {
        const dedupeKey = message || 'internal';
        if (!job.reportedErrors.has(dedupeKey)) {
          job.reportedErrors.add(dedupeKey);
          job.onError(errorInput);
        }
      }
    } finally {
      activeByRequestId.delete(job.requestId);
      if (slot.activeByName.get(job.name) === job) {
        slot.activeByName.delete(job.name);
      }
      slot.activeCount = Math.max(0, slot.activeCount - 1);
      globalActive = Math.max(0, globalActive - 1);
      pruneSlot(job.slotKey, slot);
      pumpAll();
      maybeReleaseProgressListener();
    }
  };

  const pumpAll = () => {
    for (const slot of slots.values()) {
      while (slot.queue.length > 0 && globalActive < MAX_GLOBAL_CONCURRENT) {
        const next = slot.queue[0]!;
        const limit = next.kind === 'local' ? MAX_LOCAL_CONCURRENT : MAX_REMOTE_CONCURRENT;
        if (slot.activeCount >= limit) break;
        slot.queue.shift();
        if (next.cancelled || slot.generation !== next.generation) continue;
        slot.activeCount += 1;
        globalActive += 1;
        slot.activeByName.set(next.name, next);
        activeByRequestId.set(next.requestId, next);
        void runJob(slot, next);
      }
    }
  };

  return {
    syncSlot(slotKey: string, meta: FolderSizeSlotMeta) {
      const slot = getOrCreateSlot(slotKey);
      const nextKey = generationKeyOf(meta);
      slot.meta = meta;
      if (slot.generationKey === nextKey) return;
      slot.generationKey = nextKey;
      slot.generation += 1;
      cancelSlotJobs(slot);
    },

    calculate(
      slotKey: string,
      meta: FolderSizeSlotMeta,
      names: readonly string[],
      onError?: (error: FriendlyErrorInput) => unknown,
    ) {
      if (names.length === 0) return;
      if (meta.kind === 'remote' && (meta.disconnected || !meta.connectionId)) return;
      this.syncSlot(slotKey, meta);
      const slot = getOrCreateSlot(slotKey);
      const reportedErrors = new Set<string>();
      let changed = false;

      for (const name of names) {
        if (slot.entries.get(name)?.status === 'counting') continue;
        slot.entries.set(name, { status: 'counting', bytes: 0, hasProgress: false });
        slot.queue.push({
          slotKey,
          generation: slot.generation,
          name,
          kind: meta.kind,
          connectionId: meta.kind === 'remote' ? meta.connectionId : null,
          path: joinFolderPath(meta.kind, meta.path, name),
          requestId: crypto.randomUUID(),
          cancelled: false,
          started: false,
          onError,
          reportedErrors,
        });
        changed = true;
      }

      if (changed) emitSlot(slot);
      pumpAll();
    },

    cancel(slotKey: string, names?: readonly string[]) {
      const slot = slots.get(slotKey);
      if (!slot) return;
      cancelSlotJobs(slot, names);
      pumpAll();
    },

    clearTab(tabId: string) {
      const prefix = `${tabId}:`;
      for (const [key, slot] of [...slots.entries()]) {
        if (!key.startsWith(prefix)) continue;
        slot.meta = null;
        slot.generationKey = '';
        slot.generation += 1;
        cancelSlotJobs(slot);
        pruneSlot(key, slot);
      }
      pumpAll();
    },

    recordResolved(
      target: Pick<FolderPropertiesTarget, 'kind' | 'name' | 'path' | 'connectionId'>,
      stats: FolderStats,
    ) {
      const targetConnection = target.kind === 'remote' ? (target.connectionId ?? null) : null;
      for (const slot of slots.values()) {
        const meta = slot.meta;
        if (!meta || meta.kind !== target.kind || meta.disconnected) continue;
        const slotConnection = meta.kind === 'remote' ? meta.connectionId : null;
        if (slotConnection !== targetConnection) continue;
        if (
          !sameFolderPath(meta.kind, joinFolderPath(meta.kind, meta.path, target.name), target.path)
        )
          continue;
        cancelSlotJobs(slot, [target.name]);
        slot.entries.set(target.name, { status: 'done', stats });
        emitSlot(slot);
      }
    },

    isAnyCounting(slotKey: string, names: readonly string[]): boolean {
      const slot = slots.get(slotKey);
      if (!slot) return false;
      return names.some((name) => slot.entries.get(name)?.status === 'counting');
    },

    getSnapshot(
      slotKey: string,
      expectedMeta?: FolderSizeSlotMeta,
    ): ReadonlyMap<string, FolderSizeEntry> {
      const slot = slots.get(slotKey);
      if (!slot) return EMPTY_SIZES;
      if (expectedMeta && slot.generationKey !== generationKeyOf(expectedMeta)) return EMPTY_SIZES;
      return slot.snapshot;
    },

    subscribe(slotKey: string, listener: () => void): () => void {
      const slot = getOrCreateSlot(slotKey);
      slot.listeners.add(listener);
      return () => {
        slot.listeners.delete(listener);
        pruneSlot(slotKey, slot);
      };
    },

    resetForTests() {
      for (const slot of slots.values()) {
        slot.generation += 1;
        cancelSlotJobs(slot);
      }
      slots.clear();
      activeByRequestId.clear();
      globalActive = 0;
      if (progressSub) {
        progressSub();
        progressSub = null;
      }
    },
  };
}

export const folderSizeStore = createFolderSizeStore();

export function folderSizeSlotKey(tabId: string, side: PaneId): string {
  return `${tabId}:${side}`;
}

export function usePaneFolderSizes(
  slotKey: string,
  expectedMeta?: FolderSizeSlotMeta,
): ReadonlyMap<string, FolderSizeEntry> {
  const subscribe = useCallback(
    (listener: () => void) => folderSizeStore.subscribe(slotKey, listener),
    [slotKey],
  );
  const getSnapshot = useCallback(
    () => folderSizeStore.getSnapshot(slotKey, expectedMeta),
    [slotKey, expectedMeta],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_SIZES);
}
