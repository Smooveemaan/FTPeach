import type { TransferRow } from './transferStore.ts';

export type OverallProgressState = 'active' | 'cancelling' | 'paused';

export interface EvictedBatchProgress {
  count: number;
  bytes: number;
}

export interface OverallTransferProgress {
  state: OverallProgressState;
  /** Whole percentage 0..100, or `null` when any active/paused transfer has unknown size. */
  percent: number | null;
  /** Bytes transferred across the current batch. */
  bytes: number;
  /** Combined byte size of the current batch, or `null` when any active/paused size is unknown. */
  total: number | null;
  /** Completed rows belonging to the current batch. */
  doneCount: number;
  /** Total rows belonging to the current batch (completed + active + paused). */
  totalCount: number;
  /** Aggregate speed of currently transferring rows in bytes/sec, or `null` until measured. */
  speed: number | null;
  /** Estimated remaining seconds when total and positive speed are known, else `null`. */
  remaining: number | null;
}

export interface OverallTransferProgressOptions {
  /** Rows belonging to the current batch so completed files stay counted until the batch ends. */
  batchIds?: ReadonlySet<string> | undefined;
  /** Completed rows from this batch already evicted by retention (> COMPLETED_RETENTION). */
  evictedDone?: EvictedBatchProgress | undefined;
  /** Optional per-row speed lookup in bytes/sec. */
  getSpeed?: ((id: string) => number | null) | undefined;
  /** True while a selection or drag-out batch is still admitting items between finished rows. */
  hasActiveOpenBatch?: boolean | undefined;
}

export function isValidTransferSize(size: number | undefined): size is number {
  return typeof size === 'number' && Number.isFinite(size) && size >= 0;
}

function safeByteCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Summarizes the active or paused transfer batch across all rows in the store.
 * Returns `null` when the queue is idle so header chrome stays quiet.
 */
export function computeOverallTransferProgress(
  rows: Iterable<TransferRow>,
  {
    batchIds,
    evictedDone,
    getSpeed,
    hasActiveOpenBatch = false,
  }: OverallTransferProgressOptions = {},
): OverallTransferProgress | null {
  let activeCount = 0;
  let cancellingCount = 0;
  let pausedCount = 0;
  let doneCount = evictedDone?.count ?? 0;
  let bytes = evictedDone ? safeByteCount(evictedDone.bytes) : 0;
  let total = bytes;
  let allTotalsKnown = true;
  let speed: number | null = null;

  const tallyInFlightRow = (row: TransferRow, rowBytes: number): boolean => {
    // The backend emits `total: 0` when a stream's remote size is unknown;
    // once bytes flow past 0, treat that sentinel as unknown rather than 0 B.
    if (isValidTransferSize(row.total) && (row.total > 0 || rowBytes === 0)) {
      bytes += Math.min(rowBytes, row.total);
      total += row.total;
      return true;
    }
    bytes += rowBytes;
    return false;
  };

  for (const row of rows) {
    const rowBytes = safeByteCount(row.bytes);
    if (row.status === 'queued' || row.status === 'progress' || row.status === 'cancelling') {
      activeCount += 1;
      if (row.status === 'cancelling') cancellingCount += 1;
      if (!tallyInFlightRow(row, rowBytes)) allTotalsKnown = false;
      if (row.status === 'progress' && getSpeed) {
        const rowSpeed = getSpeed(row.id);
        if (rowSpeed !== null && Number.isFinite(rowSpeed) && rowSpeed >= 0) {
          speed = (speed ?? 0) + rowSpeed;
        }
      }
    } else if (row.status === 'paused') {
      pausedCount += 1;
      if (!tallyInFlightRow(row, rowBytes)) allTotalsKnown = false;
    } else if (row.status === 'done' && batchIds?.has(row.id)) {
      doneCount += 1;
      // A finished row has delivered all of its bytes even if the last
      // throttled progress tick lagged behind the terminal status update.
      const finalSize = isValidTransferSize(row.total) && row.total > 0 ? row.total : rowBytes;
      bytes += finalSize;
      total += finalSize;
    }
  }

  if (activeCount === 0 && pausedCount === 0) {
    if (!hasActiveOpenBatch || doneCount === 0) return null;
    return {
      state: 'active',
      percent: null,
      bytes,
      total: null,
      doneCount,
      totalCount: doneCount,
      speed: null,
      remaining: null,
    };
  }

  const state: OverallProgressState =
    activeCount > 0 ? (cancellingCount === activeCount ? 'cancelling' : 'active') : 'paused';
  const knownTotal = allTotalsKnown ? total : null;
  // At least one row is still active or paused here; cap at 99% so zero-byte
  // queued rows or a file awaiting server commit never claim 100% / 00:00 early.
  const percent =
    knownTotal !== null && knownTotal > 0
      ? Math.min(99, Math.floor((bytes / knownTotal) * 100))
      : null;
  const activeSpeed = state === 'active' ? speed : null;
  const remaining =
    state === 'active' &&
    knownTotal !== null &&
    knownTotal > bytes &&
    activeSpeed !== null &&
    activeSpeed > 0
      ? (knownTotal - bytes) / activeSpeed
      : null;

  return {
    state,
    percent,
    bytes,
    total: knownTotal,
    doneCount,
    totalCount: doneCount + activeCount + pausedCount,
    speed: activeSpeed,
    remaining,
  };
}
