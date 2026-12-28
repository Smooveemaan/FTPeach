import type { MenuItem } from '../../components/MenuItems.tsx';
import type { ManagedSite } from '../../shared/siteContracts.ts';
import type { Translate } from '../../shared/translate.ts';
import { canMoveEntriesToFolder } from './siteDragModel.ts';
import type { SiteContainers } from './siteDragModel.ts';
import type { FolderPathOption } from './siteManagerModel.ts';
import type { SiteDeleteTarget } from './useSiteManagerDialogState.ts';

/** Builds the "Move to folder…" menu items for a batch of entries (shared by tree context menu and multi-select inspector). */
export function moveEntriesMenuItems(
  effectiveIds: readonly string[],
  folderOptions: readonly FolderPathOption[],
  entries: readonly ManagedSite[],
  entriesById: ReadonlyMap<string, ManagedSite>,
  containers: SiteContainers,
  t: Translate,
  onMove: (targetFolderId: string | null) => void,
): MenuItem[] {
  return [
    {
      label: t('siteManagerDialog.noFolder'),
      disabled: !canMoveEntriesToFolder(effectiveIds, null, entries, entriesById, containers),
      onClick: () => onMove(null),
    },
    ...(folderOptions.length > 0 ? [{ separator: true }] : []),
    ...folderOptions.map((option) => ({
      label: option.label,
      disabled: !canMoveEntriesToFolder(effectiveIds, option.id, entries, entriesById, containers),
      onClick: () => onMove(option.id),
    })),
  ];
}

export interface SiteMenuActions {
  onConnect: (site: ManagedSite) => void;
  onDuplicate: (site: ManagedSite) => void;
  onStartRenameSite: (site: ManagedSite) => void;
  onMoveToFolder?: ((site: ManagedSite, targetFolderId: string | null) => void) | undefined;
  onRequestDelete: (target: SiteDeleteTarget) => void;
}

/** Context-menu actions for a bookmark or local path row in the tree. */
export function siteMenuItems(
  site: ManagedSite,
  t: Translate,
  actions: SiteMenuActions,
  folderOptions: readonly FolderPathOption[] = [],
): MenuItem[] {
  const isLocal = site.kind === 'local';
  const currentParentId = site.parentId || null;
  const moveSubmenu: MenuItem[] | undefined =
    actions.onMoveToFolder && (folderOptions.length > 0 || currentParentId !== null)
      ? [
          {
            label: t('siteManagerDialog.noFolder'),
            checked: currentParentId === null,
            radio: true,
            disabled: currentParentId === null,
            onClick: () => actions.onMoveToFolder?.(site, null),
          },
          ...(folderOptions.length > 0 ? [{ separator: true }] : []),
          ...folderOptions.map((option) => ({
            label: option.label,
            checked: currentParentId === option.id,
            radio: true,
            disabled: currentParentId === option.id,
            onClick: () => actions.onMoveToFolder?.(site, option.id),
          })),
        ]
      : undefined;

  return [
    {
      label: t(isLocal ? 'common.open' : 'connectionBar.connectTooltip.connect'),
      onClick: () => actions.onConnect(site),
    },
    { label: t('siteManagerDialog.duplicate'), onClick: () => actions.onDuplicate(site) },
    { label: t('filePane.rename'), onClick: () => actions.onStartRenameSite(site) },
    ...(moveSubmenu
      ? [
          {
            label: t('siteManagerDialog.moveToFolder'),
            submenu: moveSubmenu,
          },
        ]
      : []),
    { separator: true },
    {
      label: t('paneMenu.delete'),
      danger: true,
      onClick: () => actions.onRequestDelete({ kind: 'site', id: site.id, name: site.name }),
    },
  ];
}
