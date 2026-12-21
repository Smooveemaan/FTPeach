import { PANE_IDS } from './paneModel.ts';
import { connectionLabel as baseConnectionLabel } from '../../../shared/siteContracts.ts';
import type { PaneId, PaneState, PaneStatus, TabState } from './paneModel.ts';

type PaneOrientation = 'horizontal' | 'vertical';
interface Translate {
  (key: string): string;
  (key: string, values: Record<string, string | number>): string;
}

interface PaneConnectionModelOptions {
  tabs: TabState[];
  panes: Record<PaneId, PaneState>;
  paneOrientation: PaneOrientation;
  translate: Translate;
  /** Connections that still have active transfers (kept open in the log panel). */
  activeTransferConnectionIds?: ReadonlySet<string> | undefined;
}

export interface PaneConnectionModel {
  aggregateStatus: PaneStatus;
  connectedRemotePanes: PaneState[];
  freeConnectTargetPaneId: PaneId | null;
  openConnectionIds: Set<string>;
  connectionLabels: Map<string, string>;
}

const isPaneBusy = (pane: PaneState) => pane.status === 'connected' || pane.status === 'connecting';

export function buildPaneConnectionModel({
  tabs,
  panes,
  paneOrientation,
  translate,
  activeTransferConnectionIds,
}: PaneConnectionModelOptions): PaneConnectionModel {
  const remotePanes = PANE_IDS.map((id) => panes[id]).filter((pane) => pane.kind === 'remote');
  const aggregateStatus: PaneStatus = remotePanes.some((pane) => pane.status === 'connecting')
    ? 'connecting'
    : remotePanes.some((pane) => pane.status === 'connected')
      ? 'connected'
      : remotePanes.some((pane) => pane.status === 'error')
        ? 'error'
        : 'idle';

  const connectedRemotePanes = remotePanes.filter((pane) => pane.status === 'connected');
  const freeConnectTargetPaneId: PaneId | null = !isPaneBusy(panes.b)
    ? 'b'
    : !isPaneBusy(panes.a)
      ? 'a'
      : null;

  const openPaneEntries = tabs.flatMap((tab, tabIndex) =>
    PANE_IDS.flatMap((id) => {
      const pane = tab.panes[id];
      return pane.kind === 'remote' && isPaneBusy(pane) && pane.connectionId
        ? [{ tabIndex, id, pane, connectionId: pane.connectionId }]
        : [];
    }),
  );
  const openConnectionIds = new Set(openPaneEntries.map(({ connectionId }) => connectionId));
  if (activeTransferConnectionIds) {
    for (const connectionId of activeTransferConnectionIds) openConnectionIds.add(connectionId);
  }
  const baseLabelCounts = new Map<string, number>();
  for (const { pane } of openPaneEntries) {
    const base = baseConnectionLabel(pane);
    baseLabelCounts.set(base, (baseLabelCounts.get(base) || 0) + 1);
  }
  const sideWord = (id: PaneId) =>
    paneOrientation === 'vertical'
      ? id === 'a'
        ? translate('paneSide.top')
        : translate('paneSide.bottom')
      : id === 'a'
        ? translate('paneSide.left')
        : translate('paneSide.right');
  const connectionLabels = new Map(
    openPaneEntries.map(({ tabIndex, id, pane, connectionId }) => {
      const base = baseConnectionLabel(pane);
      const label =
        (baseLabelCounts.get(base) ?? 0) > 1
          ? tabs.length > 1
            ? translate('paneSide.labelWithTab', {
                base,
                tabNumber: tabIndex + 1,
                side: sideWord(id),
              })
            : translate('paneSide.labelWithSide', { base, side: sideWord(id) })
          : base;
      return [connectionId, label] as const;
    }),
  );

  return {
    aggregateStatus,
    connectedRemotePanes,
    freeConnectTargetPaneId,
    openConnectionIds,
    connectionLabels,
  };
}
