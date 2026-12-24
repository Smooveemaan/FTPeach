import defaults from './settingsDefaults.json' with { type: 'json' };

export const TRANSFER_OVERALL_PROGRESS_DETAILS = ['count', 'bytes', 'speed', 'remaining'] as const;
export type TransferOverallProgressDetail = (typeof TRANSFER_OVERALL_PROGRESS_DETAILS)[number];

export type OverwriteAction =
  'ask' | 'skip' | 'overwrite' | 'overwriteIfNewer' | 'overwriteIfNewerOrDifferentSize';

export function normalizeTransferOverallProgressDetails(
  value: unknown,
): TransferOverallProgressDetail[] {
  if (!Array.isArray(value)) return [];
  const selected = new Set<string>(
    value.filter((item): item is string => typeof item === 'string'),
  );
  return TRANSFER_OVERALL_PROGRESS_DETAILS.filter((detail) => selected.has(detail));
}

export function toggleTransferOverallProgressDetail(
  current: readonly TransferOverallProgressDetail[],
  detail: TransferOverallProgressDetail,
): TransferOverallProgressDetail[] {
  const selected = new Set<TransferOverallProgressDetail>(current);
  if (selected.has(detail)) selected.delete(detail);
  else selected.add(detail);
  return TRANSFER_OVERALL_PROGRESS_DETAILS.filter((item) => selected.has(item));
}

export default defaults;
