import type { Dispatch, SetStateAction } from 'react';
import { useEffect } from 'react';
import { api } from '../../../platform/api/index.ts';
import { pruneInvisibleSelection } from '../../../shared/paneContracts.ts';
import {
  hasActiveTransfersForConnection,
  subscribeTransferStructure,
  transferForAttempt,
} from '../../transfers/index.ts';
import type { PaneState, TabState } from './paneModel.ts';
import { applyPanePatch, isLostConnection, lostConnectionPane } from './paneModel.ts';

type SetTabs = Dispatch<SetStateAction<TabState[]>>;

/**
 * A transfer the user is stopping or pausing lets go of its connection on
 * purpose, so whatever it reports on the way out says nothing about the pane's.
 */
const ENDED_BY_USER: ReadonlySet<string> = new Set(['cancelling', 'stopped', 'paused']);

/**
 * A single transfer connection failing does not mean the server is gone: other
 * transfer connections or the browse connection may still be alive. Only when
 * browsing has already failed AND no active transfers remain on this connection
 * does the pane leave the "transfers continue" state.
 */
export function useTransferConnectionLoss(
  setTabs: SetTabs,
  connectionResetMessage: string,
  timeoutMessage = connectionResetMessage,
): void {
  useEffect(() => {
    const settleBrowseUnavailable = (
      connectionId?: string,
      excludeTransferId?: string,
      overrideMessage?: string,
    ) => {
      setTabs((previous) => {
        const next = previous.map((tab) => {
          const lose = (pane: PaneState) =>
            pane.status === 'connected' &&
            Boolean(pane.browseUnavailable) &&
            pane.connectionId !== null &&
            (connectionId === undefined || pane.connectionId === connectionId) &&
            !hasActiveTransfersForConnection(pane.connectionId, excludeTransferId);
          const loseA = lose(tab.panes.a);
          const loseB = lose(tab.panes.b);
          if (!loseA && !loseB) return tab;
          return {
            ...tab,
            panes: {
              a: loseA
                ? applyPanePatch(
                    tab.panes.a,
                    lostConnectionPane(
                      overrideMessage || tab.panes.a.browseLostMessage || connectionResetMessage,
                    ),
                  )
                : tab.panes.a,
              b: loseB
                ? applyPanePatch(
                    tab.panes.b,
                    lostConnectionPane(
                      overrideMessage || tab.panes.b.browseLostMessage || connectionResetMessage,
                    ),
                  )
                : tab.panes.b,
            },
          };
        });
        return next.every((tab, index) => tab === previous[index]) ? previous : next;
      });
    };

    const unsubProgress = api.transfer.onProgress((payload) => {
      if (payload.status !== 'error' || !isLostConnection(payload.errorCode, payload.error)) return;
      const transfer = transferForAttempt(payload.id);
      if (transfer && ENDED_BY_USER.has(transfer.status)) return;
      settleBrowseUnavailable(
        payload.connectionId,
        transfer?.id,
        payload.errorCode === 'timedOut' ? timeoutMessage : undefined,
      );
    });
    const unsubStructure = subscribeTransferStructure(() => {
      settleBrowseUnavailable();
    });
    return () => {
      unsubProgress();
      unsubStructure();
    };
  }, [connectionResetMessage, setTabs, timeoutMessage]);
}

export function useClearPaneSelection(activeTabId: string, setTabs: SetTabs): void {
  useEffect(() => {
    const clearSelectionOutside = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (
        target?.closest('.pane') ||
        target?.closest('.modal-overlay') ||
        target?.closest('.menu-bar')
      )
        return;
      setTabs((previous) => {
        const active = previous.find((tab) => tab.id === activeTabId);
        if (!active || (active.panes.a.selected.size === 0 && active.panes.b.selected.size === 0)) {
          return previous;
        }
        return previous.map((tab) =>
          tab.id !== activeTabId
            ? tab
            : {
                ...tab,
                panes: {
                  a:
                    tab.panes.a.selected.size === 0
                      ? tab.panes.a
                      : { ...tab.panes.a, selected: new Set() },
                  b:
                    tab.panes.b.selected.size === 0
                      ? tab.panes.b
                      : { ...tab.panes.b, selected: new Set() },
                },
              },
        );
      });
    };
    document.addEventListener('mousedown', clearSelectionOutside);
    return () => document.removeEventListener('mousedown', clearSelectionOutside);
  }, [activeTabId, setTabs]);
}

function prunePaneHiddenSelection(pane: PaneState): PaneState {
  const selected = pruneInvisibleSelection(pane.entries, pane.selected, false, pane.filterText);
  return selected === pane.selected ? pane : { ...pane, selected };
}

/** Drops hidden entries from every tab's selection once hidden files are turned off. */
export function usePruneHiddenSelection(showHiddenFiles: boolean, setTabs: SetTabs): void {
  useEffect(() => {
    if (showHiddenFiles) return;
    setTabs((previous) => {
      let next: TabState[] | null = null;
      for (let i = 0; i < previous.length; i += 1) {
        const tab = previous[i]!;
        const a = prunePaneHiddenSelection(tab.panes.a);
        const b = prunePaneHiddenSelection(tab.panes.b);
        if (a === tab.panes.a && b === tab.panes.b) continue;
        next ??= [...previous];
        next[i] = { ...tab, panes: { a, b } };
      }
      return next ?? previous;
    });
  }, [showHiddenFiles, setTabs]);
}
