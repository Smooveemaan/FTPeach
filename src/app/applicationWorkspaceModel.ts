import type { ComponentProps } from 'react';
import type { PaneStatus } from '../shared/paneContracts.ts';
import type StatusBar from './StatusBar.tsx';
import type TransferLogSection from './TransferLogSection.tsx';
import type { WorkspaceProps } from './Workspace.tsx';

type TransferLogSectionProps = ComponentProps<typeof TransferLogSection>;
type StatusBarProps = ComponentProps<typeof StatusBar>;

interface ApplicationWorkspaceModelOptions extends Omit<
  WorkspaceProps,
  'transferLogSection' | 'statusBar'
> {
  transferLogLayout: Omit<TransferLogSectionProps, 'transfersEmpty' | 'transfer' | 'log'>;
  transfer: TransferLogSectionProps['transfer'] & { empty: boolean };
  log: TransferLogSectionProps['log'];
  status: StatusBarProps;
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

/** Builds the complete view contract consumed by Workspace. */
export function buildApplicationWorkspaceModel({
  transferLogLayout,
  transfer,
  log,
  status,
  ...workspace
}: ApplicationWorkspaceModelOptions): WorkspaceProps {
  const { empty: transfersEmpty, ...transferModel } = transfer;

  return {
    ...workspace,
    transferLogSection: {
      ...transferLogLayout,
      transfersEmpty,
      transfer: transferModel,
      log,
    },
    statusBar: status,
  };
}
