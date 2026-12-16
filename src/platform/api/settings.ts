import {
  checkedResponse,
  commandFailure,
  isCommandErrorCode,
  isCommandRecord,
  isStringArray,
  normalizeCommandError,
  readyUnsubscribe,
} from '../ipcContracts.ts';
import type {
  CommandErrorCode,
  CommandResult,
  EventRegistrar,
  EventSubscription,
  InvokeFn,
} from '../ipcContracts.ts';
import { reportAsyncFailure } from '../../shared/asyncFailure.ts';
import { isStorageWarnings, storageWarningText } from '../../shared/errorMessages.ts';

export interface AppSettings {
  recentSiteIds?: string[];
  saveSessionOnExit?: boolean;
  autoReconnectTabs?: boolean;
  defaultLocalPath?: string;
  ftpActiveMode?: boolean;
  connectTimeout?: number;
  [key: string]: unknown;
}

/**
 * What `settings_set` resolves to. On success the backend echoes the whole
 * settings map back, which is why the index signature is here and why `ok` is
 * optional: a successful response carries no `ok` at all. A failed one is a
 * plain {@link CommandResult}, so `ok: false`, `error` and `errorCode` are the
 * only fields that can be relied on then.
 */
export interface SettingsSetResult extends AppSettings {
  ok?: boolean | undefined;
  error?: string | undefined;
  errorCode?: CommandErrorCode | undefined;
  proxyPasswordSet?: boolean | undefined;
}

/** What a settings export or import covers: `app_export_settings` / `app_import_preview`. */
export interface SettingsTransferOptions {
  includeSettings: boolean;
  includeBookmarks: boolean;
  includeLocalPaths: boolean;
}
/** The bookmarks' saved passwords, sealed into an export with a password of its own. */
export interface ExportSecrets {
  password: string;
  /** Leave out the passwords this computer cannot open instead of refusing. */
  skipUnreadable: boolean;
}
export type ExportSettingsResult = CommandResult & {
  canceled?: boolean;
  /** Passwords and passphrases sealed into the file. */
  secrets?: number;
};
/** A file chosen and checked; nothing is imported yet. */
export type ImportPreviewResult = CommandResult & {
  canceled?: boolean;
  /** The file has saved passwords for the bookmarks being imported. */
  hasSecrets?: boolean;
};
export type ImportSettingsResult = CommandResult & {
  canceled?: boolean;
  settings?: AppSettings;
  sitesAdded?: number;
  sitesSkipped?: number;
  secretsSaved?: number;
  flagsRestored?: number;
  /** Bookmarks whose password stayed behind: the file sends them elsewhere. */
  scopeMismatches?: string[];
  /** Duplicates whose passwords had no single bookmark here to go to. */
  unmatched?: string[];
  issues?: string[];
};

/**
 * Settings that protect the user, and the proxy's address with its password:
 * `settings_set` refuses to relax the first or to move the saved password.
 * The proxy's switch goes with its address, so the two are checked together.
 */
const SECURITY_SETTINGS = new Set([
  'showSecurityConfirmations',
  'strictHostKeyCheck',
  'vaultAutoLockMinutes',
  'proxyEnabled',
  'proxyType',
  'proxyHost',
  'proxyPort',
  'proxyUsername',
  'proxyPassword',
  'removeProxyPassword',
]);

/**
 * The value a `settings_set_security` grant is bound to. A new proxy password
 * is named only by whether there is one, never sent here.
 */
export function securityAuthorizationTarget(patch: Record<string, unknown>): string {
  return JSON.stringify(
    typeof patch.proxyPassword === 'string'
      ? { ...patch, proxyPassword: patch.proxyPassword !== '' }
      : patch,
  );
}

/**
 * Asks the backend for a grant, which it confirms with the user in its own
 * window first. Rejects when the user declines.
 */
export type AuthorizeSensitive = (operation: string, target: string) => Promise<string>;

/** A relaxation of the protected settings the user has already confirmed. */
interface ConfirmedSecurityChange {
  patch: Record<string, unknown>;
  token: string;
}

function isAppSettings(value: unknown): value is AppSettings {
  if (!isCommandRecord(value)) return false;
  // Only the three declared fields are checked. The rest of the map is
  // deliberately `unknown`: `normalizeSettings` in useSettings.ts already
  // reads every one of them defensively, and duplicating that list here would
  // be a second place to update for every new setting.
  return (
    (value.recentSiteIds === undefined || isStringArray(value.recentSiteIds)) &&
    (value.saveSessionOnExit === undefined || typeof value.saveSessionOnExit === 'boolean') &&
    (value.autoReconnectTabs === undefined || typeof value.autoReconnectTabs === 'boolean')
  );
}

function isSettingsSetResult(value: unknown): value is SettingsSetResult {
  return (
    isAppSettings(value) &&
    (value.ok === undefined || typeof value.ok === 'boolean') &&
    (value.error === undefined || typeof value.error === 'string') &&
    (value.errorCode === undefined || isCommandErrorCode(value.errorCode)) &&
    (value.proxyPasswordSet === undefined || typeof value.proxyPasswordSet === 'boolean')
  );
}

