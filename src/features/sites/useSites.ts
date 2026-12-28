import { useCallback, useMemo } from 'react';
import { api } from '../../platform/api/index.ts';
import type {
  SavedSite,
  SiteLayout,
  SiteMutationResult,
  createSitesApi,
} from '../../platform/api/sites.ts';
import { commandResultError } from '../../shared/errorMessages.ts';
import type { ConnectionForm, ManagedSite } from '../../shared/siteContracts.ts';

type SitesApi = ReturnType<typeof createSitesApi>;

interface UseSitesOptions {
  sites: ManagedSite[];
  recentSiteIds: string[];
  refreshSites: () => Promise<ManagedSite[]>;
  reportError: (error: unknown) => void;
  onSecretNotPersisted: () => void;
  sitesApi?: SitesApi;
}

interface RefreshOptions {
  returnResult?: boolean;
  secret?: boolean;
}

export interface PaneSiteSource {
  kind?: 'local' | 'remote';
  connectionId?: string | null;
  form: ConnectionForm;
  path: string;
}

/** How many recent connections the empty pane and the tray menu list. */
export const QUICKLIST_LIMIT = 3;

export function orderConnectableSites(
  sites: readonly ManagedSite[],
  recentSiteIds: readonly string[],
): ManagedSite[] {
  const connectable = sites.filter((site) => site.kind !== 'folder' && site.kind !== 'local');
  const recent = recentSiteIds
    .map((id) => connectable.find((site) => site.id === id))
    .filter((site): site is ManagedSite => site != null);
  return [...recent, ...connectable.filter((site) => !recent.some((item) => item.id === site.id))];
}

export interface SitesModel {
  allEntries: ManagedSite[];
  connectableSites: ManagedSite[];
  localPaths: ManagedSite[];
  orderedSites: ManagedSite[];
  recentSites: ManagedSite[];
  saveSite: (payload: SavedSite) => Promise<SiteMutationResult | undefined>;
  deleteSite: (id: string) => Promise<SiteMutationResult | undefined>;
  saveFolder: (payload: SavedSite) => Promise<SiteMutationResult | undefined>;
  deleteFolder: (id: string) => Promise<SiteMutationResult | undefined>;
  applyLayout: (
    layout: SiteLayout,
    managerScope?: 'bookmarks' | 'localPaths',
  ) => Promise<SiteMutationResult | undefined>;
}

export function useSites({
  sites,
  recentSiteIds,
  refreshSites,
  reportError,
  onSecretNotPersisted,
  sitesApi = api.sites,
}: UseSitesOptions): SitesModel {
  const orderedSites = useMemo(
    () => orderConnectableSites(sites, recentSiteIds),
    [recentSiteIds, sites],
  );
  const connectableSites = useMemo(
    () => sites.filter((site) => site.kind !== 'folder' && site.kind !== 'local'),
    [sites],
  );
  const recentSites = useMemo(
    () =>
      recentSiteIds
        .map((id) => connectableSites.find((site) => site.id === id))
        .filter((site): site is ManagedSite => site != null)
        .slice(0, QUICKLIST_LIMIT),
    [connectableSites, recentSiteIds],
  );
  const localPaths = useMemo(() => sites.filter((site) => site.kind === 'local'), [sites]);

  const refreshAfterSuccess = useCallback(
    async (
      operation: Promise<SiteMutationResult>,
      { returnResult = false, secret = false }: RefreshOptions = {},
    ) => {
      const result = await operation;
      if (!result.ok) {
        // Declining the backend's confirmation is not a failure to report: the
        // user cancelled it themselves and nothing was saved.
        if (!returnResult && result.errorCode !== 'cancelled')
          reportError(commandResultError(result));
        return returnResult ? result : undefined;
      }
      if (secret && result.secretNotPersisted) onSecretNotPersisted();
      await refreshSites();
      return returnResult ? result : undefined;
    },
    [onSecretNotPersisted, refreshSites, reportError],
  );

  return {
    allEntries: sites,
    connectableSites,
    localPaths,
    orderedSites,
    recentSites,
    saveSite: (payload: SavedSite) =>
      refreshAfterSuccess(sitesApi.save(payload), { returnResult: true, secret: true }),
    deleteSite: (id: string) => refreshAfterSuccess(sitesApi.delete(id), { returnResult: true }),
    saveFolder: (payload: SavedSite) =>
      refreshAfterSuccess(sitesApi.saveFolder(payload), { returnResult: true }),
    deleteFolder: (id: string) =>
      refreshAfterSuccess(sitesApi.deleteFolder(id), { returnResult: true }),
    applyLayout: (layout: SiteLayout, managerScope?: 'bookmarks' | 'localPaths') =>
      refreshAfterSuccess(sitesApi.applyLayout(layout, managerScope), { returnResult: true }),
  };
}
