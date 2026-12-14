import { lazy, Suspense, useEffect, useState } from 'react';
import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';

import ContextMenu from '../components/ContextMenu.tsx';
import { parentRemotePath } from '../features/file-browser/index.ts';
import type { PaneId } from '../shared/paneContracts.ts';
import type { SiteProtocol } from '../shared/siteContracts.ts';
import type { PaneState, TabState, usePanes } from '../features/file-browser/index.ts';
import type { useAppDialogs } from './useAppDialogs.ts';
import type { RecoveredEditsModel, useOpenWithLifecycle } from '../features/open-with/index.ts';
import { reportRejection } from '../shared/asyncFailure.ts';
import { api } from '../platform/api/index.ts';
import type { NoticeMessage } from '../hooks/useStatusNotice.ts';

const AboutDialog = lazy(() => import('../components/AboutDialog.tsx'));
const ConfirmDialog = lazy(() => import('../components/ConfirmDialog.tsx'));
const MoveToFolderDialog = lazy(() => import('../components/MoveToFolderDialog.tsx'));
const NameConflictDialog = lazy(() => import('../components/NameConflictDialog.tsx'));
const PromptDialog = lazy(() => import('../components/PromptDialog.tsx'));
const VaultUnlockDialog = lazy(() => import('../components/VaultUnlockDialog.tsx'));
const SettingsTransferDialog = lazy(() =>
  import('../features/settings/ui.ts').then(({ SettingsTransferDialog }) => ({
    default: SettingsTransferDialog,
  })),
);
const OpenWithDialog = lazy(() =>
  import('../features/open-with/ui.ts').then(({ OpenWithDialog }) => ({
    default: OpenWithDialog,
  })),
);
const RecoveredEditsDialog = lazy(() =>
  import('../features/open-with/ui.ts').then(({ RecoveredEditsDialog }) => ({
    default: RecoveredEditsDialog,
  })),
);

let loadedSettingsDialog: (typeof import('../features/settings/ui.ts'))['SettingsDialog'] | null =
  null;
let settingsDialogPromise: Promise<{
  default: (typeof import('../features/settings/ui.ts'))['SettingsDialog'];
}> | null = null;

export function preloadSettingsDialog(): Promise<{
  default: (typeof import('../features/settings/ui.ts'))['SettingsDialog'];
}> {
  if (!settingsDialogPromise) {
    settingsDialogPromise = import('../features/settings/ui.ts').then(({ SettingsDialog }) => {
      loadedSettingsDialog = SettingsDialog;
      return { default: SettingsDialog };
    });
  }
  return settingsDialogPromise;
}

const LazySettingsDialog = lazy(preloadSettingsDialog);
const SiteManagerDialog = lazy(() =>
  import('../features/sites/ui.ts').then(({ SiteManagerDialog }) => ({
    default: SiteManagerDialog,
  })),
);

type SettingsDialogProps = ComponentProps<typeof LazySettingsDialog>;
type SettingsValues = Omit<
  SettingsDialogProps,
  | 'updateStatus'
  | 'checkForUpdates'
  | 'onExportDiagnostics'
  | 'initialCategory'
  | 'narrow'
  | 'onPreview'
  | 'onSave'
  | 'onClose'
  | 'onVaultUnlockRequired'
  | 'onVaultReset'
>;
type SiteManagerProps = ComponentProps<typeof SiteManagerDialog>;
type DialogHook = ReturnType<typeof useAppDialogs>;
type DialogControls = Pick<
  DialogHook,
  | 'showSettings'
  | 'setShowSettings'
  | 'showAbout'
  | 'setShowAbout'
  | 'showSaveSite'
  | 'setShowSaveSite'
  | 'showSiteManagerDialog'
  | 'setShowSiteManagerDialog'
  | 'showLocalPathManagerDialog'
  | 'setShowLocalPathManagerDialog'
  | 'showExportSettings'
  | 'setShowExportSettings'
  | 'showImportSettings'
  | 'setShowImportSettings'
  | 'newFolderTarget'
  | 'setNewFolderTarget'
  | 'newFileTarget'
  | 'setNewFileTarget'
  | 'moveToTarget'
  | 'setMoveToTarget'
  | 'chmodTarget'
  | 'setChmodTarget'
  | 'driveMenu'
  | 'setDriveMenu'
  | 'confirmState'
  | 'setConfirmState'
  | 'nameConflict'
  | 'setNameConflict'
  | 'vaultUnlockRetries'
  | 'setVaultUnlockRetries'
