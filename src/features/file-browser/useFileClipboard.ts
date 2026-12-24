import type { MouseEvent, MutableRefObject } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DragEntry, DragInfo, DropMenu } from './components/useDragMove.ts';
import { useDragMove } from './components/useDragMove.ts';
import { api } from '../../platform/api/index.ts';
import { hostPlatform } from '../../platform/os.ts';
import { reportAsyncFailure, reportRejection } from '../../shared/asyncFailure.ts';
import { commandResultError } from '../../shared/errorMessages.ts';
import { canMoveBetween } from '../../shared/movePolicy.ts';
import type { TransfersModel } from '../transfers/index.ts';
import { resolveDropAction } from './components/dropAction.ts';
import { paneJoin } from './panes/paneBackend.ts';
import type { PaneId, PaneState } from './panes/paneModel.ts';
import { PANE_IDS } from './panes/paneModel.ts';
import type { PanesModel } from './usePanes.ts';

interface ClipboardState {
  id: PaneId;
  tabId?: string;
  pane: PaneState;
  mode: 'copy' | 'cut';
}

interface FileClipboardOptions {
  browser: Pick<PanesModel, 'panes' | 'canCopyBetween' | 'refreshPaneIfAt'> &
    Partial<Pick<PanesModel, 'tabs' | 'activeTabId'>>;
  transfers: Pick<TransfersModel, 'copyEntries'>;
}

export interface FileClipboardModel {
  copyToClipboard: (id: PaneId, pane: PaneState) => void;
  cutToClipboard: (id: PaneId, pane: PaneState) => void;
  canPaste: (targetPane: PaneState) => boolean;
  cutNames: (pane: PaneState) => ReadonlySet<string> | undefined;
  pasteClipboard: (targetId: PaneId, targetPane: PaneState, options?: { move?: boolean }) => void;
  copySelectedWithConfirm: (
    sourcePane: PaneState,
    targetPane: PaneState,
    refreshSource: () => unknown,
    refreshTarget: () => unknown,
  ) => Promise<void>;
  dragMove: {
    startDrag: (side: PaneId, names: string[], entry: DragEntry, e: MouseEvent) => void;
    cancelDrag: () => void | undefined;
    ghostRef: MutableRefObject<HTMLDivElement | null>;
    dragInfo: DragInfo | null;
    dropMenu: DropMenu | null;
    closeDropMenu: () => void;
  };
  outboundDragRef: MutableRefObject<boolean>;
}

