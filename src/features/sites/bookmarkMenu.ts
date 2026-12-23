import type { ReactNode } from 'react';
import type { MenuItem } from '../../components/MenuItems.tsx';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import { entriesForManager } from './siteManagerModel.ts';
import type { SiteManagerKind } from './siteManagerModel.ts';

export const NATIVE_MENU_MAX_LABEL_CHARS = 120;
export const NATIVE_MENU_MAX_BOOKMARK_NODES = 200;

/** Truncates by Unicode code points so multi-byte / surrogate characters stay intact. */
export function truncateMenuLabel(label: string, maxChars: number): string {
  const chars = [...label];
  if (chars.length <= maxChars) return label;
  if (maxChars <= 1) return '…';
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

export interface BuildBookmarkMenuOptions {
  entries: readonly ManagedSite[];
  scope: SiteManagerKind;
  onSelect: (site: ManagedSite) => unknown;
  emptyFolderLabel: string;
  isSelected?: (site: ManagedSite) => boolean;
  maxLabelLength?: number;
  maxNodes?: number;
  overflowItem?: MenuItem;
  idPrefix?: string;
  markScrollStart?: boolean;
  renderFolderIcon?: () => ReactNode;
  renderSiteIcon?: (site: ManagedSite) => ReactNode;
}

/**
 * Builds cascading folder submenus + root items in saved order for both
 * `PaneSourceSwitcher` and the top-level `Bookmarks` application menu.
 */
export function buildBookmarkMenuItems({
  entries,
  scope,
  onSelect,
  emptyFolderLabel,
  isSelected,
  maxLabelLength,
  maxNodes,
  overflowItem,
  idPrefix,
  markScrollStart = false,
  renderFolderIcon,
  renderSiteIcon,
}: BuildBookmarkMenuOptions): MenuItem[] {
  const scoped = entriesForManager(entries, scope);
  if (scoped.length === 0) return [];

  const folderIds = new Set(scoped.filter((e) => e.kind === 'folder').map((e) => e.id));
  const foldersByParent = new Map<string | null, ManagedSite[]>();
  const sitesByParent = new Map<string | null, ManagedSite[]>();

  for (const entry of scoped) {
    const pid = entry.parentId && folderIds.has(entry.parentId) ? entry.parentId : null;
    const bucket = entry.kind === 'folder' ? foldersByParent : sitesByParent;
    const list = bucket.get(pid);
    if (list) list.push(entry);
    else bucket.set(pid, [entry]);
  }

  const budget = { remaining: maxNodes ?? Number.POSITIVE_INFINITY, truncated: false };
  const visited = new Set<string>();
  const formatLabel = (raw: string) =>
    maxLabelLength ? truncateMenuLabel(raw, maxLabelLength) : raw;

  const walk = (parentId: string | null): MenuItem[] => {
    const items: MenuItem[] = [];
    for (const folder of foldersByParent.get(parentId) ?? []) {
      if (visited.has(folder.id)) continue;
      if (budget.remaining <= 0) {
        budget.truncated = true;
        return items;
      }
      budget.remaining -= 1;
      visited.add(folder.id);
      const hasSourceChildren =
        (foldersByParent.get(folder.id)?.length ?? 0) +
          (sitesByParent.get(folder.id)?.length ?? 0) >
        0;
      const children = walk(folder.id);
      // Do not mislabel a non-empty folder whose children were cut off by maxNodes
      // as "(Empty folder)"; omit it so the overflow item points to the manager.
      if (children.length === 0 && hasSourceChildren) {
        budget.truncated = true;
        return items;
      }
      const submenu: MenuItem[] =
        children.length > 0
          ? children
          : [
              {
                id: idPrefix ? `${idPrefix}empty-${folder.id}` : undefined,
                label: emptyFolderLabel,
                disabled: true,
              },
            ];
      items.push({
        id: idPrefix ? `${idPrefix}folder-${folder.id}` : undefined,
        label: formatLabel(folder.name),
        icon: renderFolderIcon ? renderFolderIcon() : undefined,
        submenu,
      });
    }

    for (const site of sitesByParent.get(parentId) ?? []) {
      if (budget.remaining <= 0) {
        budget.truncated = true;
        return items;
      }
      budget.remaining -= 1;
      items.push({
        id: idPrefix ? `${idPrefix}${site.id}` : undefined,
        label: formatLabel(site.name),
        icon: renderSiteIcon ? renderSiteIcon(site) : undefined,
        ...(isSelected ? { checked: isSelected(site), radio: true } : {}),
        onClick: () => {
          onSelect(site);
        },
      });
    }
    return items;
  };

  const result = walk(null);
  if (budget.truncated && overflowItem) {
    result.push({ separator: true }, overflowItem);
  }
  if (markScrollStart && result.length > 0) {
    result[0] = { ...result[0]!, scrollStart: true };
  }
  return result;
}