>;
type OpenWithLifecycle = ReturnType<typeof useOpenWithLifecycle>;

export interface AppDialogsModel {
  settings: {
    values: SettingsValues;
    preview: SettingsDialogProps['onPreview'];
    save: SettingsDialogProps['onSave'];
    vaultReset: SettingsDialogProps['onVaultReset'];
    transfer: SiteManagerProps['settingsTransfer'];
    /** The status bar line File → Export/Import reports to; the managers show it themselves. */
    notify: (message: NoticeMessage) => void;
    exportDiagnostics: SettingsDialogProps['onExportDiagnostics'];
  };
  dialogs: DialogControls;
  updater: {
    status: SettingsDialogProps['updateStatus'];
    check: SettingsDialogProps['checkForUpdates'];
  };
  siteActions: {
    sites: SiteManagerProps['entries'];
    save: SiteManagerProps['onSave'];
    saveFromPane: SiteManagerProps['onSave'];
    delete: SiteManagerProps['onDelete'];
    applyLayout: SiteManagerProps['onApplyLayout'];
    saveFolder: SiteManagerProps['onSaveFolder'];
    deleteFolder: SiteManagerProps['onDeleteFolder'];
    connect: (site: SiteManagerProps['entries'][number], paneId?: PaneId) => unknown;
  };
  panes: Record<PaneId, PaneState>;
  activeTabId: string;
  tabs: readonly TabState[];
  paneActions: {
    submitNewFolder: (name: string, tabId: string, paneId: PaneId) => unknown;
    submitNewFile: (name: string, tabId: string, paneId: PaneId) => unknown;
    movePaneSamePane: (
      paneId: PaneId,
      names: string[],
      folderName: string,
      tabId: string,
    ) => unknown;
    chmod: (target: NonNullable<DialogHook['chmodTarget']>, mode: string) => unknown;
  };
  openWith: OpenWithLifecycle & {
    applicationFor: (path: string) => string | null;
  };
  recoveredEdits: RecoveredEditsModel;
  runUpload: (
    connectionId: string,
    protocol: SiteProtocol,
    localPath: string,
    name: string,
    remotePath: string,
    localSize?: number,
    overwriteApproved?: boolean,
  ) => Promise<{ ok: boolean; skipped?: boolean; alreadyRunning?: boolean }>;
  refreshPane: ReturnType<typeof usePanes>['refreshPane'];
  windowNarrow: boolean;
}

interface AppDialogsProps {
  model: AppDialogsModel;
}

