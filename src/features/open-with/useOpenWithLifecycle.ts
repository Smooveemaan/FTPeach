import type { Dispatch, SetStateAction } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../platform/api/index.ts';
import type {
  CommandResult,
  OpenWithChange,
  OpenWithProgress,
} from '../../platform/ipcContracts.ts';
import { reportAsyncFailure, reportRejection } from '../../shared/asyncFailure.ts';
import { commandResultError } from '../../shared/errorMessages.ts';
import type { PaneId } from '../../shared/paneContracts.ts';
import { activeTransferForTarget, subscribeTransferStructure } from '../transfers/transferStore.ts';

interface ConnectionTab {
  panes: Record<PaneId, { kind: string; status: string; connectionId: string | null }>;
}

export interface OpenWithTarget {
  path: string;
  /** The program the user just chose; otherwise the extension's association. */
  application?: string | undefined;
  /** Windows' own chooser picks the program, the association is not used. */
  choose?: boolean | undefined;
  size?: number | undefined;
  connectionId: string;
  paneId: PaneId;
  tabId: string;
}

export interface OpenWithWatch {
  localPath: string;
  remotePath: string;
  name: string;
  connectionId: string;
  paneId: PaneId;
  tabId: string;
  /** Upload further saved revisions of this copy without prompting. */
  autoUpload?: boolean | undefined;
}

export interface OpenWithUploadResult {
  ok: boolean;
  skipped?: boolean | undefined;
  alreadyRunning?: boolean | undefined;
}

export interface OpenWithLifecycleOptions {
  /** Upload saved changes to every watched copy without prompting. */
  autoUploadAll?: boolean | undefined;
  /** Sends a watched copy back to its server folder. */
  uploadCopy?: ((watch: OpenWithWatch) => Promise<OpenWithUploadResult>) | undefined;
  /** Runs after an upload attempt settles its sync status (such as refreshing the pane). */
  afterUpload?: ((watch: OpenWithWatch) => unknown) | undefined;
}

export interface OpenWithOpened {
  id: string;
  localPath: string;
  remotePath: string;
}

interface OpenWithApi {
  stop: (id: string) => Promise<unknown>;
  markSynced: (id: string, revision: string) => Promise<CommandResult>;
  onChanged: (callback: (payload: OpenWithChange) => void) => () => void;
  onProgress: (callback: (payload: OpenWithProgress) => void) => () => void;
  start: (
    connectionId: string,
    remotePath: string,
    id: string,
    application: string | null,
  ) => Promise<CommandResult & { localPath?: string }>;
}

const sameChange = (a: OpenWithChange, b: OpenWithChange) =>
  a.id === b.id && a.revision === b.revision;

/** Queues `change`, replacing an older revision of the same copy in place. */
export function enqueueChange(
  queue: readonly OpenWithChange[],
  change: OpenWithChange,
): OpenWithChange[] {
  return queue.some((queued) => queued.id === change.id)
    ? queue.map((queued) => (queued.id === change.id ? change : queued))
    : [...queue, change];
}

export function collectLiveConnectionIds(tabs: readonly ConnectionTab[]): Set<string> {
  return new Set(
    tabs.flatMap((tab) =>
      (['a', 'b'] as const)
        .filter(
          (paneId) =>
            tab.panes[paneId].kind === 'remote' && tab.panes[paneId].status === 'connected',
        )
        .map((paneId) => tab.panes[paneId].connectionId)
        .filter((id): id is string => id != null),
    ),
  );
}

export interface OpenWithLifecycleModel {
  target: OpenWithTarget | null;
  setTarget: Dispatch<SetStateAction<OpenWithTarget | null>>;
  watches: Record<string, OpenWithWatch>;
  /** The oldest change still waiting for an answer. */
  changed: OpenWithChange | null;
  /** Closes the question about `change`; the copy keeps its unsynced edits. */
  dismissChanged: (change: OpenWithChange) => void;
  /** Records that exactly this revision is now on the server. */
  confirmUploaded: (change: OpenWithChange) => void;
  /** Asks about a change again after its upload failed. */
  retryChanged: (change: OpenWithChange) => void;
  /** This copy's upload has started; its later revisions wait for it. */
  uploadStarted: (change: OpenWithChange) => void;
  /** The upload settled, whatever the outcome; the copy can be asked about again. */
  uploadSettled: (change: OpenWithChange) => void;
  /** Enables or disables automatic upload for further saves of one watched copy. */
  setWatchAutoUpload: (id: string, autoUpload: boolean) => void;
  /** Uploads `change` for its watched copy, retrying via the prompt on failure. */
  uploadChanged: (change: OpenWithChange) => void;
  registerOpened: ({ id, localPath, remotePath }: OpenWithOpened) => void;
}