export function createSettingsApi(
  invoke: InvokeFn,
  authorize?: AuthorizeSensitive,
  onEvent?: EventRegistrar,
  storeEpoch?: () => number,
) {
  /**
   * The settings dialog asks for the confirmation at the switch the user
   * flips, not when they press Save, so each confirmed toggle keeps its own
   * grant here until Save. All pre-confirmed toggles are applied together
   * ahead of the rest of the patch: applying another protected setting first
   * withdraws remaining grants.
   */
  const confirmed = new Map<string, ConfirmedSecurityChange>();
  let confirmedGeneration = 0;
  let inFlightGet: Promise<AppSettings> | null = null;
  let inFlightEpoch = -1;
  const evictKey = (key: string) => {
    const existing = confirmed.get(key);
    if (!existing) return;
    for (const sibling of Object.keys(existing.patch)) {
      if (confirmed.get(sibling) === existing) confirmed.delete(sibling);
    }
  };

  const applySecurity = (
    patch: Record<string, unknown>,
    authorizationToken?: string,
    extraAuthorizationTokens?: string[],
  ) =>
    checkedResponse(
      'settings_set_security',
      invoke(
        'settings_set_security',
        authorizationToken === undefined
          ? { patch }
          : extraAuthorizationTokens && extraAuthorizationTokens.length > 0
            ? { patch, authorizationToken, extraAuthorizationTokens }
            : { patch, authorizationToken },
      ),
      isSettingsSetResult,
      (raw): SettingsSetResult => ({ ...commandFailure('settings_set_security', raw) }),
    );

  return {
    get: (): Promise<AppSettings> => {
      const epoch = storeEpoch?.() ?? 0;
      if (inFlightGet && inFlightEpoch === epoch) return inFlightGet;
      // A settings map that cannot be read is not a failure the caller can act
      // on — the defaults in `useSettings` cover it — so this normalizes to an
      // empty map rather than widening the type with a CommandResult.
      const request = checkedResponse(
        'settings_get',
        invoke('settings_get'),
        isAppSettings,
        (): AppSettings => ({}),
      )
        .then((settings) => {
          if (isStorageWarnings(settings.storageWarnings) && settings.storageWarnings.length > 0)
            reportAsyncFailure(storageWarningText(settings.storageWarnings), 'storage-warnings');
          return settings;
        })
        .finally(() => {
          if (inFlightGet === request) inFlightGet = null;
        });
      inFlightGet = request;
      inFlightEpoch = epoch;
      return request;
    },
    /**
     * Confirms a change that would relax protection at the moment the user
     * makes it, rather than when the dialog is saved. Each confirmed toggle's
     * grant is kept for the save that follows, so the user is asked once per
     * switch, while they are looking at it and in the language shown.
     */
    confirmSecurityChange: async (patch: Record<string, unknown>): Promise<CommandResult> => {
      const keys = Object.keys(patch);
      for (const key of keys) evictKey(key);
      if (!authorize) return { ok: true };
      const startedGeneration = confirmedGeneration;
      try {
        const token = await authorize('settings_set_security', securityAuthorizationTarget(patch));
        if (confirmedGeneration === startedGeneration) {
          const entry: ConfirmedSecurityChange = { patch, token };
          for (const key of keys) confirmed.set(key, entry);
        }
        return { ok: true };
      } catch (rawError) {
        const error = normalizeCommandError(rawError);
        return { ok: false, error: error.message, errorCode: error.code };
      }
    },
    /** Forgets one confirmed change (by setting key) or every pending one. */
    releaseSecurityChange: (key?: string): void => {
      if (key === undefined) {
        confirmedGeneration += 1;
        confirmed.clear();
      } else {
        evictKey(key);
      }
    },
    set: async (patch: Record<string, unknown>): Promise<SettingsSetResult> => {
      inFlightGet = null;
      try {
        // The backend confirms relaxing protection itself, in its own window,
        // so these settings travel through their own command first. If that is
        // cancelled, nothing else from the patch is saved either.
        const security = Object.fromEntries(
          Object.entries(patch).filter(([key]) => SECURITY_SETTINGS.has(key)),
        );
        confirmedGeneration += 1;
        const held = new Set(confirmed.values());
        confirmed.clear();
        if (Object.keys(security).length > 0) {
          const preconfirmed = [...held].filter(
            (entry) =>
              Object.keys(entry.patch).length > 0 &&
              Object.entries(entry.patch).every(
                ([key, value]) => key in security && security[key] === value,
              ),
          );
          if (preconfirmed.length > 0) {
            const mergedPatch = Object.assign(
              {},
              ...preconfirmed.map((entry) => entry.patch),
            ) as Record<string, unknown>;
            const [first, ...rest] = preconfirmed;
            const applied = await applySecurity(
              mergedPatch,
              first!.token,
              rest.length > 0 ? rest.map((entry) => entry.token) : undefined,
            );
            if (applied.ok !== false) {
              for (const key of Object.keys(mergedPatch)) delete security[key];
            } else if (applied.errorCode !== 'permissionDenied') {
              return applied;
            }
            // A grant the backend no longer honours — it expired, or the vault
            // was locked since — is not a failure to report: the change falls
            // through to the path below, which asks for it again.
          }
          if (Object.keys(security).length > 0) {
            const applied = await applySecurity(security);
            if (applied.ok === false) return applied;
          }
        }
        const rest = Object.fromEntries(
          Object.entries(patch).filter(([key]) => !SECURITY_SETTINGS.has(key)),
        );
        return await checkedResponse(
          'settings_set',
          invoke('settings_set', { patch: rest }),
          isSettingsSetResult,
          (raw): SettingsSetResult => ({ ...commandFailure('settings_set', raw) }),
        );
      } finally {
        inFlightGet = null;
      }
    },
    revealProxyPassword: (): Promise<string | null | CommandResult> =>
      checkedResponse(
        'settings_reveal_proxy_password',
        invoke('settings_reveal_proxy_password'),
        (value): value is string | null => value === null || typeof value === 'string',
        (raw) => commandFailure('settings_reveal_proxy_password', raw),
      ),
    onExtendedLoggingExpired: onEvent
      ? onEvent<unknown>('settings:extended-logging-expired', (_value): _value is unknown => true)
      : ((() => readyUnsubscribe(() => {})) as EventSubscription<unknown>),
  };
}
