import type { SiteProtocol } from '../../shared/siteContracts.ts';
import type { RecursiveIntent } from '../../platform/api/transfers.ts';
import type { FolderFile } from '../../platform/ipcContracts.ts';
import { normalizeLocalPath } from '../../shared/paths.ts';

export type TransferStatus =
  'cancelling' | 'queued' | 'progress' | 'paused' | 'stopped' | 'done' | 'error';
interface TransferBase {
  id: string;
  attemptId?: string;
  name: string;
  status: TransferStatus;
  bytes: number;
  total?: number | undefined;
  /** What a folder walk last reported putting in place on its target. */
  landed?: number | undefined;
  /** The file a folder walk last said it is on. */
  currentFile?: FolderFile | undefined;
  /** The files a folder walk delivered, which the end-of-queue notification
   * counts in place of the row. */
  files?: number | undefined;
  startedAt: number;
  /** Epoch milliseconds when the row entered a terminal state (`done`, `error`, `stopped`). */
  finishedAt?: number | undefined;
  /** Dispatched to a worker connection, waiting for the server before the first byte moves. */
  waiting?: boolean | undefined;
  /** The overwrite answer the transfer ran under, reused when a pause resumes. */
  overwrite?: boolean | undefined;
  errorMessage?: string | undefined;
  // Widened to `string` on purpose, and not narrowed to `CommandErrorCode`:
  // this field arrives across the IPC boundary, where the backend can send a
  // code this build does not know about. Consumers must handle that.
  errorCode?: string | undefined;
}
export type TransferRow = TransferBase &
  (
    | {
        direction: 'recursive';
        dragOut?: false;
        intent: RecursiveIntent;
        /** The remote target's protocol, which decides whether a pause can carry on. */
        targetProtocol?: SiteProtocol | undefined;
      }
    | {
        direction: 'local';
        dragOut?: false;
        localFile: string;
        localTarget: string;
      }
    | {
        direction: 'up';
        protocol: SiteProtocol;
        dragOut?: false;
        connectionId: string;
        localFile: string;
        remoteTarget: string;
      }
    | {
        direction: 'down';
        protocol: SiteProtocol;
        dragOut?: false;
        connectionId: string;
        remoteFile: string;
        localTarget: string;
      }
    | {
        direction: 'copy';
        protocol: SiteProtocol;
        dragOut?: false;
        sourceConnectionId: string;
        targetConnectionId: string;
        sourcePath: string;
        remoteTarget: string;
      }
    | {
        direction: 'down';
        protocol: SiteProtocol;
        /** Native drag-out; destination is known on macOS (`localTarget`), unknown on Windows/Linux. */
        dragOut: true;
        isDirectory?: boolean | undefined;
        connectionId: string;
        remoteFile: string;
        localTarget?: string | undefined;
      }
  );
export type TransferInput = TransferRow extends infer Row
  ? Row extends TransferRow
    ? Omit<Row, 'id' | 'bytes' | 'status' | 'startedAt'>
    : never
  : never;
export type TransferState = Record<string, TransferRow>;
export type TransferStoreUpdater = TransferState | ((state: TransferState) => TransferState);

let state: TransferState = {};
let exposed = false;
const listeners = new Set<() => void>();
const structureListeners = new Set<() => void>();
const rowListeners = new Map<string, Set<() => void>>();
const progressIds = new Set<string>();
/** Rows belonging to the active/paused run so completed files stay counted until the batch ends. */
const batchRowIds = new Set<string>();
/** Completed rows from the active batch already evicted by retention so long batches stay monotonic. */
let evictedBatchProgress = { count: 0, bytes: 0 };
let revision = 0;
let structureRevision = 0;
let idsCache: { revision: number; ids: string[] } | undefined;
let publishTimer: ReturnType<typeof setTimeout> | undefined;
const pendingRows = new Set<string>();
let structurePending = false;
const counts = {
  total: 0,
  active: 0,
  cancelling: 0,
  paused: 0,
  pausable: 0,
  nonPausableWebdav: 0,
  completed: 0,
  done: 0,
  errored: 0,
  failed: 0,
  retryable: 0,
};
/**
 * Selections still admitting their items. A big selection admits a few dozen
 * transfers at a time, and native drag-out streams files sequentially, so the
 * queue can sit empty between two items while the selection itself is far from
 * done. Each open batch tracks whether it has seen a row enter an active state
 * so an empty batch (e.g. a cancelled prompt) never keeps `hasActiveTransfers`
 * stuck `true` after an unrelated active batch ends.
 */
