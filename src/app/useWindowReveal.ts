import { useCallback, useEffect, useRef } from 'react';
import type { PaneState } from '../features/file-browser/index.ts';
import { api } from '../platform/api/index.ts';
import type { PaneId } from '../shared/paneContracts.ts';

const DEFAULT_MAX_WAIT_MS = 150;

interface UseWindowRevealOptions {
  sessionHydrated: boolean;
  panes: Record<PaneId, PaneState>;
  showPaneA: boolean;
  showPaneB: boolean;
  maxWaitMs?: number;
  onReady?: () => void;
}

function isLocalPaneSettled(pane: PaneState): boolean {
  return (
    !pane.loading &&
    (pane.refreshedAt !== null || pane.errorMessage !== '' || pane.errorMessages.length > 0)
  );
}

/**
 * Signals the native window to appear once the initial workspace has mounted
 * and any visible local pane has settled (or after a short cap so a slow drive
 * never holds the window). Must not gate on `requestAnimationFrame`: Windows
 * can pause rAF while the WebView2 host window is still hidden.
 */
export function useWindowReveal({
  sessionHydrated,
  panes,
  showPaneA,
  showPaneB,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  onReady,
}: UseWindowRevealOptions): void {
  const revealedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  const revealOnce = useCallback(() => {
    if (revealedRef.current) return;
    revealedRef.current = true;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (onReadyRef.current) onReadyRef.current();
    else api.app.windowReady();
  }, []);

  useEffect(() => {
    if (revealedRef.current) return;
    timerRef.current = setTimeout(revealOnce, maxWaitMs);
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [maxWaitMs, revealOnce]);

  useEffect(() => {
    if (revealedRef.current || !sessionHydrated) return;
    const visibleLocalPanes: PaneState[] = [];
    if (showPaneA && panes.a.kind === 'local') visibleLocalPanes.push(panes.a);
    if (showPaneB && panes.b.kind === 'local') visibleLocalPanes.push(panes.b);
    if (visibleLocalPanes.every(isLocalPaneSettled)) revealOnce();
  }, [sessionHydrated, panes, showPaneA, showPaneB, revealOnce]);
}
