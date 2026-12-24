import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';

import ConfirmDialog from '../components/ConfirmDialog.tsx';
import ContextMenu from '../components/ContextMenu.tsx';
import MoveToFolderDialog from '../components/MoveToFolderDialog.tsx';
import NameConflictDialog from '../components/NameConflictDialog.tsx';
import PromptDialog from '../components/PromptDialog.tsx';
import type { PaneId } from '../shared/paneContracts.ts';
import { folderSizeStore } from '../features/file-browser/index.ts';
import type { PaneState, usePanes } from '../features/file-browser/index.ts';
import { useDateFormatter, useExactDateFormatter } from '../features/settings/index.ts';
import type { FolderStatsApi } from '../components/FolderPropertiesDialog.tsx';
import type { useAppDialogs } from './useAppDialogs.ts';
import type { RecoveredEditsModel, useOpenWithLifecycle } from '../features/open-with/index.ts';
import type { OpenWithChange } from '../platform/ipcContracts.ts';
import { api } from '../platform/api/index.ts';
import type { NoticeMessage } from '../hooks/useStatusNotice.ts';

const AboutDialog = lazy(() => import('../components/AboutDialog.tsx'));
const FolderPropertiesDialog = lazy(() => import('../components/FolderPropertiesDialog.tsx'));
const VaultUnlockDialog = lazy(() => import('../components/VaultUnlockDialog.tsx'));

const FOLDER_STATS_API: FolderStatsApi = {
  countLocal: (requestId, localPath) => api.fsLocal.folderStats(requestId, localPath),
  cancelLocal: (requestId) => api.fsLocal.cancelFolderStats(requestId),
  countRemote: (requestId, connectionId, remotePath) =>
    api.session.folderStats(requestId, connectionId, remotePath),
  cancelRemote: (requestId) => api.session.cancelFolderStats(requestId),
  onProgress: (callback) => api.fsLocal.onFolderStatsProgress(callback),
};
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
  | 'folderPropertiesTarget'
  | 'setFolderPropertiesTarget'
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
  refreshPane: ReturnType<typeof usePanes>['refreshPane'];
  windowNarrow: boolean;
}

interface AppDialogsProps {
  model: AppDialogsModel;
}

export function OpenWithChangedPrompt({
  change,
  name,
  initialAutoUpload,
  showAutoUploadOption,
  onUpload,
  onLater,
}: {
  change: OpenWithChange;
  name: string;
  initialAutoUpload: boolean;
  showAutoUploadOption: boolean;
  onUpload: (change: OpenWithChange, autoUploadFile: boolean) => void;
  onLater: (change: OpenWithChange) => void;
}) {
  const { t } = useTranslation();
  const [autoUploadFile, setAutoUploadFile] = useState(initialAutoUpload);
  const previousChangeId = useRef(change.id);

  // Reset the checkbox when moving to a different queued file while keeping
  // the user's tick if another revision of the same file arrives, and keeping
  // the modal mounted so the backdrop does not flicker between files.
  useEffect(() => {
    if (previousChangeId.current === change.id) return;
    previousChangeId.current = change.id;
    setAutoUploadFile(initialAutoUpload);
  }, [change.id, initialAutoUpload]);

  return (
    <ConfirmDialog
      title={t('openWithChanged.title')}
      message={t('openWithChanged.message', { name })}
      confirmLabel={t('common.upload')}
      cancelLabel={t('recoveredEdits.later')}
      danger={false}
      onConfirm={() => onUpload(change, autoUploadFile)}
      onClose={() => onLater(change)}
    >
      {showAutoUploadOption && (
        <label className="secure-toggle settings-toggle">
          <input
            type="checkbox"
            checked={autoUploadFile}
            onChange={(event) => setAutoUploadFile(event.target.checked)}
          />
          {t('openWithChanged.autoUploadFile')}
        </label>
      )}
    </ConfirmDialog>
  );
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
  const formatDate = useDateFormatter();
  const formatExactDate = useExactDateFormatter();
  const {
    settings,
    dialogs,
    updater,
    siteActions,
    panes,
    activeTabId,
    paneActions,
    openWith,
    recoveredEdits,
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
        {changedWatch && changed && (
          <OpenWithChangedPrompt
            change={changed}
            name={changedWatch.name}
            initialAutoUpload={Boolean(changedWatch.autoUpload)}
            showAutoUploadOption={settings.values.openWithUploadAction !== 'upload'}
            onUpload={(targetChange, autoUploadFile) => {
              if (settings.values.openWithUploadAction !== 'upload') {
                openWith.setWatchAutoUpload(targetChange.id, autoUploadFile);
              }
              openWith.uploadChanged(targetChange);
            }}
            onLater={(targetChange) => openWith.dismissChanged(targetChange)}
          />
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
        {dialogs.folderPropertiesTarget && (
          <FolderPropertiesDialog
            key={`${dialogs.folderPropertiesTarget.kind}:${dialogs.folderPropertiesTarget.connectionId ?? ''}:${dialogs.folderPropertiesTarget.path}`}
            target={dialogs.folderPropertiesTarget}
            formatDate={formatDate}
            statsApi={FOLDER_STATS_API}
            onStatsResolved={(target, stats) => folderSizeStore.recordResolved(target, stats)}
            onClose={() => dialogs.setFolderPropertiesTarget(null)}
          />
        )}
        {dialogs.nameConflict && (
          <NameConflictDialog
            conflictId={dialogs.nameConflict.id}
            name={dialogs.nameConflict.name}
            remaining={dialogs.nameConflict.remaining}
            kind={dialogs.nameConflict.kind}
            allowMerge={dialogs.nameConflict.allowMerge}
            remainingIncludesFolders={dialogs.nameConflict.remainingIncludesFolders}
            source={dialogs.nameConflict.source}
            destination={dialogs.nameConflict.destination}
            resumableBytes={dialogs.nameConflict.resumableBytes}
            uncertainTimestamp={dialogs.nameConflict.uncertainTimestamp}
            formatDate={formatDate}
            formatExactDate={formatExactDate}
            onDecision={(decision) => {
              dialogs.nameConflict?.onDecision(decision);
            }}
            onClose={() => {
              dialogs.nameConflict?.onDecision({ action: 'skip' });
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
