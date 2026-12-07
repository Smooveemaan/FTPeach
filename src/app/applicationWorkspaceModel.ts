import type { ComponentProps } from 'react';
import type { PaneState } from '../features/file-browser/index.ts';
import { isHiddenEntry } from '../shared/paneContracts.ts';
import type { PaneId, PaneStatus } from '../shared/paneContracts.ts';
import type StatusBar from './StatusBar.tsx';
import type TransferLogSection from './TransferLogSection.tsx';
import type { WorkspaceProps } from './Workspace.tsx';

type TransferLogSectionProps = ComponentProps<typeof TransferLogSection>;
type StatusBarProps = ComponentProps<typeof StatusBar>;

interface ApplicationWorkspaceModelOptions extends Omit<
  WorkspaceProps,
  'transferLogSection' | 'statusBar'
> {
  transferLogLayout: Omit<
    TransferLogSectionProps,
    'transfersEmpty' | 'logEmpty' | 'transfer' | 'log'
  >;
  transfer: TransferLogSectionProps['transfer'] & { empty: boolean };
  log: TransferLogSectionProps['log'] & { empty: boolean };
  panes: Record<PaneId, PaneState>;
  showHiddenFiles: boolean;
  status: Omit<
    StatusBarProps,
    'leftCount' | 'rightCount' | 'leftSelectedCount' | 'rightSelectedCount' | 'lastLogSeq'
  >;
}

export function connectionVisualState(
  status: PaneStatus,
  hasActiveTransfers: boolean,
  hasPausedTransfers: boolean,
) {
  if (status === 'connected') {
    if (hasActiveTransfers) return 'transferring';
    return hasPausedTransfers ? 'paused' : 'connected';
  }
  return status;
}

function paneCounts(pane: PaneState, showHiddenFiles: boolean) {
  const needle = pane.filterText.toLowerCase();
  if (showHiddenFiles && !needle) {
    return { total: pane.entries.length, selected: pane.selected.size };
  }
  let total = 0;
  let selected = 0;
  for (const entry of pane.entries) {
    if (!showHiddenFiles && isHiddenEntry(entry)) continue;
    if (needle && !entry.name.toLowerCase().includes(needle)) continue;
    total += 1;
    if (pane.selected.has(entry.name)) selected += 1;
  }
  return { total, selected };
}

/** Builds the complete view contract consumed by Workspace. */
export function buildApplicationWorkspaceModel({
  transferLogLayout,
  transfer,
  log,
  panes,
  showHiddenFiles,
  status,
  ...workspace
}: ApplicationWorkspaceModelOptions): WorkspaceProps {
  const { empty: transfersEmpty, ...transferModel } = transfer;
  const { empty: logEmpty, ...logModel } = log;
  const left = paneCounts(panes.a, showHiddenFiles);
  const right = paneCounts(panes.b, showHiddenFiles);

  return {
    ...workspace,
    transferLogSection: {
      ...transferLogLayout,
      transfersEmpty,
      logEmpty,
      transfer: transferModel,
      log: logModel,
    },
    statusBar: {
      ...status,
      leftCount: left.total,
      rightCount: right.total,
      leftSelectedCount: left.selected,
      rightSelectedCount: right.selected,
      lastLogSeq: logModel.lines.at(-1)?.seq ?? 0,
    },
  };
}
