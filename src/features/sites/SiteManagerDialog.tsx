import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import Modal, { ModalFooterActions } from '../../components/Modal.tsx';
import ConfirmDialog from '../../components/ConfirmDialog.tsx';
import StatusStripMessage from '../../components/StatusStripMessage.tsx';
import UnsavedChangesDialog from '../../components/UnsavedChangesDialog.tsx';
import { isolate } from '../../shared/bidi.ts';
import { subscribeDevError } from '../../shared/devError.ts';
import { commandResultError, friendlyError } from '../../shared/errorMessages.ts';
import { SettingsTransferDialog } from '../settings/ui.ts';
import { useLogTimeFormatter } from '../settings/index.ts';
import type { SettingsTransferModel } from '../settings/index.ts';
import Icon from '../../components/Icon.tsx';
import {
  createSiteForm,
  duplicateName,
  normalizeSiteForm,
  PENDING_FOLDER_ID,
  siteFormsEqual,
} from './siteForm.ts';
import type { SiteForm, SiteFormErrorField, SiteFormErrors } from './siteForm.ts';
import SiteEditor from './SiteEditor.tsx';
import type { SiteTextField } from './SiteEditor.tsx';
import SiteSearchResults from './SiteSearchResults.tsx';
import SortModeSelect from './SortModeSelect.tsx';
import SiteTree from './SiteTree.tsx';
import { useSiteDragController } from './useSiteDragController.ts';
import { useSiteManagerDialogState } from './useSiteManagerDialogState.ts';
import { useSiteManagerMutations } from './useSiteManagerMutations.ts';
import { useSiteSearch } from './useSiteSearch.ts';
import { useSiteSecrets } from './useSiteSecrets.ts';
import { useTruncated } from '../../hooks/useTruncated.ts';
import { useFitLevel } from '../../hooks/useFitLevel.ts';
import NoticeText from '../../components/NoticeText.tsx';
import { useNoticeSwap, useStatusNotice } from '../../hooks/useStatusNotice.ts';
import { entriesForManager, sortManagedEntries } from './siteManagerModel.ts';
import type { SiteManagerKind, SiteSortMode } from './siteManagerModel.ts';
import { portAfterProtocolChange } from '../../shared/siteContracts.ts';
import type { ManagedSite, SiteProtocol } from '../../shared/siteContracts.ts';
import type { SavedSite, SiteLayout, SiteMutationResult } from '../../platform/api/sites.ts';
import { handler, reportRejection } from '../../shared/asyncFailure.ts';
import { api } from '../../platform/api/index.ts';

export interface SiteManagerDialogProps {
  managerKind?: SiteManagerKind;
  initialForm?: SiteForm;
  entries: ManagedSite[];
  onSave: (payload: SavedSite) => Promise<SiteMutationResult | undefined>;
  onDelete: (id: string) => Promise<SiteMutationResult | undefined>;
  onApplyLayout: (layout: SiteLayout) => Promise<SiteMutationResult | undefined>;
  onSaveFolder: (payload: SavedSite) => Promise<SiteMutationResult | undefined>;
  onDeleteFolder: (id: string) => Promise<SiteMutationResult | undefined>;
  /** Export and import; what they finish with goes to the manager's own footer. */
  settingsTransfer: SettingsTransferModel;
  onConnect: (site: ManagedSite) => void;
  onVaultUnlockRequired: (retry: () => void) => void;
  onClose: () => void;
}

const collapsedFolderIds = new Set<string>();
const forgetCollapsedFolder = (id: string) => collapsedFolderIds.delete(id);
const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
const FIELD_ERROR_ORDER: readonly SiteFormErrorField[] = [
  'name',
  'localPath',
  'webdavUrl',
  'host',
  'port',
  'maxConnections',
];