const openBatchStates = new Set<{ active: boolean }>();
function hasActiveOpenBatch(): boolean {
  for (const batch of openBatchStates) {
    if (batch.active) return true;
  }
  return false;
}
/** Bumped by "Stop all": a selection that began before it admits nothing more. */
let stopGeneration = 0;
/** Monotonic count of rows that transitioned to `done` during this session. */
let succeededTransitions = 0;
export interface TransferSummary {
  transfersEmpty: boolean;
  hasCompletedTransfers: boolean;
  hasFailedTransfers: boolean;
  hasActiveTransfers: boolean;
  activeTransfersCount: number;
  hasPausableTransfers: boolean;
  pauseUnsupportedByWebdav: boolean;
  hasPausedTransfers: boolean;
  pausedTransfersCount: number;
  canResumeAllTransfers: boolean;
  hasRetryableTransfers: boolean;
  retryableTransfersCount: number;
  succeededTransfersCount: number;
}
let summary: TransferSummary = makeSummary();
const activeConnectionCounts = new Map<string, number>();
let activeConnectionIdsSnapshot: ReadonlySet<string> = new Set();

function refreshActiveConnectionIds(): void {
  if (
    activeConnectionCounts.size === activeConnectionIdsSnapshot.size &&
    [...activeConnectionCounts.keys()].every((id) => activeConnectionIdsSnapshot.has(id))
  ) {
    return;
  }
  activeConnectionIdsSnapshot = new Set(activeConnectionCounts.keys());
}

export const getActiveTransferConnectionIds = (): ReadonlySet<string> =>
  activeConnectionIdsSnapshot;

function makeSummary(): TransferSummary {
  return {
    transfersEmpty: counts.total === 0,
    hasCompletedTransfers: counts.completed > 0,
    hasFailedTransfers: counts.errored > 0,
    hasActiveTransfers: counts.active > 0 || hasActiveOpenBatch(),
    activeTransfersCount: counts.active,
    hasPausableTransfers: counts.pausable > 0,
    pauseUnsupportedByWebdav:
      counts.active > 0 && counts.pausable === 0 && counts.nonPausableWebdav === counts.active,
    hasPausedTransfers: counts.paused > 0,
    pausedTransfersCount: counts.paused,
    // Resume-all takes the shared pause button over as soon as nothing still
    // running can be paused, even while such transfers carry on: a WebDAV
    // upload beside the paused rows must not lock them out of resuming. A
    // pause still winding down holds it back, since resume-all would skip that
    // row and leave it to land paused on its own afterwards.
    canResumeAllTransfers: counts.paused > 0 && counts.pausable === 0 && counts.cancelling === 0,
    hasRetryableTransfers: counts.retryable > 0,
    retryableTransfersCount: counts.retryable,
    succeededTransfersCount: succeededTransitions,
  };
}
const isFinished = (row: TransferRow | undefined): boolean =>
  !!row && ['done', 'error', 'stopped'].includes(row.status);