export function useFileClipboard({ browser, transfers }: FileClipboardOptions): FileClipboardModel {
  const { t } = useTranslation();
  const { panes, tabs, activeTabId, canCopyBetween, refreshPaneIfAt } = browser;
  const { copyEntries } = transfers;
  const currentBrowser = useRef(browser);
  currentBrowser.current = browser;
  const localPathA = panes.a.kind === 'local' ? panes.a.path : '';
  const localPathB = panes.b.kind === 'local' ? panes.b.path : '';

  const watchReadyRef = useRef<Promise<boolean> | null>(null);
  const watchRevisionRef = useRef(0);
  const watchedPathsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (hostPlatform() !== 'linux') return;
    let disposed = false;
    const pendingPaths = new Set<string>();
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const flushPending = () => {
      debounceTimer = null;
      if (disposed || pendingPaths.size === 0) return;
      const paths = [...pendingPaths];
      pendingPaths.clear();
      const current = currentBrowser.current;
      for (const id of PANE_IDS) {
        const pane = current.panes[id];
        if (pane.kind === 'local' && paths.includes(pane.path)) {
          reportRejection(current.refreshPaneIfAt(id, pane.path));
        }
      }
    };
    const stop = api.fsLocal.onDirectoryChanged((path) => {
      if (disposed) return;
      pendingPaths.add(path);
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(flushPending, 150);
    });
    watchReadyRef.current = stop.ready;
    return () => {
      disposed = true;
      watchRevisionRef.current += 1;
      watchedPathsRef.current = new Set();
      watchReadyRef.current = null;
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      pendingPaths.clear();
      stop();
      reportRejection(
        api.fsLocal.watchDirectories([]).then((result) => {
          if (!result.ok) reportAsyncFailure(commandResultError(result));
        }),
      );
    };
  }, []);

  useEffect(() => {
    if (hostPlatform() !== 'linux') return;
    const revision = (watchRevisionRef.current += 1);
    const nextPaths = [...new Set([localPathA, localPathB].filter(Boolean))];
    const prevPaths = watchedPathsRef.current;
    const addedPaths = nextPaths.filter((path) => !prevPaths.has(path));
    watchedPathsRef.current = new Set(nextPaths);
    const readyPromise = watchReadyRef.current ?? Promise.resolve(true);
    reportRejection(
      readyPromise.then(async (ready) => {
        if (!ready || revision !== watchRevisionRef.current) return;
        const result = await api.fsLocal.watchDirectories(nextPaths);
        if (!result.ok) {
          reportAsyncFailure(commandResultError(result));
          return;
        }
        if (revision !== watchRevisionRef.current || addedPaths.length === 0) return;
        // Close the gap between newly opened panes' initial listing and the monitor becoming ready.
        const current = currentBrowser.current;
        for (const id of PANE_IDS) {
          const pane = current.panes[id];
          if (pane.kind === 'local' && addedPaths.includes(pane.path)) {
            reportRejection(current.refreshPaneIfAt(id, pane.path));
          }
        }
      }),
    );
  }, [localPathA, localPathB]);

  const refreshLocalPanes = useCallback(() => {
    for (const id of PANE_IDS) {
      const pane = panes[id];
      if (pane.kind === 'local' && pane.path) {
        reportRejection(refreshPaneIfAt(id, pane.path));
      }
    }
  }, [panes, refreshPaneIfAt]);

  useEffect(() => {
    if (hostPlatform() !== 'linux') return;
    // The desktop can finish moving local files after the native drag has ended.
    window.addEventListener('focus', refreshLocalPanes);
    return () => window.removeEventListener('focus', refreshLocalPanes);
  }, [refreshLocalPanes]);

  const [clipboard, setClipboard] = useState<ClipboardState | null>(null);

  const copyToClipboard = (id: PaneId, pane: PaneState) =>
    setClipboard({
      id,
      ...(activeTabId === undefined ? {} : { tabId: activeTabId }),
      pane,
      mode: 'copy',
    });

  const cutToClipboard = (id: PaneId, pane: PaneState) =>
    setClipboard({
      id,
      ...(activeTabId === undefined ? {} : { tabId: activeTabId }),
      pane,
      mode: 'cut',
    });

  const hasLiveSource = (sourcePane: PaneState): boolean => {
    if (sourcePane.kind !== 'remote') return true;
    const connectionId = sourcePane.connectionId;
    if (!connectionId) return false;
    const allPanes = tabs
      ? tabs.flatMap((tab) => PANE_IDS.map((paneId) => tab.panes[paneId]))
      : PANE_IDS.map((paneId) => panes[paneId]);
    return allPanes.some(
      (pane) =>
        pane.kind === 'remote' && pane.status === 'connected' && pane.connectionId === connectionId,
    );
  };

  const cutNames = (pane: PaneState): ReadonlySet<string> | undefined =>
    clipboard &&
    clipboard.mode === 'cut' &&
    hasLiveSource(clipboard.pane) &&
    clipboard.pane.kind === pane.kind &&
    clipboard.pane.connectionId === pane.connectionId &&
    clipboard.pane.path === pane.path
      ? clipboard.pane.selected
      : undefined;
  const canPaste = (targetPane: PaneState) =>
    !!clipboard &&
    clipboard.pane.selected.size > 0 &&
    hasLiveSource(clipboard.pane) &&
    canCopyBetween(clipboard.pane, targetPane);
  const pasteClipboard = (
    targetId: PaneId,
    targetPane: PaneState,
    options?: { move?: boolean },
  ) => {
    const pasted = clipboard;
    if (
      !pasted ||
      pasted.pane.selected.size === 0 ||
      !hasLiveSource(pasted.pane) ||
      !canCopyBetween(pasted.pane, targetPane)
    )
      return;
    const { id: sourceId, tabId: sourceTabId, pane: sourcePane, mode } = pasted;
    const targetTabId = activeTabId;
    const isMove = options?.move ?? mode === 'cut';
    // The cut stays on the clipboard, so the user can still copy it instead.
    if (isMove && !canMoveBetween(sourcePane, targetPane)) {
      reportAsyncFailure(t('errors.moveBetweenEndpoints'));
      return;
    }
    reportRejection(
      copyEntries({
        sourcePane,
        targetPane,
        names: [...sourcePane.selected],
        move: isMove,
        refreshSource: () =>
          sourceTabId === undefined
            ? refreshPaneIfAt(sourceId, sourcePane.path)
            : refreshPaneIfAt(sourceId, sourcePane.path, sourceTabId),
        refreshTarget: () =>
          targetTabId === undefined
            ? refreshPaneIfAt(targetId, targetPane.path)
            : refreshPaneIfAt(targetId, targetPane.path, targetTabId),
      }).then((result) => {
        // A skipped or refused move leaves the cut available for another try.
        if (isMove && result.ok && !result.sourceRetained)
          setClipboard((current) => (current === pasted ? null : current));
      }),
    );
  };

  // Set while a native OS drag session is live, after the user dragged a
  // remote file past the window edge. useFileDragDrop checks this to avoid
  // mistaking our own outbound drag for an inbound OS file drop when the
  // cursor re-enters the window mid-drag.
  const outboundDragRef = useRef(false);

  // Delivery is lazy (see native_drag::windows on the Rust side): the native
  // drag starts immediately, and the OS only pulls file bytes from us once a
  // drop target actually asks for them. That's what lets this call happen
  // synchronously off the mouse event with no download beforehand -- Windows'
  // DoDragDrop must be entered while the mouse button is still physically
  // held, which an upfront download would almost always race and lose.
  const startNativeDragOut = async (pane: PaneState, names: string[]) => {
    if (!pane.connectionId) return;
    const connectionId = pane.connectionId;
    const entriesByName = new Map(pane.entries.map((entry) => [entry.name, entry]));
    const files = [];
    for (const name of names) {
      const entry = entriesByName.get(name);
      if (!entry) return;
      files.push({
        remotePath: paneJoin(pane, entry.name),
        name: entry.name,
        size: entry.size,
        isDirectory: entry.isDirectory,
        modifiedAt:
          typeof entry.modifiedAt === 'string' && entry.modifiedAtPrecision !== 'coarse'
            ? entry.modifiedAt
            : undefined,
      });
    }
    outboundDragRef.current = true;
    document.body.classList.add('native-drag-active');
    dragMove.beginNativeDrag();

    try {
      const result = await api.dragOut.start(connectionId, pane.protocol ?? 'ftp', files);
      if (!result.ok) reportAsyncFailure(commandResultError(result));
    } catch (error) {
      reportAsyncFailure(error);
    } finally {
      dragMove.cancelDrag();
      outboundDragRef.current = false;
      document.body.classList.remove('native-drag-active');
    }
  };

  // The local counterpart: the files are already on disk, so the shell does
  // the copying and there is nothing to stream, report or cancel. Still
  // marked outbound, for the same reason the remote drag is -- the cursor
  // re-entering the window mid-drag must not read as an inbound OS drop.
  const startLocalDragOut = async (pane: PaneState, names: string[]) => {
    const entryNames = new Set(pane.entries.map((entry) => entry.name));
    const paths: string[] = [];
    for (const name of names) {
      if (!entryNames.has(name)) return;
      paths.push(paneJoin(pane, name));
    }
    if (paths.length === 0) return;
    outboundDragRef.current = true;
    document.body.classList.add('native-drag-active');
    dragMove.beginNativeDrag();

    try {
      const result = await api.dragOut.startLocal(paths);
      if (!result.ok) reportAsyncFailure(commandResultError(result));
    } catch (error) {
      reportAsyncFailure(error);
    } finally {
      dragMove.cancelDrag();
      outboundDragRef.current = false;
      document.body.classList.remove('native-drag-active');
      if (hostPlatform() === 'linux') refreshLocalPanes();
    }
  };

  const dragMove = useDragMove(
    ({ sourceSide, names, targetSide, targetFolder, isMove }) => {
      const sourcePane = panes[sourceSide];
      const targetPane = panes[targetSide];
      reportRejection(
        copyEntries({
          sourcePane,
          targetPane,
          names,
          targetFolder,
          move: isMove,
          refreshSource: () => refreshPaneIfAt(sourceSide, sourcePane.path),
          refreshTarget: () => refreshPaneIfAt(targetSide, targetPane.path),
        }),
      );
    },
    {
      resolveAction: (sourceId, targetId, folder, names, keys) =>
        canCopyBetween(panes[sourceId], panes[targetId])
          ? resolveDropAction(panes[sourceId], panes[targetId], folder, names, keys)
          : 'invalid',
      onDragLeaveWindow: ({ side, names }) => {
        const pane = panes[side];
        if (pane.kind === 'local') {
          if (!pane.path) return;
          void startLocalDragOut(pane, names);
          return;
        }
        if (!pane.connectionId) return;
        void startNativeDragOut(pane, names);
      },
    },
  );

  useEffect(() => api.dragOut.onMotion(dragMove.nativeMotion), [dragMove.nativeMotion]);

  return {
    copyToClipboard,
    cutToClipboard,
    canPaste,
    cutNames,
    pasteClipboard,
    copySelectedWithConfirm: async (sourcePane, targetPane, refreshSource, refreshTarget) => {
      if (!canCopyBetween(sourcePane, targetPane)) return;
      await copyEntries({
        sourcePane,
        targetPane,
        names: [...sourcePane.selected],
        move: false,
        refreshSource,
        refreshTarget,
      });
    },
    dragMove,
    outboundDragRef,
  };
}