export default function AppDialogs({ model }: AppDialogsProps) {
  const showSettings = Boolean(model.dialogs.showSettings);
  const [activeSettingsDialog, setActiveSettingsDialog] = useState(() => loadedSettingsDialog);

  useEffect(() => {
    if (showSettings) return;
    if (loadedSettingsDialog) {
      setActiveSettingsDialog(() => loadedSettingsDialog);
      return;
    }
    let cancelled = false;
    const load = () => {
      void preloadSettingsDialog().then(({ default: Component }) => {
        if (!cancelled) setActiveSettingsDialog(() => Component);
      });
    };
    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(load, { timeout: 2000 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback(idleId);
      };
    }
    const timer = setTimeout(load, 1500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [showSettings]);

  const { t } = useTranslation();
  const {
    settings,
    dialogs,
    updater,
    siteActions,
    panes,
    activeTabId,
    tabs,
    paneActions,
    openWith,
    recoveredEdits,
    runUpload,
    refreshPane,
  } = model;
  const changed = openWith.changed;
  const changedWatch = changed ? openWith.watches[changed.id] : undefined;

  const SettingsDialog = activeSettingsDialog ?? LazySettingsDialog;

  return (
    <>
      <Suspense fallback={null}>
        {dialogs.showSettings && (
          <SettingsDialog
            {...settings.values}
            updateStatus={updater.status}
            checkForUpdates={updater.check}
            onExportDiagnostics={settings.exportDiagnostics}
            initialCategory={
              typeof dialogs.showSettings === 'string' ? dialogs.showSettings : undefined
            }
            narrow={model.windowNarrow}
            onPreview={settings.preview}
            onSave={settings.save}
            onVaultUnlockRequired={(retry) =>
              dialogs.setVaultUnlockRetries((current) => [...current, retry])
            }
            onVaultReset={settings.vaultReset}
            onClose={() => dialogs.setShowSettings(false)}
          />
        )}
        {dialogs.showAbout && (
          <AboutDialog appApi={api.app} onClose={() => dialogs.setShowAbout(false)} />
        )}
        {dialogs.showSiteManagerDialog && (
          <SiteManagerDialog
            managerKind="bookmarks"
            entries={siteActions.sites}
            onSave={siteActions.save}
            onDelete={siteActions.delete}
            onApplyLayout={siteActions.applyLayout}
            onSaveFolder={siteActions.saveFolder}
            onDeleteFolder={siteActions.deleteFolder}
            settingsTransfer={settings.transfer}
            onConnect={(site) => {
              const targetPaneId =
                dialogs.showSiteManagerDialog === true ? undefined : dialogs.showSiteManagerDialog;
              dialogs.setShowSiteManagerDialog(false);
              siteActions.connect(site, targetPaneId || undefined);
            }}
            onVaultUnlockRequired={(retry) =>
              dialogs.setVaultUnlockRetries((current) => [...current, retry])
            }
            onClose={() => dialogs.setShowSiteManagerDialog(false)}
          />
        )}
        {dialogs.showLocalPathManagerDialog && (
          <SiteManagerDialog
            managerKind="localPaths"
            entries={siteActions.sites}
            onSave={siteActions.save}
            onDelete={siteActions.delete}
            onApplyLayout={siteActions.applyLayout}
            onSaveFolder={siteActions.saveFolder}
            onDeleteFolder={siteActions.deleteFolder}
            settingsTransfer={settings.transfer}
            onConnect={(path) => {
              const targetPaneId =
                dialogs.showLocalPathManagerDialog === true
                  ? undefined
                  : dialogs.showLocalPathManagerDialog;
              dialogs.setShowLocalPathManagerDialog(false);
              siteActions.connect(path, targetPaneId || undefined);
            }}
            onVaultUnlockRequired={(retry) =>
              dialogs.setVaultUnlockRetries((current) => [...current, retry])
            }
            onClose={() => dialogs.setShowLocalPathManagerDialog(false)}
          />
        )}
        {dialogs.showExportSettings && (
          <SettingsTransferDialog
            mode="export"
            transfer={settings.transfer}
            sites={siteActions.sites}
            onDone={settings.notify}
            onVaultUnlockRequired={(retry) =>
              dialogs.setVaultUnlockRetries((current) => [...current, retry])
            }
            onClose={() => dialogs.setShowExportSettings(false)}
            initialOptions={{
              includeSettings: true,
              includeBookmarks: false,
              includeLocalPaths: false,
            }}
          />
        )}
        {dialogs.showImportSettings && (
          <SettingsTransferDialog
            mode="import"
            transfer={settings.transfer}
            sites={siteActions.sites}
            onDone={settings.notify}
            onVaultUnlockRequired={(retry) =>
              dialogs.setVaultUnlockRetries((current) => [...current, retry])
            }
            onClose={() => dialogs.setShowImportSettings(false)}
            initialOptions={{
              includeSettings: true,
              includeBookmarks: false,
              includeLocalPaths: false,
            }}
          />
        )}
        {openWith.target && (
          <OpenWithDialog
            remotePath={openWith.target.path}
            connectionId={openWith.target.connectionId}
            size={openWith.target.size}
            application={
              openWith.target.choose
                ? null
                : (openWith.target.application ?? openWith.applicationFor(openWith.target.path))
            }
            choose={openWith.target.choose}
            onOpened={openWith.registerOpened}
            onClose={() => openWith.setTarget(null)}
          />
        )}
        {recoveredEdits.edits.length > 0 && (
          <RecoveredEditsDialog
            edits={recoveredEdits.edits}
            onReveal={recoveredEdits.reveal}
            onDiscard={recoveredEdits.discard}
            onLater={recoveredEdits.later}
          />
        )}
        {changedWatch && (
          <Suspense fallback={null}>
            <ConfirmDialog
              title={t('openWithChanged.title')}
              message={t('openWithChanged.message', { name: changedWatch.name })}
              confirmLabel={t('common.upload')}
              cancelLabel={t('recoveredEdits.later')}
              danger={false}
              onConfirm={() => {
                const watch = changedWatch;
                const change = changed;
                if (!change) return;
                const targetPane = tabs.find((tab) => tab.id === watch.tabId)?.panes[watch.paneId];
                if (!targetPane?.protocol) return;
                // Held until this upload settles, so a save made in the meantime is
                // asked about afterwards rather than refused for colliding with it.
                openWith.uploadStarted(change);
                const upload = runUpload(
                  watch.connectionId,
                  targetPane.protocol,
                  watch.localPath,
                  watch.name,
                  parentRemotePath(watch.remotePath),
                  undefined,
                  true,
                );
                reportRejection(
                  upload
                    .catch((error: unknown) => {
                      openWith.retryChanged(change);
                      throw error;
                    })
                    .then((result) => {
                      // Only the revision the question was about counts as uploaded;
                      // a later save is asked about on its own.
                      if (result.ok) openWith.confirmUploaded(change);
                      else if (!result.skipped) openWith.retryChanged(change);
                      return refreshPane(watch.paneId, targetPane.path, targetPane, watch.tabId);
                    })
                    .finally(() => openWith.uploadSettled(change)),
                );
              }}
              onClose={() => changed && openWith.dismissChanged(changed)}
            />
          </Suspense>
        )}
        {dialogs.showSaveSite && (
          <SiteManagerDialog
            managerKind={dialogs.showSaveSite.kind === 'local' ? 'localPaths' : 'bookmarks'}
            initialForm={dialogs.showSaveSite}
            entries={siteActions.sites}
            onSave={async (payload) => {
              const result = await siteActions.saveFromPane(payload);
              if (result?.ok) dialogs.setShowSaveSite(false);
              return result;
            }}
            onDelete={siteActions.delete}
            onApplyLayout={siteActions.applyLayout}
            onSaveFolder={siteActions.saveFolder}
            onDeleteFolder={siteActions.deleteFolder}
            settingsTransfer={settings.transfer}
            onConnect={siteActions.connect}
            onVaultUnlockRequired={(retry) =>
              dialogs.setVaultUnlockRetries((current) => [...current, retry])
            }
            onClose={() => dialogs.setShowSaveSite(false)}
          />
        )}
        {dialogs.newFolderTarget && (
          <PromptDialog
            title={t('newFolder.title')}
            label={
              panes[dialogs.newFolderTarget].kind === 'local'
                ? t('newFolder.labelLocal')
                : t('newFolder.labelRemote')
            }
            confirmLabel={t('common.create')}
            onSubmit={(name) => {
              if (dialogs.newFolderTarget) {
                paneActions.submitNewFolder(name, activeTabId, dialogs.newFolderTarget);
              }
            }}
            onClose={() => dialogs.setNewFolderTarget(null)}
          />
        )}
        {dialogs.newFileTarget && (
          <PromptDialog
            title={t('newFile.title')}
            label={t('newFile.label')}
            confirmLabel={t('common.create')}
            onSubmit={(name) => {
              if (dialogs.newFileTarget) {
                paneActions.submitNewFile(name, activeTabId, dialogs.newFileTarget);
              }
            }}
            onClose={() => dialogs.setNewFileTarget(null)}
          />
        )}
        {dialogs.moveToTarget && (
          <MoveToFolderDialog
            title={t('moveToDialog.title')}
            label={
              dialogs.moveToTarget.names.length === 1
                ? t('moveToDialog.labelSingle', { name: dialogs.moveToTarget.names[0] })
                : t('moveToDialog.labelMultiple', { count: dialogs.moveToTarget.names.length })
            }
            folders={dialogs.moveToTarget.folders}
            onSubmit={(folderName) => {
              const target = dialogs.moveToTarget;
              if (!target) return;
              paneActions.movePaneSamePane(target.id, target.names, folderName, activeTabId);
            }}
            onClose={() => dialogs.setMoveToTarget(null)}
          />
        )}
        {dialogs.chmodTarget && (
          <PromptDialog
            title={t('chmodDialog.title')}
            label={t('chmodDialog.label', { name: dialogs.chmodTarget.entry.name })}
            defaultValue={dialogs.chmodTarget.mode}
            confirmLabel={t('common.save')}
            validate={(mode) => (/^[0-7]{3,4}$/.test(mode) ? null : t('chmodDialog.invalid'))}
            onSubmit={(mode) => {
              const target = dialogs.chmodTarget;
              if (target) paneActions.chmod(target, mode);
            }}
            onClose={() => dialogs.setChmodTarget(null)}
          />
        )}
        {dialogs.nameConflict && (
          <NameConflictDialog
            name={dialogs.nameConflict.name}
            remaining={dialogs.nameConflict.remaining}
            onDecision={(decision) => {
              const current = dialogs.nameConflict;
              dialogs.setNameConflict((prev) => (prev === current ? null : prev));
              current?.onDecision(decision);
            }}
            onClose={() => {
              const current = dialogs.nameConflict;
              dialogs.setNameConflict((prev) => (prev === current ? null : prev));
              current?.onDecision({ action: 'skip' });
            }}
          />
        )}
        {dialogs.vaultUnlockRetries.length > 0 && (
          <Suspense fallback={null}>
            <VaultUnlockDialog
              vaultApi={api.vault}
              onUnlocked={() => {
                const retries = dialogs.vaultUnlockRetries;
                dialogs.setVaultUnlockRetries([]);
                retries.forEach((retry) => retry());
              }}
              onClose={() => dialogs.setVaultUnlockRetries([])}
            />
          </Suspense>
        )}
        {dialogs.confirmState && (
          <Suspense fallback={null}>
            <ConfirmDialog
              title={dialogs.confirmState.title}
              message={dialogs.confirmState.message}
              onConfirm={dialogs.confirmState.onConfirm}
              confirmLabel={dialogs.confirmState.confirmLabel}
              danger={dialogs.confirmState.danger}
              defaultFocus={dialogs.confirmState.defaultFocus}
              onCancel={dialogs.confirmState.onCancel}
              onClose={() => {
                const current = dialogs.confirmState;
                dialogs.setConfirmState((prev) => (prev === current ? null : prev));
              }}
            />
          </Suspense>
        )}
      </Suspense>
      {dialogs.driveMenu && (
        <ContextMenu
          x={dialogs.driveMenu.x}
          y={dialogs.driveMenu.y}
          aboveY={dialogs.driveMenu.aboveY}
          items={dialogs.driveMenu.items}
          /* Drive labels are only a letter and colon. The generic menu's
             width would leave mostly empty space, so this picker starts
             compact -- just its check slot, the label and the padding. */
          minWidth={84}
          onClose={() => dialogs.setDriveMenu(null)}
        />
      )}
    </>
  );
}