/** When each finished row finished, by a running count. */
const finishOrder = new Map<string, number>();
let finishCount = 0;
function isActive(row: TransferRow): boolean {
  return ['queued', 'progress', 'cancelling'].includes(row.status);
}
function countRow(row: TransferRow, delta: number): void {
  counts.total += delta;
  if (isActive(row)) {
    counts.active += delta;
    for (const id of transferConnectionIds(row)) {
      const nextCount = (activeConnectionCounts.get(id) ?? 0) + delta;
      if (nextCount > 0) activeConnectionCounts.set(id, nextCount);
      else activeConnectionCounts.delete(id);
    }
  }
  if (row.status === 'cancelling') counts.cancelling += delta;
  if (row.status === 'paused') counts.paused += delta;
  if (['queued', 'progress'].includes(row.status) && canPauseTransfer(row))
    counts.pausable += delta;
  if (['queued', 'progress'].includes(row.status) && isNonPausableWebdavUpload(row))
    counts.nonPausableWebdav += delta;
  if (row.status === 'done' || row.status === 'stopped') counts.completed += delta;
  if (row.status === 'done') counts.done += delta;
  if (row.status === 'error') counts.errored += delta;
  if (row.status === 'error' || row.status === 'stopped') counts.failed += delta;
  if (['error', 'stopped'].includes(row.status) && canRetryTransfer(row)) counts.retryable += delta;
}
function refreshSummary(): void {
  refreshActiveConnectionIds();
  const next = makeSummary();
  if (
    Object.keys(next).some(
      (key) => next[key as keyof TransferSummary] !== summary[key as keyof TransferSummary],
    )
  )
    summary = next;
}
export const getTransferSummarySnapshot = (): TransferSummary => summary;
export const getTransferRevision = (): number => revision;
export const getTransferStructureRevision = (): number => structureRevision;
export const getTransferRow = (id: string): TransferRow | undefined => state[id];
export const getProgressTransferIds = (): ReadonlySet<string> => progressIds;
export const getBatchTransferIds = (): ReadonlySet<string> => batchRowIds;
/** Iterates active/paused/current-batch rows without exposing or cloning the full store snapshot. */
export function* iterBatchTransferRows(): Iterable<TransferRow> {
  for (const id of batchRowIds) {
    const row = state[id];
    if (row) yield row;
  }
}
export const getEvictedBatchProgress = (): Readonly<{ count: number; bytes: number }> =>
  evictedBatchProgress;
export const hasActiveOpenTransferBatch = (): boolean => hasActiveOpenBatch();
export function getTransferIds(): readonly string[] {
  if (idsCache?.revision !== structureRevision)
    idsCache = { revision: structureRevision, ids: Object.keys(state) };
  return idsCache.ids;
}
export function subscribeTransferStructure(listener: () => void): () => void {
  structureListeners.add(listener);
  return () => {
    structureListeners.delete(listener);
  };
}
export function subscribeTransferRow(id: string, listener: () => void): () => void {
  let group = rowListeners.get(id);
  if (!group) rowListeners.set(id, (group = new Set()));
  group.add(listener);
  return () => {
    group.delete(listener);
    if (!group.size) rowListeners.delete(id);
  };
}
export function flushTransferUpdates(): void {
  clearTimeout(publishTimer);
  publishTimer = undefined;
  if (!pendingRows.size && !structurePending) return;
  const changed = [...pendingRows];
  const structural = structurePending;
  pendingRows.clear();
  structurePending = false;
  revision++;
  if (structural) structureListeners.forEach((listener) => listener());
  for (const id of changed) rowListeners.get(id)?.forEach((listener) => listener());
  listeners.forEach((listener) => listener());
}
function pruneBatchIfIdle(): void {
  if (counts.active === 0 && counts.paused === 0 && !hasActiveOpenBatch()) {
    batchRowIds.clear();
    if (evictedBatchProgress.count > 0 || evictedBatchProgress.bytes > 0) {
      evictedBatchProgress = { count: 0, bytes: 0 };
    }
  }
}
function publish(deferred = false): void {
  pruneBatchIfIdle();
  if (deferred) publishTimer ??= setTimeout(flushTransferUpdates, 16);
  else flushTransferUpdates();
}
export function beginTransferBatch(): { stopped: () => boolean; end: () => void } {
  const generation = stopGeneration;
  const entry = { active: false };
  openBatchStates.add(entry);
  refreshSummary();
  // Published like its end, so a listener sees the queue busy from the start.
  structureRevision++;
  structurePending = true;
  publish();
  let ended = false;
  return {
    stopped: () => stopGeneration !== generation,
    end: () => {
      if (ended) return;
      ended = true;
      openBatchStates.delete(entry);
      refreshSummary();
      structureRevision++;
      structurePending = true;
      publish();
    },
  };
}
export const hasOpenTransferBatches = (): boolean => openBatchStates.size > 0;
export function stopOpenTransferBatches(): void {
  stopGeneration++;
}
export const COMPLETED_RETENTION = 1000;
export const PENDING_TRANSFER_LIMIT = 1000;
export const TRANSFER_ADMISSION_LIMIT = 64;
export const TRANSFER_RESOURCE_LIMIT = 10_000;
/** Admission control only: never evict an existing active or paused operation. */
export function hasTransferCapacity(adding = true): boolean {
  return (
    counts.active < PENDING_TRANSFER_LIMIT && (!adding || counts.total < TRANSFER_RESOURCE_LIMIT)
  );
}
const attempts = new Map<string, string>();
const targets = new Map<string, Set<string>>();

