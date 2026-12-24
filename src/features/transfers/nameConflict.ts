// Name matching and copy-name generation for transfer conflict resolution.

import { hostPlatform, type Platform } from '../../platform/os.ts';
import {
  compareConflictFiles,
  exactModifiedSeconds,
  type ConflictComparison,
  type ConflictFileDetails,
  type ConflictSizeRelation,
  type ConflictTimeRelation,
} from '../../shared/paneContracts.ts';
import type { OverwriteAction } from '../../shared/settingsDefaults.ts';

export { compareConflictFiles, exactModifiedSeconds };
export type {
  ConflictComparison,
  ConflictSizeRelation as SizeRelation,
  ConflictTimeRelation as TimeRelation,
};

export interface FileEntryLike {
  name?: string;
  isDirectory?: boolean;
}

export interface PolicyEvaluation {
  decision: 'overwrite' | 'skip' | 'ask';
  uncertainTimestamp?: boolean;
}

/**
 * Fail-closed policy evaluator for single-file conflicts. Missing, coarse, or
 * within-1-second timestamps never overwrite silently under "if newer".
 */
export function evaluateOverwritePolicy(
  policy: OverwriteAction,
  source:
    Pick<ConflictFileDetails, 'size' | 'modifiedAt' | 'modifiedAtPrecision'> | null | undefined,
  destination:
    Pick<ConflictFileDetails, 'size' | 'modifiedAt' | 'modifiedAtPrecision'> | null | undefined,
): PolicyEvaluation {
  if (policy === 'overwrite') return { decision: 'overwrite' };
  if (policy === 'skip') return { decision: 'skip' };
  if (policy === 'ask') return { decision: 'ask' };

  const { timeRelation, sizeRelation } = compareConflictFiles(source, destination);
  if (
    policy === 'overwriteIfNewerOrDifferentSize' &&
    (sizeRelation === 'sourceLarger' || sizeRelation === 'targetLarger')
  ) {
    return { decision: 'overwrite' };
  }
  if (timeRelation === 'sourceNewer') return { decision: 'overwrite' };
  if (timeRelation === 'targetNewer') return { decision: 'skip' };
  return { decision: 'ask', uncertainTimestamp: true };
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

export function availableCopyNameFromKeys(
  name: string,
  occupiedKeys: ReadonlySet<string>,
  kind: 'local' | 'remote',
  platform: Platform = hostPlatform(),
  isDirectory = false,
): string {
  const dot = isDirectory ? -1 : name.lastIndexOf('.');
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
  isDirectory = false,
): string {
  const occupiedKeys = new Set<string>();
  for (const entry of entries) {
    if (entry.name != null) occupiedKeys.add(transferNameKey(kind, entry.name, platform));
  }
  return availableCopyNameFromKeys(name, occupiedKeys, kind, platform, isDirectory);
}
