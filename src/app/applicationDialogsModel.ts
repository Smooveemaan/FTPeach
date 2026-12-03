import type { FriendlyErrorInput } from '../shared/errorMessages.ts';
import { commandResultError } from '../shared/errorMessages.ts';
import type { AppDialogsModel } from './AppDialogs.tsx';
import { api } from '../platform/api/index.ts';

type ChmodTarget = Parameters<AppDialogsModel['paneActions']['chmod']>[0];

export interface ApplicationDialogsServices {
  exportDiagnostics: typeof api.log.exportDiagnostics;
  chmod: typeof api.session.chmod;
  paneJoin: (pane: AppDialogsModel['panes'][ChmodTarget['id']], name: string) => string;
  reportError: (error: FriendlyErrorInput, paneId?: ChmodTarget['id'], tabId?: string) => unknown;
  clearOperationError?: (paneId: ChmodTarget['id'], tabId?: string) => unknown;
}

export interface ApplicationDialogsModelOptions extends Omit<
  AppDialogsModel,
  'settings' | 'paneActions' | 'openWith'
> {
  settings: Omit<AppDialogsModel['settings'], 'exportDiagnostics'>;
  paneActions: Omit<AppDialogsModel['paneActions'], 'chmod'>;
  openWith: Omit<AppDialogsModel['openWith'], 'applicationFor'>;
  openWithAssociations: Record<string, string>;
  services: ApplicationDialogsServices;
}

export function associatedApplication(path: string, associations: Record<string, string>) {
  const name = path.split('/').pop() || '';
  const extension = name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '';
  return associations[extension] || null;
}

export async function applyPaneMode(
  target: ChmodTarget,
  mode: string,
  context: Pick<ApplicationDialogsModelOptions, 'panes' | 'refreshPane' | 'services'> & {
    activeTabId?: string;
  },
): Promise<void> {
  const pane = context.panes[target.id];
  const tabId = context.activeTabId;
  if (!pane.connectionId) return;

  const result = await context.services.chmod(
    pane.connectionId,
    context.services.paneJoin(pane, target.entry.name),
    mode,
  );
  if (!result.ok) {
    context.services.reportError(commandResultError(result), target.id, tabId);
    return;
  }
  context.services.clearOperationError?.(target.id, tabId);
  await context.refreshPane(target.id, pane.path, pane, tabId);
}

/** Builds the complete view and workflow contract consumed by AppDialogs. */
export function buildApplicationDialogsModel({
  settings,
  paneActions,
  openWith,
  openWithAssociations,
  services,
  ...model
}: ApplicationDialogsModelOptions): AppDialogsModel {
  return {
    ...model,
    settings: {
      ...settings,
      exportDiagnostics: () => services.exportDiagnostics(),
    },
    paneActions: {
      ...paneActions,
      chmod: (target, mode) =>
        applyPaneMode(target, mode, {
          panes: model.panes,
          activeTabId: model.activeTabId,
          refreshPane: model.refreshPane,
          services,
        }),
    },
    openWith: {
      ...openWith,
      applicationFor: (path) => associatedApplication(path, openWithAssociations),
    },
  };
}