/**
 * Uploads can only resume where the protocol can both append at an offset and
 * read the overlap back to prove appending is safe: SFTP writes and reads at an
 * offset, FTP and FTPS append with APPE and read with REST over the same
 * backend. WebDAV can do neither, because PUT has no standard partial write.
 */
const RESUMABLE_UPLOAD_PROTOCOLS: ReadonlySet<SiteProtocol> = new Set(['ftp', 'ftps', 'sftp']);

/**
 * Whether a transfer can be paused rather than only stopped.
 *
 * A pause promises the transfer will pick up where it left off, so it is
 * offered only where that can be honoured. Downloads resume from their local
 * partial on every protocol; uploads depend on the protocol above. A folder
 * walk keeps a journal of what it has delivered and carries on past it, but the
 * file the pause cut short carries on only where uploads resume, so a walk into
 * a WebDAV server cannot pause either. Nor can a move within one server: that
 * is a single rename, with nothing to pause. Relay copies have no resumable
 * stream at all. Native drag-out can pause only for single files whose local
 * target path is known (macOS Finder file promises).
 */
export function canPauseTransfer(row: TransferRow): boolean {
  if (row.direction === 'local') return false;
  if (row.dragOut) return row.localTarget !== undefined && !row.isDirectory;
  if (row.direction === 'recursive') {
    const { moving, source, target } = row.intent;
    if (target.kind === 'local') return true;
    return (
      !(moving && source.kind === 'remote') &&
      row.targetProtocol !== undefined &&
      RESUMABLE_UPLOAD_PROTOCOLS.has(row.targetProtocol)
    );
  }
  return (
    row.direction !== 'copy' &&
    (row.direction !== 'up' || RESUMABLE_UPLOAD_PROTOCOLS.has(row.protocol))
  );
}

function isNonPausableWebdavUpload(row: TransferRow): boolean {
  if (canPauseTransfer(row)) return false;
  if (row.direction === 'up') return row.protocol === 'webdav';
  return (
    row.direction === 'recursive' &&
    row.intent.target.kind === 'remote' &&
    !(row.intent.moving && row.intent.source.kind === 'remote') &&
    row.targetProtocol === 'webdav'
  );
}

export function transferConnectionIds(row: TransferRow): string[] {
  if (row.direction === 'local') return [];
  if (row.direction === 'recursive') {
    return [row.intent.source, row.intent.target]
      .filter((endpoint) => endpoint.kind === 'remote')
      .map((endpoint) => endpoint.connectionId);
  }
  return row.direction === 'copy'
    ? [row.sourceConnectionId, row.targetConnectionId]
    : [row.connectionId];
}

export function transferTouchesConnection(row: TransferRow, connectionId: string): boolean {
  return transferConnectionIds(row).includes(connectionId);
}

/**
 * Whether `connectionId` still has at least one queued or running transfer
 * (optionally excluding transfer id(s) currently being checked/settled).
 */
