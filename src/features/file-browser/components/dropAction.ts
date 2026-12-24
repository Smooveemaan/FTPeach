import { dropDestinationPath, normalizeLocalPath } from '../../../shared/paths.ts';
import { canMoveBetween } from '../../../shared/movePolicy.ts';
import { paneJoin } from '../panes/paneBackend.ts';
import type { PaneState } from '../panes/paneModel.ts';
import { hostPlatform, type Platform } from '../../../platform/os.ts';

export type DropAction = 'copy' | 'move' | 'invalid' | null;
export interface DropKeys {
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey?: boolean;
}

function localPathVolume(path: string): string | undefined {
  const stripped = path.startsWith('//?/unc/')
    ? `//${path.slice('//?/unc/'.length)}`
    : path.startsWith('//?/')
      ? path.slice('//?/'.length)
      : path;
  return /^([a-z]:|\/\/[^/]+\/[^/]+)/.exec(stripped)?.[1];
}

function destinationVolume(
  target: PaneState,
  folder: string | null,
  normalizedDestination: string,
  platform: Platform,
): string | undefined {
  if (folder === null) return target.volumeId ?? localPathVolume(normalizedDestination);
  const isAbsolute =
    platform === 'windows' ? /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(folder) : folder.startsWith('/');
  if (!isAbsolute) {
    const entry = target.entries.find((e) => e.name === folder);
    return entry?.volumeId ?? target.volumeId ?? localPathVolume(normalizedDestination);
  }
  const lookupKey = normalizedDestination || '/';
  return (
    target.ancestorVolumes?.[lookupKey] ??
    (normalizedDestination === normalizeLocalPath(target.path) ? target.volumeId : undefined) ??
    localPathVolume(normalizedDestination) ??
    target.volumeId
  );
}

export function resolveDropAction(
  source: PaneState,
  target: PaneState,
  folder: string | null,
  names: string[],
  keys: DropKeys,
  platform: Platform = hostPlatform(),
): DropAction {
  const isMac = platform === 'macos';
  const copyModifier = isMac ? !!keys.altKey : keys.ctrlKey;
  if (copyModifier && keys.shiftKey) return 'invalid';
  if (keys.ctrlKey && keys.shiftKey) return 'invalid';
  if (!source.path || !target.path || !names.length) return 'invalid';
  if (
    [source, target].some(
      (p) => p.kind === 'remote' && (p.status !== 'connected' || !p.connectionId),
    )
  )
    return 'invalid';
  const same = canMoveBetween(source, target);
  const normalize = (path: string) =>
    source.kind === 'local' ? normalizeLocalPath(path) : path.replace(/\/+$/, '');
  const destination = normalize(dropDestinationPath(target.kind, target.path, folder));
  if (same) {
    if (destination === normalize(source.path)) return 'invalid';
    for (const name of names) {
      const entry = source.entries.find((e) => e.name === name);
      if (!entry) return 'invalid';
      const path = normalize(paneJoin(source, name));
      if (destination === path || (entry.isDirectory && destination.startsWith(path + '/')))
        return 'invalid';
    }
  }
  // Like Explorer/Finder: with no modifier, a drop onto another volume copies. Shift still moves there.
  // On macOS (Finder convention), Option (⌥ / altKey) copies.
  const sourceVolume =
    source.kind === 'local'
      ? (source.volumeId ?? localPathVolume(normalize(source.path)))
      : undefined;
  const targetVolume =
    source.kind === 'local' ? destinationVolume(target, folder, destination, platform) : undefined;
  const sameVolume = source.kind !== 'local' || sourceVolume === targetVolume;
  const move = keys.shiftKey || (!copyModifier && same && sameVolume);
  return move ? (same ? 'move' : 'invalid') : 'copy';
}