export default function SiteManagerDialog({
  managerKind = 'bookmarks',
  initialForm,
  entries,
  onSave,
  onDelete,
  onApplyLayout,
  onSaveFolder,
  onDeleteFolder,
  settingsTransfer,
  onConnect,
  onVaultUnlockRequired,
  onClose,
}: SiteManagerDialogProps) {
  const { t } = useTranslation();
  const formatLogTime = useLogTimeFormatter();
  const isLocalPathManager = managerKind === 'localPaths';
  const managedEntries = useMemo(
    () => entriesForManager(entries, managerKind),
    [entries, managerKind],
  );
  const [expandedFolderIds, setExpandedFolderIds] = useState(() => {
    const folderIds = managedEntries.filter((e) => e.kind === 'folder').map((e) => e.id);
    return new Set(folderIds.filter((id) => !collapsedFolderIds.has(id)));
  });
  useEffect(() => {
    const folderIds = managedEntries.filter((e) => e.kind === 'folder').map((e) => e.id);
    setExpandedFolderIds((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (const id of folderIds) {
        if (!next.has(id) && !collapsedFolderIds.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [managedEntries]);

  const [sortMode, setSortMode] = useState<SiteSortMode>('manual');
  const [rsaKeySelected, setRsaKeySelected] = useState(false);
  const [pendingFolderName, setPendingFolderName] = useState('');
  const folderDraftRef = useRef('');
  const [fieldErrors, setFieldErrors] = useState<SiteFormErrors>({});
  const [focusFieldSignal, setFocusFieldSignal] = useState<{
    field: SiteFormErrorField;
    seq: number;
  } | null>(null);
  // The footer counts what the manager holds; an export or import started here
  // reports in its place, the way the app's status bar does.
  const [notice, showNotice] = useStatusNotice();
  const { showingNotice, phaseClass, onReplacedAnimationEnd } = useNoticeSwap(notice);
  const folderCount = managedEntries.filter((entry) => entry.kind === 'folder').length;
  // Separate values, spaced like the status bar's Left and Right; the dot
  // belongs to messages, which are one phrase.
  const footerCounts = [
    t('siteManagerDialog.footerFolders', { count: folderCount }),
    t(isLocalPathManager ? 'siteManagerDialog.footerPaths' : 'siteManagerDialog.footerSites', {
      count: managedEntries.length - folderCount,
    }),
  ];
  // A message too long for the footer falls back to its short form.
  const [footerFitRef, footerFitLevel] = useFitLevel<HTMLDivElement>(
    1,
    `${showingNotice}|${notice?.id}`,
  );
  const [footerRef, footerTruncated] = useTruncated<HTMLDivElement>([
    showingNotice,
    notice?.id,
    footerFitLevel,
    footerCounts.join(),
  ]);
  const [showExportOptions, setShowExportOptions] = useState(false);
  const [showImportOptions, setShowImportOptions] = useState(false);
  const displayEntries = useMemo(
    () => sortManagedEntries(managedEntries, sortMode),
    [managedEntries, sortMode],
  );
  const dialog = useSiteManagerDialogState(initialForm);
  const {
    addingFolder,
    dismissError,
    editingId,
    errors,
    form,
    newFolderName,
    pendingDelete,
    patch,
    renameFolderName,
    renamingFolderId,
    renameSiteName,
    renamingSiteId,
    saving,
    setAddingFolder,
    setError,
    setForm,
    setNewFolderName,
    setPendingDelete,
    setRenameFolderName,
    setRenamingFolderId,
    setRenameSiteName,
    setRenamingSiteId,
  } = dialog;
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    return subscribeDevError('sites', setError);
  }, [setError]);
  const editorBaselineRef = useRef(form);
  const [confirmDiscardEdit, setConfirmDiscardEdit] = useState(false);

  const {
    clearSecret,
    keyPassphraseRef,
    passwordRef,
    readSecrets,
    resetSecrets,
    revealSavedSecret,
    secretsChanged,
  } = useSiteSecrets({
    editingId,
    initialSecrets: initialForm,
    revealFailedMessage: t('siteManagerDialog.revealFailed'),
    setError,
  });

  const {
    activeEntry,
    activeId,
    activeRect,
    canCollapseSource,
    collisionDetection,
    containers,
    dragContentHeight,
    dropTargetFolderId,
    entriesById,
    handleDragCancel,
    handleDragEnd,
    handleDragOver,
    handleDragStart,
    localEntries,
    modifiers,
    moveEntryBy,
    registerRowNode,
    sensors,
    setLocalEntries,
  } = useSiteDragController({
    entries: displayEntries,
    onApplyLayout,
    onCommitSuccess: () => setError(''),
    onCommitError: (message) => setError(message || t('siteManagerDialog.saveFailed')),
  });

  const {
    closeSearch,
    filteredSites,
    isSearching,
    searchInputRef,
    searchOpen,
    searchQuery,
    setSearchOpen,
    setSearchQuery,
  } = useSiteSearch({ entries: localEntries, entriesById });

  const clearFieldError = useCallback((key: SiteFormErrorField) => {
    setFieldErrors((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);

  const clearPendingFolder = useCallback(() => {
    folderDraftRef.current = '';
    setPendingFolderName('');
  }, []);

  const readPendingFolderName = useCallback(() => {
    const liveDraft = folderDraftRef.current.trim();
    if (liveDraft) return liveDraft;
    return form.parentId === PENDING_FOLDER_ID ? pendingFolderName : '';
  }, [form.parentId, pendingFolderName]);

  const handleValidationFailed = useCallback((errors: SiteFormErrors) => {
    setFieldErrors(errors);
    const firstInvalid = FIELD_ERROR_ORDER.find((field) => field in errors);
    if (firstInvalid) {
      setFocusFieldSignal((prev) => ({ field: firstInvalid, seq: (prev?.seq ?? 0) + 1 }));
    }
  }, []);

  const openEditor = (id: string, nextForm: SiteForm) => {
    setRsaKeySelected(false);
    clearPendingFolder();
    setFieldErrors({});
    resetSecrets();
    editorBaselineRef.current = nextForm;
    patch({
      addingFolder: false,
      editingId: id,
      error: '',
      form: nextForm,
      renamingFolderId: null,
      renamingSiteId: null,
    });
  };

  const startEdit = (site: ManagedSite) => openEditor(site.id, createSiteForm(site));

  const startAdd = (parentId: string | null = null) =>
    openEditor('__new__', { ...createSiteForm(), parentId });

  const startAddLocal = (parentId: string | null = null) =>
    openEditor('__new__', { ...createSiteForm(), kind: 'local', parentId });

  // A copy is made at once, beside the original; its saved password stays
  // behind, since copying it would need the vault.
  const duplicateSite = async (site: ManagedSite) => {
    const copy = {
      ...createSiteForm(site),
      name: duplicateName(
        site.name,
        localEntries.map((entry) => entry.name),
      ),
      hasPassword: false,
      hasKeyPassphrase: false,
    };
    try {
      const result = await onSave(normalizeSiteForm(copy, '__new__'));
      if (result?.ok) {
        setError('');
      } else if (result?.errorCode !== 'cancelled') {
        setError(
          friendlyError(commandResultError(result ?? {})) || t('siteManagerDialog.saveFailed'),
        );
      }
    } catch (cause) {
      setError(errorMessage(cause) || t('siteManagerDialog.saveFailed'));
    }
  };

  const cancelEdit = () => {
    if (saving) return;
    clearPendingFolder();
    setFieldErrors({});
    if (initialForm) {
      onClose();
      return;
    }
    setRsaKeySelected(false);
    patch({ editingId: null, error: '', saving: false });
  };

  // Escape, the ✕ and a click outside are easy to hit by accident, so they ask
  // before dropping edits; the footer's Cancel discards them outright.
  const requestCancelEdit = () => {
    if (saving) return;
    if (
      siteFormsEqual(form, editorBaselineRef.current) &&
      !secretsChanged() &&
      !folderDraftRef.current.trim()
    )
      cancelEdit();
    else setConfirmDiscardEdit(true);
  };

  const handleField = (key: SiteTextField) => (e: ChangeEvent<HTMLInputElement>) => {
    if (FIELD_ERROR_ORDER.includes(key as SiteFormErrorField)) {
      clearFieldError(key as SiteFormErrorField);
    }
    setForm((f) => ({ ...f, [key]: e.target.value }));
  };

  const handleProtocolChange = (protocol: SiteProtocol) => {
    setFieldErrors((current) => {
      if (!('host' in current) && !('webdavUrl' in current) && !('port' in current)) return current;
      const next = { ...current };
      delete next.host;
      delete next.webdavUrl;
      delete next.port;
      return next;
    });
    setForm((f) => ({ ...f, protocol, port: portAfterProtocolChange(f.port) }));
  };

  const chooseKeyFile = async () => {
    try {
      const selected = await api.fsLocal.selectKeyFile();
      if (selected) {
        setRsaKeySelected(selected.isRsa);
        setForm((f) => ({ ...f, keyPath: selected.path }));
      }
    } catch (cause) {
      setError(errorMessage(cause) || t('siteManagerDialog.saveFailed'));
    }
  };

  const chooseCaCertFile = async () => {
    try {
      const selected = await api.fsLocal.selectCaCertFile();
      if (selected) setForm((f) => ({ ...f, caCertPath: selected }));
    } catch (cause) {
      setError(errorMessage(cause) || t('siteManagerDialog.saveFailed'));
    }
  };

  const chooseLocalPath = async () => {
    try {
      const selected = await api.fsLocal.selectDir();
      if (selected) {
        const suggestedName = selected.split(/[\\/]/).filter(Boolean).at(-1) || selected;
        clearFieldError('localPath');
        clearFieldError('name');
        setForm((current) => ({
          ...current,
          localPath: selected,
          name: current.name.trim() ? current.name : suggestedName,
        }));
      }
    } catch (cause) {
      setError(errorMessage(cause) || t('siteManagerDialog.saveFailed'));
    }
  };

  const {
    commitAddFolder,
    commitRenameFolder,
    commitRenameSite,
    handleDelete,
    handleSubmit,
    pendingDuplicate,
    setPendingDuplicate,
  } = useSiteManagerMutations({
    dialog,
    entries: managedEntries,
    isLocalPathManager,
    readPendingFolderName,
    clearPendingFolder,
    onValidationFailed: handleValidationFailed,
    readSecrets,
    saveFailedMessage: t('siteManagerDialog.saveFailed'),
    onSave,
    onDelete,
    onSaveFolder,
    onDeleteFolder,
    onVaultUnlockRequired,
    setLocalEntries,
    onFolderDeleted: forgetCollapsedFolder,
  });

  const toggleFolder = (id: string) => {
    setExpandedFolderIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
        collapsedFolderIds.add(id);
      } else {
        next.add(id);
        collapsedFolderIds.delete(id);
      }
      return next;
    });
  };

  const startAddFolder = () => {
    if (addingFolder) return;
    // The inline new-folder row only renders inside SiteTree, not the flat
    // search results — clear an active search so it's actually visible.
    setSearchQuery('');
    patch({
      addingFolder: true,
      newFolderName: '',
      renamingFolderId: null,
      renamingSiteId: null,
    });
  };

  const startRenameFolder = (folder: ManagedSite) => {
    patch({
      addingFolder: false,
      renameFolderName: folder.name,
      renamingFolderId: folder.id,
      renamingSiteId: null,
    });
  };

  const startRenameSite = (site: ManagedSite) => {
    patch({
      addingFolder: false,
      renameSiteName: site.name,
      renamingFolderId: null,
      renamingSiteId: site.id,
    });
  };

  const editing = editingId != null;

  return (
    <>
      <Modal
        title={
          editing
            ? isLocalPathManager
              ? editingId === '__new__'
                ? t('siteManagerDialog.titleNewLocalPath')
                : t('siteManagerDialog.titleEditLocalPath')
              : editingId === '__new__'
                ? t('siteManagerDialog.titleNew')
                : t('siteManagerDialog.titleEdit')
            : t(
                isLocalPathManager
                  ? 'siteManagerDialog.titleLocalPathList'
                  : 'siteManagerDialog.titleList',
              )
        }
        onClose={editing ? requestCancelEdit : onClose}
        className="modal-site-manager"
        closeDisabled={!!pendingDelete || saving || activeId != null}
        footer={
          editing ? (
            <ModalFooterActions
              onCancel={cancelEdit}
              onConfirm={handler(handleSubmit)}
              confirmLabel={t('common.save')}
              cancelDisabled={saving}
              confirmDisabled={saving}
            />
          ) : (
            <div
              ref={(el) => {
                footerRef.current = el;
                footerFitRef.current = el;
              }}
              className={`site-manager-footer${phaseClass}${footerTruncated ? ' truncated' : ''}`}
            >
              {!showingNotice && (
                <span
                  className="site-manager-counts notice-replaced"
                  onAnimationEnd={onReplacedAnimationEnd}
                >
                  {footerCounts.map((count) => (
                    <span key={count}>{count}</span>
                  ))}
                </span>
              )}
              {/* Stays mounted so each message is announced. */}
              <span role="status">
                {showingNotice && notice && (
                  <NoticeText key={notice.id} notice={notice} short={footerFitLevel >= 1} />
                )}
              </span>
            </div>
          )
        }
      >
        {!editing && (
          <div className={`site-manage-toolbar${searchOpen ? ' search-open' : ''}`}>
            <div className="site-manage-sort-search">
              <SortModeSelect
                value={sortMode}
                onChange={setSortMode}
                t={t}
                allowProtocol={!isLocalPathManager}
              />
              <button
                type="button"
                className={`btn btn-icon site-manage-search-toggle${searchOpen ? ' active' : ''}`}
                data-tooltip={t('siteManagerDialog.searchPlaceholder')}
                aria-label={t('siteManagerDialog.searchPlaceholder')}
                aria-pressed={searchOpen}
                onClick={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
              >
                <Icon name="search" size={13} />
              </button>
            </div>
            <div className="site-manage-search">
              <input
                ref={searchInputRef}
                type="text"
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="off"
                tabIndex={searchOpen ? undefined : -1}
                placeholder={t('siteManagerDialog.searchPlaceholder')}
                aria-label={t('siteManagerDialog.searchPlaceholder')}
                value={searchQuery}
                onFocus={() => setSearchOpen(true)}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Escape') return;
                  e.stopPropagation();
                  setSearchQuery('');
                  closeSearch();
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="filter-clear"
                  aria-label={t('siteManagerDialog.clearSearch')}
                  data-tooltip={t('siteManagerDialog.clearSearch')}
                  onClick={() => {
                    setSearchQuery('');
                    searchInputRef.current?.focus();
                  }}
                >
                  <Icon name="x" size={11} />
                </button>
              )}
            </div>
            <div className="site-manage-actions">
              <div className="btn-group">
                <button
                  type="button"
                  className="btn btn-icon"
                  aria-label={t('siteManagerDialog.importBookmarks')}
                  data-tooltip={t('siteManagerDialog.importBookmarks')}
                  onClick={() => setShowImportOptions(true)}
                >
                  <Icon name="fileDown" size={14} />
                </button>
                <button
                  type="button"
                  className="btn btn-icon"
                  aria-label={t('siteManagerDialog.exportBookmarks')}
                  data-tooltip={t('siteManagerDialog.exportBookmarks')}
                  onClick={() => setShowExportOptions(true)}
                >
                  <Icon name="fileUp" size={14} />
                </button>
              </div>
              <div className="btn-group">
                <button
                  type="button"
                  className="btn btn-icon"
                  data-tooltip={t('siteManagerDialog.newFolder')}
                  aria-label={t('siteManagerDialog.newFolder')}
                  disabled={saving}
                  // Keeps an open folder field focused: its blur would close it, and this click reopen it.
                  onMouseDown={(event) => addingFolder && event.preventDefault()}
                  onClick={startAddFolder}
                >
                  <Icon name="folderPlus" size={14} />
                </button>
                {isLocalPathManager ? (
                  <button
                    type="button"
                    className="btn btn-icon"
                    data-tooltip={t('siteManagerDialog.addLocalBookmark')}
                    aria-label={t('siteManagerDialog.addLocalBookmark')}
                    disabled={saving}
                    onClick={() => startAddLocal()}
                  >
                    <Icon name="starPlus" size={14} />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-icon"
                    data-tooltip={t('siteManagerDialog.addBookmark')}
                    aria-label={t('siteManagerDialog.addBookmark')}
                    disabled={saving}
                    onClick={() => startAdd()}
                  >
                    <Icon name="starPlus" size={14} />
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
        {editing ? (
          <div className="site-manage-editor-area">
            <div className="site-manage-editor-scroll">
              <SiteEditor
                key={editingId}
                form={form}
                folders={displayEntries.filter((entry) => entry.kind === 'folder')}
                pendingFolderName={pendingFolderName}
                onPendingFolderChange={setPendingFolderName}
                folderDraftRef={folderDraftRef}
                fieldErrors={fieldErrors}
                focusFieldSignal={focusFieldSignal}
                onClearFieldError={clearFieldError}
                setForm={setForm}
                onField={handleField}
                onProtocolChange={handleProtocolChange}
                onChooseKeyFile={chooseKeyFile}
                onChooseCaCertFile={chooseCaCertFile}
                onChooseLocalPath={chooseLocalPath}
                onRevealSecret={revealSavedSecret}
                onClearSecret={clearSecret}
                secretsChanged={secretsChanged}
                rsaKeySelected={rsaKeySelected}
                passwordRef={passwordRef}
                keyPassphraseRef={keyPassphraseRef}
                t={t}
              />
            </div>
            {errors.length > 0 && (
              <StatusStripMessage
                className="site-manager-error"
                items={errors}
                formatTime={formatLogTime.clock}
                onDismissItem={dismissError}
              />
            )}
          </div>
        ) : (
          <div className="site-manage-list-area">
            {isSearching ? (
              <SiteSearchResults
                sites={filteredSites}
                entriesById={entriesById}
                onConnect={onConnect}
                onEdit={startEdit}
                onDuplicate={(site) => reportRejection(duplicateSite(site))}
                onRequestDelete={setPendingDelete}
                renamingSiteId={renamingSiteId}
                renameSiteName={renameSiteName}
                onRenameSiteNameChange={setRenameSiteName}
                onCommitRenameSite={handler(commitRenameSite)}
                onCancelRenameSite={() => setRenamingSiteId(null)}
                onStartRenameSite={startRenameSite}
                t={t}
              />
            ) : (
              <SiteTree
                isLocalPathManager={isLocalPathManager}
                sensors={sensors}
                collisionDetection={collisionDetection}
                modifiers={modifiers}
                onDragStart={handleDragStart}
                onDragOver={handleDragOver}
                onDragEnd={handleDragEnd}
                onDragCancel={handleDragCancel}
                activeId={activeId}
                activeEntry={activeEntry}
                activeRect={activeRect}
                canCollapseSource={canCollapseSource}
                localEntries={localEntries}
                addingFolder={addingFolder}
                newFolderName={newFolderName}
                onNewFolderNameChange={setNewFolderName}
                onCommitAddFolder={handler(commitAddFolder)}
                onCancelAddFolder={() => setAddingFolder(false)}
                containers={containers}
                dragContentHeight={dragContentHeight}
                entriesById={entriesById}
                expandedFolderIds={expandedFolderIds}
                renamingFolderId={renamingFolderId}
                renameFolderName={renameFolderName}
                renamingSiteId={renamingSiteId}
                renameSiteName={renameSiteName}
                dropTargetFolderId={dropTargetFolderId}
                onRenameFolderNameChange={setRenameFolderName}
                onCommitRenameFolder={handler(commitRenameFolder)}
                onCancelRenameFolder={() => setRenamingFolderId(null)}
                onRenameSiteNameChange={setRenameSiteName}
                onCommitRenameSite={handler(commitRenameSite)}
                onCancelRenameSite={() => setRenamingSiteId(null)}
                onStartRenameSite={startRenameSite}
                onToggleFolder={toggleFolder}
                onStartRenameFolder={startRenameFolder}
                onRequestDelete={setPendingDelete}
                onConnect={onConnect}
                onEdit={startEdit}
                onDuplicate={(site) => reportRejection(duplicateSite(site))}
                onCreateInFolder={isLocalPathManager ? startAddLocal : startAdd}
                onAddEntry={isLocalPathManager ? () => startAddLocal() : undefined}
                onMoveEntry={sortMode === 'manual' ? moveEntryBy : undefined}
                reorderEnabled={sortMode === 'manual'}
                registerRowNode={registerRowNode}
                t={t}
              />
            )}
            {errors.length > 0 && (
              <StatusStripMessage
                className="site-manager-error"
                items={errors}
                formatTime={formatLogTime.clock}
                onDismissItem={dismissError}
              />
            )}
          </div>
        )}
      </Modal>

      {pendingDelete && (
        <ConfirmDialog
          title={t(
            pendingDelete.kind === 'folder'
              ? 'siteManagerDialog.deleteFolderTitle'
              : isLocalPathManager
                ? 'siteManagerDialog.deleteLocalPathTitle'
                : 'siteManagerDialog.deleteBookmarkTitle',
          )}
          message={t(
            pendingDelete.kind === 'folder'
              ? 'siteManagerDialog.confirmDeleteFolder'
              : 'siteManager.confirmDeleteSite',
            { name: isolate(pendingDelete.name) },
          )}
          confirmLabel={t(
            pendingDelete.kind === 'folder'
              ? 'siteManagerDialog.deleteFolderLabel'
              : isLocalPathManager
                ? 'siteManagerDialog.deleteLocalPathLabel'
                : 'siteManagerDialog.deleteBookmarkLabel',
          )}
          defaultFocus={
            pendingDelete.kind === 'folder' || isLocalPathManager ? 'confirm' : 'cancel'
          }
          onConfirm={handleDelete}
          onClose={() => setPendingDelete(null)}
        />
      )}
      {pendingDuplicate && (
        <ConfirmDialog
          title={t('siteManagerDialog.duplicateTitle')}
          message={t('siteManagerDialog.duplicateWarning', {
            name: isolate(pendingDuplicate.name),
          })}
          confirmLabel={t('siteManagerDialog.saveAnyway')}
          danger={false}
          onConfirm={() => {
            setPendingDuplicate(null);
            void handleSubmit(true);
          }}
          onClose={() => setPendingDuplicate(null)}
        />
      )}
      {editing && confirmDiscardEdit && (
        <UnsavedChangesDialog
          message={t('siteManagerDialog.unsavedChangesMessage')}
          saveDisabled={saving}
          onCancel={() => setConfirmDiscardEdit(false)}
          onDiscard={() => {
            setConfirmDiscardEdit(false);
            cancelEdit();
          }}
          onSave={() => {
            setConfirmDiscardEdit(false);
            void handleSubmit();
          }}
        />
      )}
      {showExportOptions && (
        <SettingsTransferDialog
          mode="export"
          transfer={settingsTransfer}
          sites={entries}
          onDone={showNotice}
          onVaultUnlockRequired={onVaultUnlockRequired}
          onClose={() => setShowExportOptions(false)}
          initialOptions={{
            includeSettings: false,
            includeBookmarks: !isLocalPathManager,
            includeLocalPaths: isLocalPathManager,
          }}
        />
      )}
      {showImportOptions && (
        <SettingsTransferDialog
          mode="import"
          transfer={settingsTransfer}
          sites={entries}
          onDone={showNotice}
          onVaultUnlockRequired={onVaultUnlockRequired}
          onClose={() => setShowImportOptions(false)}
          initialOptions={{
            includeSettings: false,
            includeBookmarks: !isLocalPathManager,
            includeLocalPaths: isLocalPathManager,
          }}
        />
      )}
    </>
  );
}