export function hasActiveTransfersForConnection(
  connectionId: string,
  exclude?: string | ReadonlySet<string>,
): boolean {
  for (const row of Object.values(state)) {
    if (row.status !== 'queued' && row.status !== 'progress') continue;
    if (exclude !== undefined) {
      if (typeof exclude === 'string' ? row.id === exclude : exclude.has(row.id)) continue;
    }
    if (transferTouchesConnection(row, connectionId)) return true;
  }
  return false;
}

/** Whether `connectionId` still has any active, cancelling or paused transfer. */
export function hasLiveTransfersForConnection(connectionId: string): boolean {
  for (const row of Object.values(state)) {
    if (
      row.status !== 'queued' &&
      row.status !== 'progress' &&
      row.status !== 'cancelling' &&
      row.status !== 'paused'
    )
      continue;
    if (transferTouchesConnection(row, connectionId)) return true;
  }
  return false;
}

const drainingConnections = new Set<string>();

/**
 * Waits until every active or paused transfer touching `connectionId` settles,
 * then invokes `onIdle` once.
 */
export function drainConnectionWhenIdle(connectionId: string, onIdle: () => void): void {
  if (!hasLiveTransfersForConnection(connectionId)) {
    onIdle();
    return;
  }
  if (drainingConnections.has(connectionId)) return;
  drainingConnections.add(connectionId);
  const unsubscribe = subscribeTransferStructure(() => {
    if (hasLiveTransfersForConnection(connectionId)) return;
    drainingConnections.delete(connectionId);
    unsubscribe();
    // Defer so onIdle (which marks the connection dead and publishes) never
    // re-enters flushTransferUpdates while it is notifying listeners.
    queueMicrotask(onIdle);
  });
}

/**
 * Connection ids are minted fresh by every connect (`createPaneSessionLifecycle`
 * never reissues one), so once a connection is torn down nothing bound to it
 * can ever come back to life. Recorded here so a row stuck pointing at a dead
 * connection can be told apart from one that can still be retried into a live
 * session.
 */
const deadConnectionIds = new Set<string>();

export function markConnectionDead(connectionId: string): void {
  if (deadConnectionIds.has(connectionId)) return;
  for (const row of Object.values(state)) countRow(row, -1);
  deadConnectionIds.add(connectionId);
  const account = connectionAccounts.get(connectionId);
  let replacement: string | undefined;
  if (account) {
    for (const [id, candidate] of connectionAccounts.entries()) {
      if (id !== connectionId && candidate === account && !deadConnectionIds.has(id)) {
        replacement = id;
      }
    }
  }
  const swap = replacement ? (id: string) => (id === connectionId ? replacement : id) : undefined;
  // Rows read this set through canRetryTransfer while rendering, so growing it
  // has to reach subscribers the way a row change would. A row already sitting
  // at error/stopped is not touched by the teardown that got us here, and would
  // otherwise keep offering a Retry until some unrelated transfer redrew it.
  // If a newer connection to the same account is already open (e.g., manual
  // reconnect while the old queue drained), finished rows move to it at once.
  for (const row of Object.values(state)) {
    if (transferTouchesConnection(row, connectionId)) {
      const updated = swap && isFinished(row) ? withConnection(row, swap) : { ...row };
      countRow(updated, 1);
      if (exposed) {
        state = { ...state };
        exposed = false;
      }
      const id = attempts.get(row.attemptId || row.id)!;
      state[id] = updated;
      pendingRows.add(id);
    } else {
      countRow(row, 1);
    }
  }
  refreshSummary();
  structureRevision++;
  structurePending = true;
  publish();
  pruneConnectionMemory();
}

/**
 * Whether this connection was torn down on purpose. Also the answer to "did
 * the server drop us, or did we hang up?" for anything that fails against a
 * connection afterwards — a listing that lands after the teardown failed for
 * the reason the user asked for, not for one worth reporting.
 */
export function isConnectionDead(connectionId: string): boolean {
  return deadConnectionIds.has(connectionId);
}