export function useOpenWithLifecycle(
  tabs: readonly ConnectionTab[],
  openWithApi: OpenWithApi = api.openWith,
  options?: OpenWithLifecycleOptions,
): OpenWithLifecycleModel {
  const [target, setTarget] = useState<OpenWithTarget | null>(null);
  const [watches, setWatches] = useState<Record<string, OpenWithWatch>>({});
  // One entry per copy, in the order the copies changed. A newer revision
  // replaces the queued one in place, so every edited copy is asked about
  // once and none is lost while another question is open.
  const [pending, setPending] = useState<OpenWithChange[]>([]);
  // Copies whose upload is in flight. The question closes as soon as the user
  // answers it, so a save made while the upload runs would otherwise be asked
  // about immediately and refused, because a transfer to that same file is
  // already active — leaving the user to click Upload until it happens to go
  // through. The newer revision waits here instead and is asked about once.
  const [uploading, setUploading] = useState<Record<string, true>>({});
  // Revisions whose upload or sync acknowledgement failed: they fall back to
  // the confirmation dialog rather than looping automatic retries in the background.
  const [manualRevisions, setManualRevisions] = useState<Record<string, string>>({});
  const inFlightRef = useRef<Set<string>>(new Set());
  const watchesRef = useRef(watches);
  watchesRef.current = watches;
  const uploadCopyRef = useRef(options?.uploadCopy);
  uploadCopyRef.current = options?.uploadCopy;
  const afterUploadRef = useRef(options?.afterUpload);
  afterUploadRef.current = options?.afterUpload;

  useEffect(
    () =>
      openWithApi.onChanged(({ id, revision }) => {
        if (!watchesRef.current[id]) return;
        setManualRevisions((current) => {
          if (!(id in current)) return current;
          const next = { ...current };
          delete next[id];
          return next;
        });
        setPending((queue) => enqueueChange(queue, { id, revision }));
      }),
    [openWithApi],
  );

  useEffect(() => {
    const liveConnectionIds = collectLiveConnectionIds(tabs);
    const staleIds = Object.entries(watchesRef.current)
      .filter(([, watch]) => !liveConnectionIds.has(watch.connectionId))
      .map(([id]) => id);
    if (staleIds.length === 0) return;

    staleIds.forEach((id) => reportRejection(openWithApi.stop(id)));
    const liveWatches = { ...watchesRef.current };
    staleIds.forEach((id) => delete liveWatches[id]);
    watchesRef.current = liveWatches;
    setPending((queue) => queue.filter((change) => !staleIds.includes(change.id)));
    setManualRevisions((current) => {
      if (!staleIds.some((id) => id in current)) return current;
      const next = { ...current };
      staleIds.forEach((id) => delete next[id]);
      return next;
    });
    setWatches((currentWatches) => {
      const next = { ...currentWatches };
      staleIds.forEach((id) => delete next[id]);
      return next;
    });
  }, [openWithApi, tabs]);

  const registerOpened = useCallback(
    ({ id, localPath, remotePath }: OpenWithOpened) => {
      if (!target) return;
      const name = remotePath.split('/').filter(Boolean).pop() || remotePath;
      // A reused copy keeps the pane that first opened it: its edits go up
      // through that connection, and stop being watched when it closes.
      setWatches((current) => ({
        [id]: {
          localPath,
          remotePath,
          name,
          connectionId: target.connectionId,
          paneId: target.paneId,
          tabId: target.tabId,
        },
        ...current,
      }));
      setTarget(null);
    },
    [target],
  );

  const dismissChanged = useCallback((change: OpenWithChange) => {
    setPending((queue) => queue.filter((queued) => !sameChange(queued, change)));
  }, []);

  const retryChanged = useCallback((change: OpenWithChange) => {
    // A copy no longer watched has no question to show; its edits wait for
    // recovery instead of blocking the queue.
    if (!watchesRef.current[change.id]) return;
    setManualRevisions((current) =>
      current[change.id] === change.revision
        ? current
        : { ...current, [change.id]: change.revision },
    );
    setPending((queue) =>
      queue.some((queued) => queued.id === change.id) ? queue : [...queue, change],
    );
  }, []);

  const uploadStarted = useCallback((change: OpenWithChange) => {
    inFlightRef.current.add(change.id);
    setUploading((current) => (current[change.id] ? current : { ...current, [change.id]: true }));
  }, []);

  const uploadSettled = useCallback((change: OpenWithChange) => {
    inFlightRef.current.delete(change.id);
    setUploading((current) => {
      if (!current[change.id]) return current;
      const next = { ...current };
      delete next[change.id];
      return next;
    });
  }, []);

  const setWatchAutoUpload = useCallback((id: string, autoUpload: boolean) => {
    setWatches((current) => {
      const existing = current[id];
      if (!existing || Boolean(existing.autoUpload) === autoUpload) return current;
      return { ...current, [id]: { ...existing, autoUpload } };
    });
  }, []);

  const syncUploaded = useCallback(
    (change: OpenWithChange): Promise<void> =>
      openWithApi
        .markSynced(change.id, change.revision)
        .then((result) => {
          if (!result.ok) {
            retryChanged(change);
            reportAsyncFailure(commandResultError(result));
          }
        })
        .catch((error: unknown) => {
          retryChanged(change);
          reportAsyncFailure(error);
        }),
    [openWithApi, retryChanged],
  );

  const confirmUploaded = useCallback(
    (change: OpenWithChange) => reportRejection(syncUploaded(change)),
    [syncUploaded],
  );

  const deferredUnsubscribersRef = useRef(new Set<() => void>());
  useEffect(
    () => () => {
      for (const unsubscribe of deferredUnsubscribersRef.current) unsubscribe();
      deferredUnsubscribersRef.current.clear();
    },
    [],
  );

  const deferUntilTargetIdle = useCallback(
    (watch: OpenWithWatch, change: OpenWithChange) => {
      const targetKey = `remote:${watch.connectionId}:${watch.remotePath}`;
      if (!activeTransferForTarget(targetKey)) {
        retryChanged(change);
        return;
      }
      let unsubscribe = () => {};
      const check = () => {
        if (activeTransferForTarget(targetKey)) return;
        unsubscribe();
        deferredUnsubscribersRef.current.delete(unsubscribe);
        retryChanged(change);
      };
      unsubscribe = subscribeTransferStructure(check);
      deferredUnsubscribersRef.current.add(unsubscribe);
      check();
    },
    [retryChanged],
  );

  const uploadChanged = useCallback(
    (change: OpenWithChange) => {
      const watch = watchesRef.current[change.id];
      if (!watch || inFlightRef.current.has(change.id)) return;
      const run = uploadCopyRef.current;
      if (!run) {
        retryChanged(change);
        return;
      }
      dismissChanged(change);
      uploadStarted(change);
      reportRejection(
        Promise.resolve()
          .then(() => run(watch))
          .catch((error: unknown) => {
            retryChanged(change);
            throw error;
          })
          .then((result) => {
            // Only the revision this upload started for counts as uploaded;
            // wait for markSynced to settle before releasing the copy so a
            // failed acknowledgement cannot re-queue a stale revision after a
            // newer save has already started.
            const synced = result.ok ? syncUploaded(change) : undefined;
            if (!result.ok && !result.skipped) {
              if (result.alreadyRunning) deferUntilTargetIdle(watch, change);
              else retryChanged(change);
            }
            return Promise.all([synced, afterUploadRef.current?.(watch)]);
          })
          .finally(() => uploadSettled(change)),
      );
    },
    [
      deferUntilTargetIdle,
      dismissChanged,
      retryChanged,
      syncUploaded,
      uploadSettled,
      uploadStarted,
    ],
  );

  const autoUploadAll = Boolean(options?.autoUploadAll);
  const hasUploadHandler = Boolean(options?.uploadCopy);
  const canAutoUpload = (change: OpenWithChange) =>
    hasUploadHandler &&
    !uploading[change.id] &&
    manualRevisions[change.id] !== change.revision &&
    (autoUploadAll || Boolean(watches[change.id]?.autoUpload));

  useEffect(() => {
    for (const change of pending) {
      if (
        hasUploadHandler &&
        Boolean(watchesRef.current[change.id]) &&
        !uploading[change.id] &&
        !inFlightRef.current.has(change.id) &&
        manualRevisions[change.id] !== change.revision &&
        (autoUploadAll || Boolean(watches[change.id]?.autoUpload))
      ) {
        uploadChanged(change);
      }
    }
  }, [
    autoUploadAll,
    hasUploadHandler,
    manualRevisions,
    pending,
    uploadChanged,
    uploading,
    watches,
  ]);

  return {
    target,
    setTarget,
    watches,
    changed: pending.find((change) => !uploading[change.id] && !canAutoUpload(change)) ?? null,
    dismissChanged,
    confirmUploaded,
    retryChanged,
    uploadStarted,
    uploadSettled,
    setWatchAutoUpload,
    uploadChanged,
    registerOpened,
  };
}
