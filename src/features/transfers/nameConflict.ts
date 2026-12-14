// Whether a transfer would overwrite something at the destination. The rule
// that two directories of the same name merge rather than collide is a
// transfer rule, so it lives with transfers.

import { hostPlatform, type Platform } from '../../platform/os.ts';

export interface FileEntryLike {
  name?: string;
  isDirectory?: boolean;
}

export function transferNameKey(
  kind: 'local' | 'remote',
  name: string,
  platform: Platform = hostPlatform(),
): string {
  if (kind !== 'local') return name;
  if (platform === 'macos') {
    return name.normalize('NFC').toLowerCase();
  }
  return name.toLowerCase();
}

export function namesMatchForTransfer(
  kind: 'local' | 'remote',
  left: string,
  right: string,
  platform: Platform = hostPlatform(),
): boolean {
  return transferNameKey(kind, left, platform) === transferNameKey(kind, right, platform);
}

export function isTransferNameConflict(
  sourceEntry?: FileEntryLike | null,
  destinationEntry?: FileEntryLike | null,
): boolean {
  if (!destinationEntry) return false;
  return !(sourceEntry?.isDirectory && destinationEntry.isDirectory);
}

export function availableCopyNameFromKeys(
  name: string,
  occupiedKeys: ReadonlySet<string>,
  kind: 'local' | 'remote',
  platform: Platform = hostPlatform(),
): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  const marker = /^(.*) \(copy(?: (\d+))?\)$/.exec(stem);
  const base = marker?.[1] ?? stem;
  let suffix = marker?.[2] ? Number(marker[2]) + 1 : marker ? 2 : 1;
  let candidate: string;
  do {
    candidate = `${base} (copy${suffix === 1 ? '' : ` ${suffix}`})${extension}`;
    suffix++;
  } while (occupiedKeys.has(transferNameKey(kind, candidate, platform)));
  return candidate;
}

export function availableCopyName(
  name: string,
  entries: FileEntryLike[],
  kind: 'local' | 'remote',
  platform: Platform = hostPlatform(),
): string {
  const occupiedKeys = new Set<string>();
  for (const entry of entries) {
    if (entry.name != null) occupiedKeys.add(transferNameKey(kind, entry.name, platform));
  }
  return availableCopyNameFromKeys(name, occupiedKeys, kind, platform);
}