/**
 * The name each connection was last shown under while it was open. A row stays
 * in the list long after its connection closes and still has to say which
 * server it went to; ids are never reissued (see above), so a name remembered
 * here can never end up on some other server's row.
 */
const connectionLabelMemory = new Map<string, string>();
const connectionRequests = new Map<string, number>();
let liveLabelIds = new Set<string>();
/**
 * The server and account each connection was opened to. A connection id is
 * never reissued, so a row of a lost connection could never be retried; a new
 * connection to the same server and account takes such rows over instead.
 */
const connectionAccounts = new Map<string, string>();

function pruneConnectionMemory(): void {
  const referenced = new Set(liveLabelIds);
  for (const row of Object.values(state)) {
    for (const id of transferConnectionIds(row)) referenced.add(id);
  }
  for (const id of connectionRequests.keys()) referenced.add(id);
  for (const id of deadConnectionIds) {
    if (referenced.has(id)) continue;
    deadConnectionIds.delete(id);
    // A closed connection nothing refers to has nothing left to hand over.
    connectionAccounts.delete(id);
  }
  for (const id of connectionLabelMemory.keys()) {
    if (!referenced.has(id)) connectionLabelMemory.delete(id);
  }
}

/** Keep disconnect suppression alive until the last pending response settles. */
export function retainConnectionRequest(connectionId: string): () => void {
  connectionRequests.set(connectionId, (connectionRequests.get(connectionId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (connectionRequests.get(connectionId) ?? 1) - 1;
    if (count) connectionRequests.set(connectionId, count);
    else connectionRequests.delete(connectionId);
    pruneConnectionMemory();
  };
}

export function rememberConnectionLabels(labels: ReadonlyMap<string, string>): void {
  liveLabelIds = new Set(labels.keys());
  for (const [connectionId, label] of labels) connectionLabelMemory.set(connectionId, label);
  pruneConnectionMemory();
}

export function rememberedConnectionLabel(connectionId: string): string | undefined {
  return connectionLabelMemory.get(connectionId);
}

function withConnection(row: TransferRow, swap: (id: string) => string): TransferRow {
  switch (row.direction) {
    case 'local':
      return row;
    case 'recursive': {
      const end = (endpoint: RecursiveIntent['source']) =>
        endpoint.kind === 'remote'
          ? { ...endpoint, connectionId: swap(endpoint.connectionId) }
          : endpoint;
      return {
        ...row,
        intent: { ...row.intent, source: end(row.intent.source), target: end(row.intent.target) },
      };
    }
    case 'copy':
      return {
        ...row,
        sourceConnectionId: swap(row.sourceConnectionId),
        targetConnectionId: swap(row.targetConnectionId),
      };
    default:
      return { ...row, connectionId: swap(row.connectionId) };
  }
}

/**
 * Records that `connectionId` is open to `account`, and hands it the finished
 * rows of closed connections to the same account, so that Retry works on them
 * again.
 */
export function adoptClosedConnections(connectionId: string, account: string): void {
  connectionAccounts.set(connectionId, account);
  const closed = new Set(
    [...deadConnectionIds].filter((id) => connectionAccounts.get(id) === account),
  );
  if (!closed.size) return;
  const swap = (id: string) => (closed.has(id) ? connectionId : id);
  setTransfersStore((previous) => {
    let next = previous;
    for (const [id, row] of Object.entries(previous)) {
      if (!isFinished(row)) continue;
      if (!transferConnectionIds(row).some((used) => closed.has(used))) continue;
      if (next === previous) next = { ...previous };
      next[id] = withConnection(row, swap);
    }
    return next;
  });
}

export function canRetryTransfer(row: TransferRow): boolean {
  if (row.dragOut && row.localTarget === undefined) return false;
  return !transferConnectionIds(row).some(isConnectionDead);
}

export function transferTargetKey(row: TransferRow): string | undefined {
  if (row.dragOut)
    return row.localTarget ? `local:${normalizeLocalPath(row.localTarget)}` : undefined;
  if (row.direction === 'recursive') {
    const target = row.intent.target;
    return target.kind === 'local'
      ? `local:${normalizeLocalPath(target.path)}`
      : `remote:${target.connectionId}:${target.path}`;
  }
  return row.direction === 'down' || row.direction === 'local'
    ? `local:${normalizeLocalPath(row.localTarget)}`
    : `remote:${row.direction === 'up' ? row.connectionId : row.targetConnectionId}:${row.remoteTarget}`;
}

export function transferForAttempt(attempt: string): TransferRow | undefined {
  const id = attempts.get(attempt);
  return id === undefined ? undefined : state[id];
}

export function activeTransferForTarget(key: string): TransferRow | undefined {
  const id = targets.get(key)?.values().next().value;
  return id === undefined ? undefined : state[id];
}

export function getTransfersSnapshot(): TransferState {
  exposed = true;
  return state;
}

export function subscribeTransfers(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Keeps the newest COMPLETED_RETENTION rows among `statuses`. Successes and
 * failures are capped apart, so a burst of finished uploads never pushes out
 * an error nobody has looked at yet. Newest by when they finished: a long
 * transfer that has just ended stays, however early it began.
 */
function retainNewest(next: TransferState, statuses: readonly TransferStatus[]): TransferState {
  const finished = Object.values(next).filter((row) => statuses.includes(row.status));
  if (finished.length <= COMPLETED_RETENTION) return next;
  // A row finishing in this very update has no number yet, and is the newest;
  // rows that finished together keep the newest started.
  const order = (row: TransferRow) => finishOrder.get(row.id) ?? Infinity;
  finished.sort((a, b) => order(b) - order(a) || b.startedAt - a.startedAt);
  const retained = { ...next };
  const trackEvicted = statuses.includes('done');
  for (const row of finished.slice(COMPLETED_RETENTION)) {
    if (trackEvicted && batchRowIds.has(row.id)) {
      const rowTotal =
        typeof row.total === 'number' && Number.isFinite(row.total) && row.total > 0
          ? row.total
          : Number.isFinite(row.bytes) && row.bytes > 0
            ? row.bytes
            : 0;
      evictedBatchProgress = {
        count: evictedBatchProgress.count + 1,
        bytes: evictedBatchProgress.bytes + rowTotal,
      };
    }
    delete retained[row.id];
  }
  return retained;
}

export function setTransfersStore(updater: TransferStoreUpdater): void {
  let nextState = typeof updater === 'function' ? updater(getTransfersSnapshot()) : updater;
  if (Object.is(nextState, state)) return;
  nextState = retainNewest(retainNewest(nextState, ['done']), ['error', 'stopped']);
  for (const id of new Set([...Object.keys(state), ...Object.keys(nextState)])) {
    replaceRow(id, nextState[id]);
  }
  publish();
  pruneConnectionMemory();
}

function sameRow(a: TransferRow | undefined, b: TransferRow | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(
    (key) => a[key as keyof TransferRow] === b[key as keyof TransferRow],
  );
}
function normalizeFinishedAt(
  previous: TransferRow | undefined,
  row: TransferRow | undefined,
): TransferRow | undefined {
  if (!row) return row;
  if (!isFinished(row)) {
    return row.finishedAt === undefined ? row : { ...row, finishedAt: undefined };
  }
  if (row.finishedAt !== undefined || !previous) return row;
  const finishedAt = isFinished(previous) ? previous.finishedAt : Date.now();
  return finishedAt === undefined ? row : { ...row, finishedAt };
}
function replaceRow(id: string, input: TransferRow | undefined): boolean {
  const previous = state[id];
  const row = normalizeFinishedAt(previous, input);
  if (sameRow(previous, row)) return false;
  if (exposed) {
    state = { ...state };
    exposed = false;
  }
  const structural =
    !previous ||
    !row ||
    Object.keys({ ...previous, ...row }).some(
      (key) =>
        !['bytes', 'total', 'landed', 'currentFile', 'waiting'].includes(key) &&
        previous[key as keyof TransferRow] !== row[key as keyof TransferRow],
    );
  if (structural) {
    if (!row) batchRowIds.delete(id);
    else if (isActive(row) || row.status === 'paused') batchRowIds.add(id);
    else if (row.status === 'stopped' || row.status === 'error') batchRowIds.delete(id);
    if (previous) {
      countRow(previous, -1);
      if (attempts.get(previous.attemptId || previous.id) === id)
        attempts.delete(previous.attemptId || previous.id);
      const target = transferTargetKey(previous);
      if (target) {
        const owners = targets.get(target);
        owners?.delete(id);
        if (!owners?.size) targets.delete(target);
      }
      progressIds.delete(id);
    }
    if (row) {
      countRow(row, 1);
      if (row.status === 'progress') progressIds.add(id);
      attempts.set(row.attemptId || row.id, id);
      if (row.status === 'done' && previous && previous.status !== 'done') {
        succeededTransitions++;
      }
      if (isActive(row)) {
        if (!previous || !isActive(previous)) {
          for (const batch of openBatchStates) batch.active = true;
        }
        const target = transferTargetKey(row);
        if (target) {
          let owners = targets.get(target);
          if (!owners) targets.set(target, (owners = new Set()));
          owners.add(id);
        }
      }
    }
    structureRevision++;
    structurePending = true;
    refreshSummary();
  }
  if (!isFinished(row)) finishOrder.delete(id);
  else if (!isFinished(previous)) finishOrder.set(id, ++finishCount);
  if (row) state[id] = row;
  else delete state[id];
  pendingRows.add(id);
  return true;
}

/** Hot path: add a single new row without scanning or cloning the rest of the queue. */
export function addTransferRow(row: TransferRow): void {
  if (!replaceRow(row.id, row)) return;
  publish();
}

/** Hot path: touch one row, keeping indexes and summary stable for byte-only updates. */
export function updateTransferRow(
  id: string,
  update: (row: TransferRow) => TransferRow,
  deferred = false,
): void {
  const previous = state[id];
  if (!previous) return;
  const next = update(previous);
  if (!replaceRow(id, next)) {
    if (!deferred) publish();
    return;
  }
  // Retention and reference cleanup belong to lifecycle changes, never progress ticks,
  // and only scan the queue when a completed bucket actually exceeds COMPLETED_RETENTION.
  if (next.status !== previous.status && ['done', 'error', 'stopped'].includes(next.status)) {
    const overRetention =
      next.status === 'done'
        ? counts.done > COMPLETED_RETENTION
        : counts.failed > COMPLETED_RETENTION;
    if (overRetention) {
      const retained = retainNewest(
        state,
        next.status === 'done' ? ['done'] : ['error', 'stopped'],
      );
      if (retained !== state) {
        for (const existingId of Object.keys(state)) {
          if (!(existingId in retained)) replaceRow(existingId, undefined);
        }
        pruneConnectionMemory();
      }
    }
  }
  publish(deferred);
}

export function resetTransfersStoreForTests(): void {
  clearTimeout(publishTimer);
  publishTimer = undefined;
  pendingRows.clear();
  structurePending = false;
  exposed = false;
  progressIds.clear();
  batchRowIds.clear();
  evictedBatchProgress = { count: 0, bytes: 0 };
  revision = 0;
  structureRevision = 0;
  idsCache = undefined;
  openBatchStates.clear();
  succeededTransitions = 0;
  for (const key of Object.keys(counts)) counts[key as keyof typeof counts] = 0;
  summary = makeSummary();
  state = {};
  attempts.clear();
  finishOrder.clear();
  targets.clear();
  deadConnectionIds.clear();
  drainingConnections.clear();
  activeConnectionCounts.clear();
  activeConnectionIdsSnapshot = new Set();
  connectionLabelMemory.clear();
  connectionRequests.clear();
  connectionAccounts.clear();
  liveLabelIds.clear();
}
